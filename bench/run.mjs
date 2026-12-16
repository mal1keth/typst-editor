#!/usr/bin/env node
// typst-editor performance benchmark harness. See bench/README.md.
//
//   pnpm bench [--quick] [--only prose-300] [--scenarios load,edit] [--headed] ...   (--help for all flags)
//
// Writes bench/results/<timestamp>/: results.json, native.json, server.log, summary.md,
// summary.json, charts/*.svg, traces/*.json.gz.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HELP, parseArgs } from "./lib/args.mjs";
import { checkTemplateRoute, scenarioVerify } from "./lib/checks.mjs";
import { BenchBrowser, DEVICE_SCALE_FACTOR, VIEWPORT, pageTargetId, playwrightVersion } from "./lib/browser.mjs";
import { FIXTURES_DIR, defaultRuns, ensureFixtures, fixturePages, scrollRunsFor, wantedNames } from "./lib/fixtures.mjs";
import { machineInfo, machineLoad } from "./lib/machine.mjs";
import { scenarioEdit, scenarioJumps, scenarioLoad, scenarioMemory, scenarioProbe, scenarioScroll, scenarioZoom, traceName } from "./lib/scenarios.mjs";
import { BenchServer, buildWeb, webDistExists } from "./lib/server.mjs";
import { BENCH_DIR, REPO_ROOT, errorInfo, hashString, log, median, round, timestampDir, withTimeout } from "./lib/util.mjs";
import { performance } from "node:perf_hooks";
import { summarize } from "./summarize.mjs";

const BROWSER_SCENARIOS = ["load", "edit", "scroll", "zoom", "memory", "probe", "verify", "drift"];
const BROWSER_LOST = "browser disconnected";
const OUTLIER_FACTOR = 1.5;
// A run during which the machine slept or the processes were suspended this long is rerun.
const SLEEP_THRESHOLD_MS = 2000;

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
if (args.help) {
  console.log(HELP);
  process.exit(0);
}

const outDir = resolve(args.out ?? join(BENCH_DIR, "results", timestampDir()));
const tracesDir = join(outDir, "traces");
mkdirSync(tracesDir, { recursive: true });

const results = {
  schema: 1,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  interrupted: false,
  config: {
    argv: process.argv.slice(2),
    args,
    headless: !args.headed,
    viewport: VIEWPORT,
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
    chrome: null,
    playwright: playwrightVersion(),
    git: gitInfo(),
    outlierFactor: OUTLIER_FACTOR,
  },
  machine: machineInfo(),
  build: null,
  fixtures: [],
  runs: [],
  native: null,
  outliers: { count: 0, reruns: [] },
  browserRestarts: [],
  checks: { total: 0, failed: 0, items: [] },
  errors: [],
};

function gitInfo() {
  try {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" }).trim().split("\n").filter(Boolean).length;
    return { commit, dirtyFiles: dirty };
  } catch {
    return null;
  }
}

function save() {
  const file = join(outDir, "results.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(results, null, 1) + "\n");
  renameSync(`${file}.tmp`, file);
}

// ---------------------------------------------------------------------------------------------
// cleanup: the server, the browser and the temp dirs go away on every exit path

let server = null;
let bb = null;
let shuttingDown = null;
// On-disk Chrome profiles (deleted at exit). The main pass shares one so the HTTP disk cache
// carries over like a real user's; each cold run gets its own.
const profileDirs = new Set();
function newProfileDir() {
  const d = mkdtempSync(join(tmpdir(), "typst-bench-profile-"));
  profileDirs.add(d);
  return d;
}
function removeProfileDir(d) {
  try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  profileDirs.delete(d);
}
let mainProfile = null;
async function shutdown() {
  if (shuttingDown) return shuttingDown;
  shuttingDown = (async () => {
    if (bb) { try { await bb.close(); } catch { /* ignore */ } bb = null; }
    if (server) { try { await server.stop(); } catch { /* ignore */ } server = null; }
    for (const d of [...profileDirs]) removeProfileDir(d);
  })();
  return shuttingDown;
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (results.interrupted) process.exit(130);
    results.interrupted = true;
    log(`${sig}: saving partial results and cleaning up (again to force)`);
    try { save(); } catch { /* ignore */ }
    shutdown().finally(() => process.exit(130));
  });
}
process.on("exit", () => { server?.killSync(); for (const d of profileDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
// Like nohup: a long benchmark should survive its terminal going away.
process.on("SIGHUP", () => log("SIGHUP ignored"));

// Keep macOS from idle-sleeping while the benchmark runs (exits with this process). It cannot
// stop clamshell sleep on battery; runs that span a sleep are detected and rerun (see runOnce).
if (process.platform === "darwin") {
  try {
    const c = spawn("caffeinate", ["-dimsu", "-w", String(process.pid)], { stdio: "ignore" });
    c.on("error", () => {});
    c.unref();
    process.on("exit", () => { try { c.kill(); } catch { /* already gone */ } });
    results.config.caffeinate = true;
  } catch { /* not available */ }
}

// ---------------------------------------------------------------------------------------------
// one run

async function step(run, name, fn, capMs) {
  if (!run.aborted && bb && !bb.connected) run.aborted = BROWSER_LOST;
  if (run.aborted) return null;
  const t0 = Date.now();
  try {
    const value = await withTimeout(fn(), capMs, name);
    run[name] = value;
    return value;
  } catch (e) {
    const info = errorInfo(e, name);
    run[name] = { error: info };
    run.errors.push(info);
    // A scenario that overran its cap may still be acting on the page: stop this run.
    if (info.timeout || run.crashed) run.aborted = `${name}: ${info.message}`;
    return null;
  } finally {
    (run.stepMs ??= {})[name] = Date.now() - t0;
  }
}

/** Record one check step (also when it threw) in results.checks. */
function recordCheck(run, step) {
  if (!(step in run)) return;
  const r = run[step];
  const ok = r?.ok === true;
  const reason = r?.error?.message ?? (r?.reasons ?? []).join("; ") ?? "";
  results.checks.items.push({ run: run.id, step, ok, reason });
  results.checks.total++;
  if (!ok) results.checks.failed++;
}

async function runOnce({ ctx, fixture, runIndex, group, cache, scenarios, trace, rerunOf = null }) {
  const run = {
    id: `${fixture.name}#${group}${runIndex}${rerunOf ? "r" : ""}`,
    fixture: fixture.name,
    kind: fixture.manifest.kind,
    pages: fixturePages(fixture),
    group,
    runIndex,
    cache,
    rerunOf,
    outlier: false,
    startedAt: new Date().toISOString(),
    scenarios,
    errors: [],
    pageErrors: [],
    consoleErrors: [],
  };
  results.runs.push(run);
  run.machineBefore = await machineLoad();
  const wall0 = Date.now();
  const mono0 = performance.now();
  let projectId = null;
  let page = null;
  try {
    projectId = await server.createProjectFromFixture(fixture);
    run.projectId = projectId;
    page = await ctx.newPage();
    page.on("crash", () => { run.crashed = true; run.aborted = "page crashed"; });
    page.on("pageerror", (e) => { if (run.pageErrors.length < 20) run.pageErrors.push(String(e.message).slice(0, 300)); });
    page.on("console", (m) => { if (m.type() === "error" && run.consoleErrors.length < 20) run.consoleErrors.push(m.text().slice(0, 300)); });
    const cdp = await ctx.newCDPSession(page);
    const targetId = await pageTargetId(cdp);
    const url = `${server.baseURL}/p/${projectId}?perf=1`;
    const tf = (what) => (trace ? traceName(tracesDir, fixture.name, what) : null);

    const load = await step(run, "load", () => scenarioLoad({ page, url, server, bb, traceFile: tf("load") }), 300_000);
    const timeOrigin = load?.timeOrigin;
    // Proof of a warm run: the compiler WASM (9 MB over the wire) came from the HTTP cache.
    const cw = load?.breakdown?.detail?.compilerWasm;
    run.wasmFromCache = cw ? cw.transferSize === 0 : null;
    run.compilerWasmTransferSize = cw?.transferSize ?? null;
    if (!load?.ok) {
      run.aborted ??= load?.compileError ? `compile error: ${load.compileError.message.slice(0, 200)}` : `load ${load?.outcome ?? "failed"}`;
    } else if (!load.instrumented) {
      run.aborted = "app has no tp: instrumentation (perf flag not honoured?)";
    }
    const has = (s) => scenarios.includes(s);
    if (has("verify") && !run.aborted) {
      await step(run, "verifyLoad", () => scenarioVerify({ page, fixture, server, projectId, outDir, runId: run.id, phase: "load" }), 10 * 60_000);
      recordCheck(run, "verifyLoad");
    }
    if (has("memory")) await step(run, "memoryLoad", () => scenarioMemory({ page, cdp, bb, targetId }), 60_000);
    if (has("edit")) await step(run, "edit", () => scenarioEdit({ page, fixture, server, timeOrigin }), 45 * 60_000);
    if (has("scroll")) {
      await step(run, "scroll", () => scenarioScroll({ page, bb, traceFile: tf("scroll"), speed: args.scrollSpeed }), 30 * 60_000);
      await step(run, "jumps", () => scenarioJumps({ page, seed: hashString(`${fixture.name}:${runIndex}`) }), 10 * 60_000);
    }
    if (has("zoom")) await step(run, "zoom", () => scenarioZoom({ page }), 5 * 60_000);
    if (has("memory")) await step(run, "memoryEnd", () => scenarioMemory({ page, cdp, bb, targetId }), 60_000);
    if (has("probe")) await step(run, "probe", () => scenarioProbe({ page }), 240_000);
    if (has("verify") && !run.aborted) {
      await step(run, "verifyEnd", () => scenarioVerify({ page, fixture, server, projectId, outDir, runId: run.id, phase: "end" }), 10 * 60_000);
      recordCheck(run, "verifyEnd");
    }
    if (has("drift") && !run.aborted) {
      await step(run, "drift", async () => (await import("./lib/drift.mjs")).scenarioDrift({ page, fixture, server, projectId, outDir, runId: run.id, edits: args.driftEdits, every: args.driftEvery }), 60 * 60_000);
      recordCheck(run, "drift");
    }
    // Page clock (monotonic; pauses while the machine sleeps) vs wall clock since navigation.
    if (timeOrigin) {
      try {
        const t = await withTimeout(page.evaluate(() => performance.timeOrigin + performance.now()), 10_000, "clock");
        run.pageClockDriftMs = Math.round(Date.now() - t);
      } catch { /* ignore */ }
    }
    try { await cdp.detach(); } catch { /* ignore */ }
  } catch (e) {
    run.errors.push(errorInfo(e, "run"));
    run.aborted ??= e.message.split("\n")[0];
  } finally {
    if (bb && !bb.connected) { run.aborted = BROWSER_LOST; run.browserDisconnectedAt = bb.disconnectedAt; }
    if (group === "main") {
      const wanted = [...(scenarios.includes("verify") ? ["verifyLoad", "verifyEnd"] : []), ...(scenarios.includes("drift") ? ["drift"] : [])];
      for (const s of wanted) {
        if (results.checks.items.some((c) => c.run === run.id && c.step === s)) continue;
        results.checks.items.push({ run: run.id, step: s, ok: false, reason: "not run: " + (run.aborted ?? "unknown") });
        results.checks.total++;
        results.checks.failed++;
      }
    }
    if (page) { try { await withTimeout(page.close(), 20_000, "page.close"); } catch (e) { run.errors.push(errorInfo(e, "page.close")); } }
    if (projectId) server.removeProjectFiles(projectId);
    run.machineAfter = await machineLoad();
    // Wall time the monotonic clock did not see: machine sleep / process suspension.
    run.sleptMs = Math.max(0, Math.round(Date.now() - wall0 - (performance.now() - mono0)), Math.abs(run.pageClockDriftMs ?? 0));
    if (run.sleptMs < 50) run.sleptMs = 0;
    run.finishedAt = new Date().toISOString();
    run.durationMs = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
    save();
  }
  const l = run.load;
  log(
    `  ${run.id} (${cache}): ` +
    (l?.timeToFirstPageMs != null ? `first page ${Math.round(l.timeToFirstPageMs)} ms` : `load ${l?.outcome ?? "n/a"}`) +
    (run.edit?.allStats?.median != null ? `, edit p50 ${Math.round(run.edit.allStats.median)} ms` : "") +
    (run.scroll?.blank ? `, scroll blank p50 ${run.scroll.blank.blankPerPage.median ?? "-"} ms` : "") +
    (run.aborted ? `  [aborted: ${run.aborted}]` : "") +
    (run.sleptMs > SLEEP_THRESHOLD_MS ? `  [machine slept/suspended ${Math.round(run.sleptMs / 1000)} s]` : "") +
    (() => {
      const cs = results.checks.items.filter((c) => c.run === run.id);
      return cs.length ? `, checks ${cs.filter((c) => c.ok).length}/${cs.length}` : "";
    })() +
    (run.errors.length ? `  [${run.errors.length} error(s)]` : ""),
  );
  return run;
}

// ---------------------------------------------------------------------------------------------
// outliers: compare each run to the median of the fixture's other runs

function outlierReasons(runs) {
  const reasons = new Map();
  const check = (label, get, eligible) => {
    const xs = runs.filter(eligible).map((r) => [r, get(r)]).filter(([, v]) => typeof v === "number");
    if (xs.length < 2) return;
    for (const [r, v] of xs) {
      const m = median(xs.filter(([o]) => o !== r).map(([, x]) => x));
      if (m > 0 && v > OUTLIER_FACTOR * m) {
        reasons.set(r, [...(reasons.get(r) ?? []), `${label} ${Math.round(v)} ms > ${OUTLIER_FACTOR}x median of the others (${Math.round(m)} ms)`]);
      }
    }
  };
  // Run 1 is cold-cache by design, so time to first page is compared among warm runs only.
  check("time to first page", (r) => r.load?.timeToFirstPageMs, (r) => r.cache === "warm");
  check("edit p50", (r) => r.edit?.allStats?.median, () => true);
  for (const r of runs) {
    // The CDN-hosted WASM sometimes stalls for minutes under load: a load that failed is retried.
    if (r.aborted && LOAD_FAILED.test(r.aborted)) reasons.set(r, [...(reasons.get(r) ?? []), `load failed (${r.aborted})`]);
    if (r.aborted === BROWSER_LOST) reasons.set(r, [...(reasons.get(r) ?? []), "the browser disconnected during the run"]);
    if (r.sleptMs > SLEEP_THRESHOLD_MS) reasons.set(r, [...(reasons.get(r) ?? []), `machine slept or was suspended for ${Math.round(r.sleptMs / 1000)} s during the run`]);
  }
  return reasons;
}

// ---------------------------------------------------------------------------------------------

let fixturesDir = FIXTURES_DIR;

/** (Re)launch Chrome on `profileDir` when it is not running or has disconnected (the disk cache survives). */
async function ensureBrowser(profileDir = mainProfile) {
  if (bb?.connected) return;
  if (bb) {
    results.browserRestarts.push({ at: new Date().toISOString(), disconnectedAt: bb.disconnectedAt ?? null });
    log(`  browser disconnected (${bb.disconnectedAt ?? "?"}); relaunching`);
    try { await bb.close(); } catch { /* ignore */ }
  }
  bb = await new BenchBrowser({ headed: args.headed, profileDir, cookies: server.storageState().cookies }).launch();
}

/**
 * Unrecorded load of a small project until its first page is drawn, so the compiler WASM,
 * renderer WASM and fonts are in the profile's disk cache before the first measured run.
 */
async function warmUp(fixture) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await ensureBrowser();
    let page = null;
    let projectId = null;
    try {
      projectId = await server.createProjectFromFixture(fixture);
      page = await bb.context.newPage();
      const load = await withTimeout(scenarioLoad({ page, url: `${server.baseURL}/p/${projectId}?perf=1`, server, bb }), 300_000, "warm-up load");
      if (load.ok) {
        await new Promise((r) => setTimeout(r, 3000)); // let the cache writes finish
        log(`warm-up (${fixture.name}): first page ${Math.round(load.timeToFirstPageMs)} ms (attempt ${attempt})`);
        results.warmUp = { fixture: fixture.name, attempts: attempt, timeToFirstPageMs: load.timeToFirstPageMs, compilerWasm: load.breakdown?.detail?.compilerWasm ?? null };
        return;
      }
      log(`  warm-up attempt ${attempt} failed (${load.outcome})`);
    } catch (e) {
      log(`  warm-up attempt ${attempt} failed: ${e.message.split("\n")[0]}`);
    } finally {
      if (page) { try { await withTimeout(page.close(), 20_000, "page.close"); } catch { /* ignore */ } }
      if (projectId) server.removeProjectFiles(projectId);
    }
  }
  results.warmUp = { fixture: fixture.name, failed: true };
  results.errors.push({ where: "warm-up", message: "warm-up load failed 3 times; the main runs may not be warm" });
}

const LOAD_FAILED = /^(compile error|load )/;

/** All runs of one fixture, in the shared (warm-cache) profile. */
async function runFixture(fixture, browserScenarios) {
  const name = fixture.name;
  const n = args.runs ?? defaultRuns(fixture);
  const scrollRuns = scrollRunsFor(fixture);
  log(`${name}: ${n} run(s), ${fixturePages(fixture) ?? "?"} pages`);
  const one = async (opts) => {
    await ensureBrowser();
    return runOnce({ ctx: bb.context, fixture, cache: "warm", ...opts });
  };
  const fixtureRuns = [];
  for (let i = 1; i <= n; i++) {
    const scenarios = browserScenarios.filter((s) => s !== "scroll" || i <= scrollRuns);
    fixtureRuns.push(await one({ runIndex: i, group: "main", scenarios, trace: i === 1 && args.trace.includes(name) }));
  }
  for (const [run, why] of outlierReasons(fixtureRuns)) {
    run.outlier = true;
    run.outlierReasons = why;
    log(`  ${run.id} is an outlier (${why.join("; ")}); rerunning once`);
    const rerun = await one({ runIndex: run.runIndex, group: "main", scenarios: run.scenarios, trace: false, rerunOf: run.id });
    results.outliers.reruns.push({ original: run.id, rerun: rerun.id, reasons: why });
  }
  results.outliers.count = results.outliers.reruns.length;
}

async function main() {
  const t0 = Date.now();
  const browserScenarios = args.scenarios.filter((s) => BROWSER_SCENARIOS.includes(s));
  const names = wantedNames(args);
  const explicitCold = process.argv.some((a) => a.startsWith("--cold-fixtures"));
  const filtered = args.only || process.argv.some((a) => /^--(sizes|kinds)/.test(a));
  let coldNames = [];
  if (args.scenarios.includes("cold")) {
    coldNames = explicitCold || !filtered ? args.coldFixtures : args.coldFixtures.filter((n) => names.includes(n));
    if (!coldNames.length) results.errors.push({ where: "cold", message: `no cold fixture among the selection (${args.coldFixtures.join(", ")}); cold scenario skipped` });
  }

  log(`results: ${outDir}`);
  fixturesDir = resolve(args.fixturesDir ?? FIXTURES_DIR);
  const WARMUP_FIXTURE = "template-mutual-nda";
  const fixtures = await ensureFixtures([...new Set([...names, ...coldNames, WARMUP_FIXTURE])], fixturesDir);
  const byName = new Map(fixtures.map((f) => [f.name, f]));
  results.fixtures = fixtures.map((f) => ({ name: f.name, kind: f.manifest.kind, targetPages: f.manifest.targetPages ?? null, actualPages: f.manifest.actualPages ?? null, mainFile: f.manifest.mainFile, files: (f.manifest.files || []).length, bytes: (f.manifest.files || []).reduce((a, x) => a + (x.bytes || 0), 0), edit: f.manifest.edit ?? null, selected: names.includes(f.name) }));
  save();

  const needBrowser = (browserScenarios.length > 0 && names.length > 0) || coldNames.length > 0;
  if (needBrowser) {
    if (!args.skipBuild) {
      log("building apps/web (pnpm --filter @typst-editor/web build)...");
      results.build = { ms: await buildWeb() };
      log(`  built in ${(results.build.ms / 1000).toFixed(1)} s`);
    } else if (!webDistExists()) {
      throw new Error("--skip-build given but apps/web/dist/index.html does not exist");
    }

    server = new BenchServer({ logFile: join(outDir, "server.log"), templates: args.scenarios.includes("verify") ? ["mutual-nda"] : [] });
    await server.start();
    await server.register();
    results.server = { port: server.port, baseURL: server.baseURL };
    log(`server up at ${server.baseURL} (temp DATA_DIR)`);

    if (browserScenarios.length && names.length) {
      mainProfile = newProfileDir();
      await ensureBrowser();
      results.config.chrome = bb.version;
      log(`Chrome ${bb.version} (${args.headed ? "headed" : "headless"}), profile ${mainProfile}`);
      save();
      await warmUp(byName.get(WARMUP_FIXTURE));
      save();
      for (const name of names) {
        try {
          await runFixture(byName.get(name), browserScenarios);
        } catch (e) {
          results.errors.push(errorInfo(e, `fixture ${name}`));
          log(`  ${name} failed: ${e.message.split("\n")[0]}`);
        }
        save();
      }
    }

    if (browserScenarios.includes("verify") && bb) {
      let tr;
      try {
        tr = await withTimeout(checkTemplateRoute({ ctx: bb.context, server, outDir }), 5 * 60_000, "templateRoute");
      } catch (e) {
        tr = { ok: false, reasons: [errorInfo(e, "templateRoute").message], counts: null, pages: [] };
      }
      results.templateRoute = tr;
      results.checks.items.push({ run: "template-route", step: "templateRoute", ok: tr.ok, reason: tr.reasons.join("; ") });
      results.checks.total++;
      if (!tr.ok) results.checks.failed++;
      log(`template route /templates/mutual-nda: ${tr.ok ? "pass" : "FAIL"}${tr.ok ? "" : ` (${tr.reasons.join("; ")})`}`);
      save();
    }

    // Cold scenario: every run is a first visit (fresh profile, empty disk cache); one Chrome at a time.
    if (coldNames.length && bb) { await bb.close(); bb = null; }
    for (const name of coldNames) {
      const fixture = byName.get(name);
      log(`cold: ${name}: ${args.coldRuns} fresh profile(s)`);
      for (let i = 1; i <= args.coldRuns; i++) {
        const dir = newProfileDir();
        try {
          bb = null;
          await ensureBrowser(dir);
          results.config.chrome ??= bb.version;
          await runOnce({ ctx: bb.context, fixture, runIndex: i, group: "cold", cache: "cold", scenarios: ["load", "memory"], trace: false });
        } catch (e) {
          results.errors.push(errorInfo(e, `cold ${name}#${i}`));
        } finally {
          if (bb) { try { await bb.close(); } catch { /* ignore */ } bb = null; }
          removeProfileDir(dir);
        }
      }
    }
    await shutdown();
  }

  if (args.scenarios.includes("native")) {
    log("native baseline (typst 0.14.2 CLI)...");
    try {
      const { runNative } = await import("./native/run-native.mjs");
      const r = await runNative({
        fixtures: fixturesDir,
        only: names,
        runs: args.nativeRuns,
        out: outDir,
        incremental: args.quick ? 2 : 4,
        log: (s) => log(`  [native] ${s}`),
      });
      results.native = { file: "native.json", fixtures: r.fixtures.length, failed: r.fixtures.filter((f) => f.error).map((f) => f.name), typstVersion: r.typstVersion };
    } catch (e) {
      results.native = { error: errorInfo(e, "native") };
      results.errors.push(results.native.error);
      log(`  native failed: ${e.message.split("\n")[0]}`);
    }
  }

  results.finishedAt = new Date().toISOString();
  results.durationMs = Date.now() - t0;
  save();
  const { markdown } = summarize(outDir);
  log(`wrote ${join(outDir, "summary.md")}`);
  console.log("\n" + markdown.split("\n## ").slice(0, 3).join("\n## "));
  if (results.checks.total > 0) {
    if (results.checks.failed > 0) {
      log(`CHECKS FAILED: ${results.checks.failed} of ${results.checks.total}`);
      if (!process.exitCode) process.exitCode = 3;
    } else {
      log(`CHECKS PASSED: ${results.checks.total}`);
    }
  }
}

main()
  .catch((e) => {
    results.errors.push(errorInfo(e, "main"));
    log(`FAILED: ${e.stack || e.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { save(); } catch { /* ignore */ }
    await shutdown();
    if (!results.interrupted) log(`done in ${round((Date.now() - Date.parse(results.startedAt)) / 1000, 0)} s; results in ${outDir}`);
  });
