// CRDT bench orchestrator (contract: .swarm/specs/CB-shared.md).
// node --import tsx crdt-bench/run.ts (from tests/parity) [--fix dir] [--bin path | --yrs-bins a=path,b=path] [--scenarios typing,load,hold,idle,<attack-slug>,...] [--server-bin path] [--timeout s] [--out file]
// --calib (WS-13, plan §3.6): also generate <fix>/calib and run the calibration scenarios
// (calib-<case-slug>, calib-keystroke, calib-reload, calib-reload-hard, calib-hold) on the yrs bins only; without
// --scenarios, --calib runs only those. Results go to <fix>/calib-results.json by default.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, generateCalib, slugOf } from "./fixtures.js";

const HERE = dirname(fileURLToPath(import.meta.url));

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const FIX = resolve(arg("--fix", join(process.env.TMPDIR ?? tmpdir(), "crdt-bench")));
const DEFAULT_BIN = "../../rust-server/target/release/examples/crdt_bench";
// --yrs-bins name=path[,name=path...]; --bin <path> is shorthand for yrs=<path>.
const BINS: { name: string; path: string }[] = (
  process.argv.includes("--yrs-bins") ? arg("--yrs-bins", "").split(",").filter(Boolean) : [`yrs=${arg("--bin", DEFAULT_BIN)}`]
).map((e) => {
  const i = e.indexOf("=");
  if (i <= 0) throw new Error(`bad --yrs-bins entry (want name=path): ${e}`);
  return { name: e.slice(0, i), path: resolve(e.slice(i + 1)) };
});
if (new Set(BINS.map((b) => b.name)).size !== BINS.length || BINS.some((b) => b.name === "yjs")) throw new Error("--yrs-bins names must be unique and not 'yjs'");
const SCEN = process.argv.includes("--scenarios") ? new Set(arg("--scenarios", "").split(",").filter(Boolean)) : undefined;
const CALIB = process.argv.includes("--calib");
const want = (k: string) => (SCEN ? SCEN.has(k) : !CALIB || k.startsWith("calib-"));
const SERVER_BIN = resolve(arg("--server-bin", "../../rust-server/target/release/typst-editor-server"));
const TIMEOUT = Number(arg("--timeout", "180"));
const OUT = arg("--out", join(FIX, CALIB ? "calib-results.json" : "results.json"));

type Json = Record<string, unknown>;
type Killed = { killed_after_s: number };
type Res = (Json & { peak_rss_bytes?: number }) | Killed;
const isKilled = (r: Res | undefined): r is Killed => !!r && "killed_after_s" in r;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function runProc(cmd: string, args: string[]): Promise<Res> {
  return new Promise((res) => {
    const t0 = Date.now();
    const child = spawn("/usr/bin/time", ["-l", cmd, ...args], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let so = "";
    let se = "";
    let killed = false;
    child.stdout.on("data", (d) => (so += d));
    child.stderr.on("data", (d) => (se += d));
    const timer = setTimeout(() => {
      killed = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, TIMEOUT * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killed) return res({ killed_after_s: (Date.now() - t0) / 1000 });
      const line = so.trim().split("\n").filter(Boolean).pop();
      if (code !== 0 || !line) return res({ error: `exit ${code}: ${se.slice(-300)}` });
      const m = /(\d+)\s+maximum resident set size/.exec(se);
      res({ ...(JSON.parse(line) as Json), peak_rss_bytes: m ? Number(m[1]) : undefined });
    });
  });
}

type Runtime = { name: string; kind: "yjs" | "yrs"; cmd: string; args: string[] };
const runtimes: Runtime[] = [{ name: "yjs", kind: "yjs", cmd: process.execPath, args: ["--expose-gc", join(HERE, "yjs.mjs")] }];
for (const b of BINS) {
  if (existsSync(b.path)) runtimes.push({ name: b.name, kind: "yrs", cmd: b.path, args: [] });
  else console.error(`crdt_bench not found at ${b.path}: ${b.name} column left empty`);
}
const yrsRts = runtimes.filter((r) => r.kind === "yrs");

// Machine load sampled before each process, per table section.
const loadSamples: Record<string, { runtime: string; loadavg1: number; cpus: number }[]> = {};
function sample(section: string, rt: Runtime) {
  (loadSamples[section] ??= []).push({ runtime: rt.name, loadavg1: loadavg()[0], cpus: cpus().length });
}

async function hold(rt: Runtime, target: string) {
  const child = spawn(rt.cmd, [...rt.args, "hold", target], { stdio: ["ignore", "pipe", "ignore"] });
  const ready = await new Promise<Json | null>((res) => {
    let buf = "";
    const timer = setTimeout(() => res(null), TIMEOUT * 1000);
    child.stdout.on("data", (d) => {
      buf += d;
      if (buf.includes("\n")) {
        clearTimeout(timer);
        res(JSON.parse(buf.split("\n")[0]) as Json);
      }
    });
    child.on("close", () => res(null));
  });
  if (!ready) {
    child.kill("SIGKILL");
    return { killed_after_s: TIMEOUT } as Killed;
  }
  await sleep(1000);
  const rss = await psRss(child.pid!);
  child.kill("SIGKILL");
  return { rss_bytes: rss, heap_bytes: ready.heap_bytes as number };
}

function psRss(pid: number): Promise<number> {
  return new Promise((res) => {
    const p = spawn("ps", ["-o", "rss=", "-p", String(pid)]);
    let s = "";
    p.stdout.on("data", (d) => (s += d));
    p.on("close", () => res(Number(s.trim()) * 1024));
  });
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
    s.on("error", rej);
  });
}

async function idleServer(cmd: string, args: string[], cwd: string): Promise<number | Killed | { error: string }> {
  const data = mkdtempSync(join(tmpdir(), "crdt-data-"));
  const tpl = mkdtempSync(join(tmpdir(), "crdt-tpl-"));
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, DATA_DIR: data, TEMPLATES_DIR: tpl, PORT: String(port), JWT_SECRET: randomBytes(24).toString("hex"), TYPST_BIN: "/usr/bin/false" };
  delete env.NODE_ENV;
  const t0 = Date.now();
  let child: ChildProcess | null = null;
  try {
    child = spawn(cmd, args, { cwd, env, stdio: "ignore" });
    let exited = false;
    child.on("exit", () => (exited = true));
    for (;;) {
      if (exited) return { error: "server exited early" };
      if ((Date.now() - t0) / 1000 > TIMEOUT) return { killed_after_s: TIMEOUT };
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.status === 200) break;
      } catch {
        /* not up yet */
      }
      await sleep(250);
    }
    await sleep(2000);
    return await psRss(child.pid!);
  } finally {
    child?.kill("SIGKILL");
    rmSync(data, { recursive: true, force: true });
    rmSync(tpl, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------- stats ---
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const num = (x: unknown) => x as number[];

function fmt(n: number | undefined, d = 2): string {
  return n === undefined || Number.isNaN(n) ? "-" : n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });
}
const ratio = (a?: number, b?: number) => (a === undefined || b === undefined || b === 0 ? "-" : (a / b).toFixed(2));

async function main() {
  generate(FIX);
  const meta = JSON.parse(readFileSync(join(FIX, "meta.json"), "utf8")) as Json;
  const attackDirs = readdirSync(join(FIX, "attacks"));
  const slugMeta = Object.fromEntries(
    attackDirs.map((s) => [s, JSON.parse(readFileSync(join(FIX, "attacks", s, "meta.json"), "utf8")) as { name: string }]),
  );
  // Order as the scenario list (insertion order of generated dirs is alphabetical): use SCENARIOS order.
  const { SCENARIOS } = await import("./fixtures.js");
  const allSlugs = SCENARIOS.map((s) => slugOf(s.name)).filter((s) => attackDirs.includes(s));
  const slugs = allSlugs.filter((s) => want(s));
  const calibRoot = join(FIX, "calib");
  if (CALIB) generateCalib(FIX);
  const calibSlugs = CALIB ? readdirSync(join(calibRoot, "cases")) : [];
  const calibKeys = CALIB ? ["calib-keystroke", "calib-reload", "calib-reload-hard", "calib-hold", ...calibSlugs.map((s) => `calib-${s}`)] : [];
  if (SCEN) {
    const known = new Set(["typing", "load", "hold", "idle", ...allSlugs, ...calibKeys]);
    for (const k of SCEN) if (!known.has(k)) throw new Error(`unknown scenario: ${k}`);
  }

  const results: Record<string, Json> = {};
  for (const rt of runtimes) results[rt.name] = { typing: [], attacks: {} };

  // Interleaved: for each repetition run yjs, then every yrs bin in order.
  if (want("typing")) {
    for (let r = 0; r < 3; r++)
      for (const rt of runtimes) {
        console.error(`[${rt.name}] typing ${r + 1}/3`);
        sample("typing", rt);
        (results[rt.name].typing as Res[]).push(await runProc(rt.cmd, [...rt.args, "typing", FIX]));
      }
  }
  if (want("load")) {
    for (const rt of runtimes) {
      console.error(`[${rt.name}] load`);
      sample("load", rt);
      results[rt.name].load = await runProc(rt.cmd, [...rt.args, "load", FIX, "7"]);
    }
  }
  for (const s of slugs) {
    for (const rt of runtimes) (results[rt.name].attacks as Record<string, Res[]>)[s] = [];
    for (let r = 0; r < 3; r++)
      for (const rt of runtimes) {
        console.error(`[${rt.name}] attack ${s} ${r + 1}/3`);
        sample("attacks", rt);
        (results[rt.name].attacks as Record<string, Res[]>)[s].push(await runProc(rt.cmd, [...rt.args, "attack", join(FIX, "attacks", s)]));
      }
  }
  if (want("hold")) {
    for (const rt of runtimes) {
      console.error(`[${rt.name}] hold`);
      results[rt.name].hold_doc = await hold(rt, FIX);
      results[rt.name].hold_none = await hold(rt, "none");
    }
  }
  const idle: Json = {};
  if (want("idle")) {
    console.error("[idle servers]");
    // The Node (Yjs) server was retired (cut-over step 7, D-229): only the Rust server's idle RSS is measured.
    idle.yjs = { error: "the Node server was retired (cut-over step 7)" };
    if (existsSync(SERVER_BIN)) idle.yrs = await idleServer(SERVER_BIN, [], tmpdir());
  }
  results.idle_rss_bytes = idle;
  if (CALIB) {
    results.calib = await runCalib(calibRoot, calibSlugs);
    printCalib(results.calib, calibRoot);
  }

  const h = (rs: Res[] | undefined) => rs?.find((r) => !isKilled(r) && "text_hash" in r) as Json | undefined;
  const hashMismatches: string[] = [];
  for (const rt of yrsRts) {
    const A = results.yjs.attacks as Record<string, Res[]>;
    const B = results[rt.name].attacks as Record<string, Res[]>;
    for (const s of slugs) {
      const a = h(A[s])?.text_hash;
      const b = h(B[s])?.text_hash;
      if (a && b && a !== b) hashMismatches.push(`${s}: yjs ${String(a)} ${rt.name} ${String(b)}`);
    }
    const ta = h(results.yjs.typing as Res[])?.text_hash;
    const tb = h(results[rt.name].typing as Res[])?.text_hash;
    if (ta && tb && ta !== tb) hashMismatches.push(`typing: yjs ${String(ta)} ${rt.name} ${String(tb)}`);
    const la = (results.yjs.load as Json | undefined)?.text_hash;
    const lb = (results[rt.name].load as Json | undefined)?.text_hash;
    if (la && lb && la !== lb) hashMismatches.push(`load: yjs ${String(la)} ${rt.name} ${String(lb)}`);
  }
  writeFileSync(OUT, JSON.stringify({ meta, results, hashMismatches, machineLoad: loadSamples, yrsBins: BINS }, null, 1));

  // ------------------------------------------------------------- table ---
  // Columns: yjs, each yrs bin, then yjs / <name> per bin, then first / last when 2+ bins.
  const names = runtimes.map((r) => r.name);
  const yn = yrsRts.map((r) => r.name);
  const ratioHeads = [...yn.map((n) => `yjs ÷ ${n}`), ...(yn.length >= 2 ? [`${yn[0]} ÷ ${yn[yn.length - 1]}`] : [])];
  const lines: string[] = [];
  const cells = (vals: string[], nums: (number | undefined)[]) => {
    const rs = yn.map((_, i) => ratio(nums[0], nums[i + 1]));
    if (yn.length >= 2) rs.push(ratio(nums[1], nums[nums.length - 1]));
    lines.push(`| ${[...vals, ...rs].join(" | ")} |`);
  };
  const row = (label: string, vs: (number | undefined)[], d = 2) => cells([label, ...vs.map((v) => fmt(v, d))], vs);
  const head = (title: string, section?: string) => {
    lines.push("", `### ${title}`, "");
    const ss = section ? loadSamples[section] : undefined;
    if (ss?.length) {
      const lo = Math.min(...ss.map((x) => x.loadavg1));
      const hi = Math.max(...ss.map((x) => x.loadavg1));
      const nc = ss[0].cpus;
      lines.push(`Machine load (1-min avg) min-max: ${lo.toFixed(2)}-${hi.toFixed(2)} (${nc} cores)`, "");
      if (hi > nc) lines.push(`WARNING: machine load max ${hi.toFixed(2)} is above the core count (${nc}); timings in this section are noisy.`, "");
    }
    lines.push(`| metric | ${[...names, ...ratioHeads].join(" | ")} |`, `|${"---|".repeat(1 + names.length + ratioHeads.length)}`);
  };

  lines.push(`Fixture: ${String(meta.structs)} structs, ${String(meta.chars)} chars`);
  const typingStats = (R?: Json) => {
    const ok = ((R?.typing as Res[] | undefined) ?? []).filter((r): r is Json => !isKilled(r) && "per_update_ms" in r);
    if (!ok.length) return undefined;
    const med = [...ok].sort((p, q) => sum(num(p.per_update_ms)) - sum(num(q.per_update_ms)))[Math.floor(ok.length / 2)];
    const us = num(med.per_update_ms).map((x) => x * 1000);
    return { p50: median(us), p99: pct(us, 0.99), max: Math.max(...us), total: sum(num(med.per_update_ms)), rss: median(ok.map((r) => r.peak_rss_bytes as number)) };
  };
  if (want("typing")) {
    const t = names.map((n) => typingStats(results[n]));
    head("Typing (5000 keystrokes, per update)", "typing");
    row("p50 us", t.map((x) => x?.p50));
    row("p99 us", t.map((x) => x?.p99));
    row("max us", t.map((x) => x?.max));
    row("total ms", t.map((x) => x?.total));
    row("peak RSS MiB", t.map((x) => x && x.rss / 1048576));
  }

  const loadStats = (R?: Json) => {
    const l = R?.load as Json | undefined;
    if (!l || isKilled(l as Res) || !("load_ms" in l)) return undefined;
    return { load: median(num(l.load_ms)), sv: median(num(l.sv_ms)), full: median(num(l.full_ms)), svb: l.sv_bytes as number, fb: l.full_bytes as number };
  };
  if (want("load")) {
    const l = names.map((n) => loadStats(results[n]));
    head("Load (median of 7)", "load");
    row("load ms", l.map((x) => x?.load));
    row("encodeStateVector ms", l.map((x) => x?.sv));
    row("encode full update ms", l.map((x) => x?.full));
    row("SV bytes", l.map((x) => x?.svb), 0);
    row("full update bytes", l.map((x) => x?.fb), 0);
  }

  if (slugs.length) {
    head("Attacks (median of 3 runs; apply ms per update frame)", "attacks");
    for (const s of slugs) {
      const get = (R?: Json) => {
        const rs = (R?.attacks as Record<string, Res[]> | undefined)?.[s] ?? [];
        const ok = rs.filter((r): r is Json => !isKilled(r) && "apply_ms" in r);
        const killed = rs.filter(isKilled).length;
        if (!ok.length) return { text: killed ? "killed" : "-", n: undefined as number | undefined, rss: undefined as number | undefined, bytes: "" };
        const frames = num(ok[0].apply_ms).length;
        const perFrame = Array.from({ length: frames }, (_, i) => median(ok.map((r) => num(r.apply_ms)[i])));
        return {
          text: perFrame.map((x) => fmt(x, 1)).join(" / ") + (killed ? ` (${killed} killed)` : ""),
          n: perFrame.length === 1 ? perFrame[0] : sum(perFrame),
          rss: median(ok.map((r) => r.peak_rss_bytes as number)) / 1048576,
          bytes: num(ok[0].frame_bytes).join("/"),
        };
      };
      const g = names.map((n) => get(results[n]));
      const bytes = g.find((x) => x.bytes)?.bytes ?? "";
      cells([`${slugMeta[s].name} [frame ${bytes} B] apply ms`, ...g.map((x) => x.text)], g.map((x) => x.n));
      row(`${slugMeta[s].name} peak RSS MiB`, g.map((x) => x.rss), 0);
    }
  }

  const holdOf = (R: Json | undefined, k: string) => R?.[k] as { rss_bytes?: number; heap_bytes?: number } | undefined;
  const mib = (x?: number) => (x === undefined ? undefined : x / 1048576);
  if (want("hold") || want("idle")) head("Memory (hold, MiB)");
  if (want("hold")) {
    row("doc RSS", names.map((n) => mib(holdOf(results[n], "hold_doc")?.rss_bytes)), 1);
    row("doc heap", names.map((n) => mib(holdOf(results[n], "hold_doc")?.heap_bytes)), 1);
    row("baseline RSS", names.map((n) => mib(holdOf(results[n], "hold_none")?.rss_bytes)), 1);
    row("baseline heap", names.map((n) => mib(holdOf(results[n], "hold_none")?.heap_bytes)), 1);
  }
  if (want("idle")) {
    const iy = typeof idle.yjs === "number" ? idle.yjs : undefined;
    const ix = typeof idle.yrs === "number" ? idle.yrs : undefined;
    // The Rust server is a separate binary, shown under the first yrs column.
    row("idle server RSS (node vs rust)", names.map((n) => mib(n === "yjs" ? iy : n === yn[0] ? ix : undefined)), 1);
  }
  lines.push("", hashMismatches.length ? `Text hash MISMATCHES:\n${hashMismatches.join("\n")}` : "Text hashes: no mismatches (or yrs side absent).");
  console.log(lines.join("\n"));
}

// ------------------------------------------------------- calibration ---
// Rounds interleave every selected scenario (round r runs each once, per yrs bin), so a load
// change on this shared machine spreads over all of them; load is sampled before each process.
async function runCalib(root: string, caseSlugs: string[]): Promise<Json> {
  const out: Json = {};
  const v2max = join(root, "v2max");
  const jobs: { key: string; args: string[] }[] = [];
  const CASE_ORDER = (await import("./fixtures.js")).CALIB_CASES.map((c) => slugOf(c.name)).filter((s) => caseSlugs.includes(s));
  for (const s of CASE_ORDER) if (want(`calib-${s}`)) jobs.push({ key: `calib-${s}`, args: ["estimate", join(root, "cases", s)] });
  if (existsSync(v2max)) {
    if (want("calib-keystroke")) jobs.push({ key: "calib-keystroke", args: ["keystroke", v2max] });
    if (want("calib-reload")) jobs.push({ key: "calib-reload", args: ["reload", v2max, SERVER_BIN] });
  }
  if (existsSync(join(root, "hard")) && want("calib-reload-hard")) jobs.push({ key: "calib-reload-hard", args: ["reload", join(root, "hard"), SERVER_BIN] });
  for (const rt of yrsRts) {
    const R: Record<string, Res[]> = {};
    for (const j of jobs) R[j.key] = [];
    out[rt.name] = R;
  }
  for (let r = 0; r < 3; r++)
    for (const j of jobs)
      for (const rt of yrsRts) {
        console.error(`[${rt.name}] ${j.key} ${r + 1}/3`);
        sample("calib", rt);
        (out[rt.name] as Record<string, Res[]>)[j.key].push(await runProc(rt.cmd, [...rt.args, ...j.args]));
      }
  if (want("calib-hold")) {
    const targets = [["v2max", v2max], ["500k", FIX], ["hard", join(root, "hard")], ["none", "none"]].filter(([, p]) => p === "none" || existsSync(p));
    for (const rt of yrsRts) {
      const H: Record<string, unknown[]> = {};
      for (let r = 0; r < 3; r++)
        for (const [name, p] of targets) {
          console.error(`[${rt.name}] hold ${name} ${r + 1}/3`);
          sample("calib-hold", rt);
          (H[name] ??= []).push(await hold(rt, p));
        }
      (out[rt.name] as Json).hold = H;
    }
  }
  out.sizes = existsSync(join(root, "sizes.json")) ? JSON.parse(readFileSync(join(root, "sizes.json"), "utf8")) : null;
  out.machineLoad = loadSamples;
  return out;
}

function printCalib(calib: unknown, root: string) {
  const C = calib as Json;
  const lines: string[] = [];
  const loadLine = (section: string) => {
    const ss = loadSamples[section];
    if (!ss?.length) return;
    const ls = ss.map((x) => x.loadavg1);
    lines.push(`Machine load (1-min avg) min/median/max: ${Math.min(...ls).toFixed(2)}/${median(ls).toFixed(2)}/${Math.max(...ls).toFixed(2)} (${ss[0].cpus} cores)`, "");
  };
  for (const rt of yrsRts) {
    const R = C[rt.name] as Record<string, Res[]> & { hold?: Record<string, { rss_bytes?: number; heap_bytes?: number }[]> };
    lines.push("", `### Calibration C1 (${rt.name}; per frame: median of 3 fresh processes)`, "");
    loadLine("calib");
    lines.push("| case | kind | frame | bytes | new_structs | new_ranges | bytes_moved | covered | integration_steps | merge_moves | estimate ms | apply ms |", "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const [key, runs] of Object.entries(R)) {
      if (!key.startsWith("calib-") || key === "calib-keystroke" || key.startsWith("calib-reload")) continue;
      const ok = runs.filter((r): r is Json => !isKilled(r) && "frames" in r);
      const slug = key.slice("calib-".length);
      const meta = JSON.parse(readFileSync(join(root, "cases", slug, "meta.json"), "utf8")) as { name: string; kind: string };
      if (!ok.length) {
        lines.push(`| ${meta.name} | ${meta.kind} | - | - | ${runs.map((r) => (isKilled(r) ? "killed" : String((r as Json).error))).join("; ")} |`);
        continue;
      }
      const fr = ok[0].frames as Json[];
      fr.forEach((f, i) => {
        const rep = f.report as Record<string, number> | undefined;
        const med = (k: string) => median(ok.map((r) => ((r.frames as Json[])[i][k] as number) ?? NaN));
        const t = (k: string) => (rep ? rep[k].toLocaleString("en-US") : String(f.scan_error));
        lines.push(`| ${meta.name} | ${meta.kind} | ${i + 1}/${fr.length} | ${f.frame_bytes as number} | ${t("new_structs")} | ${t("new_ranges")} | ${t("bytes_moved")} | ${t("covered")} | ${t("integration_steps")} | ${t("merge_moves")} | ${fmt(med("estimate_ms"))} | ${fmt(med("apply_ms"))} |`);
      });
    }
    const ks = (R["calib-keystroke"] ?? []).filter((r): r is Json => !isKilled(r) && "total_ms" in r);
    if (ks.length) {
      lines.push("", `### C6 keystroke on the V2_MAX document (${String(ks[0].structs)} structs, frame ${String(ks[0].frame_bytes)} B, text ${String(ks[0].text_bytes)} B)`, "");
      lines.push("| part | p50 ms (median of runs) | p99 ms (max of runs) |", "|---|---:|---:|");
      for (const k of ["parse_ms", "admit_ms", "apply_mirror_ms", "apply_main_ms", "total_ms"]) {
        lines.push(`| ${k} | ${fmt(median(ks.map((r) => median(num(r[k])))), 3)} | ${fmt(Math.max(...ks.map((r) => pct(num(r[k]), 0.99))), 3)} |`);
      }
      lines.push("", `verdicts ${JSON.stringify(ks.map((r) => r.verdicts))}; first frame ${JSON.stringify(ks[0].first)}; max report after it ${JSON.stringify(ks[0].max_report)}`);
    }
    for (const [rk, label] of [["calib-reload", "V2_MAX"], ["calib-reload-hard", "HARD"]]) {
      const rl = (R[rk] ?? []).filter((r): r is Json => !isKilled(r) && "reload_ms" in r);
      if (rl.length) {
        lines.push("", `### C7 kill, respawn, reload of the ${label} mirror (${String(rl[0].structs)} structs; median of runs)`, "");
        for (const k of ["cold_load_ms", "kill_ms", "reload_ms"]) lines.push(`- ${k}: ${fmt(median(rl.map((r) => r[k] as number)))} (all: ${rl.map((r) => fmt(r[k] as number)).join(", ")})`);
        lines.push(`- killed: ${rl.map((r) => String(r.killed)).join(", ")}; reloaded: ${rl.map((r) => String(r.reloaded)).join(", ")}; then: ${String(rl[0].then)}`);
      }
    }
    if (R.hold) {
      lines.push("", "### C5 hold (median of 3 processes, MiB)", "");
      loadLine("calib-hold");
      for (const [name, hs] of Object.entries(R.hold)) {
        const ok = hs.filter((h) => h.heap_bytes !== undefined);
        if (!ok.length) continue;
        lines.push(`- ${name}: heap ${fmt(median(ok.map((h) => h.heap_bytes!)) / 1048576, 1)}, RSS ${fmt(median(ok.map((h) => h.rss_bytes!)) / 1048576, 1)}`);
      }
    }
  }
  if (yrsRts.length) lines.push(...fitC1(C[yrsRts[0].name] as Record<string, Res[]>, root));
  if (C.sizes) lines.push("", "### C3 sizes", "", "```", JSON.stringify(C.sizes, null, 1), "```");
  console.log(lines.join("\n"));
}

// C1/C2 fit. Each attack row is charged to the term Phase C built it for (TARGET); an honest
// frame to its dominant term under the attack fit. k = the worst apply ms per unit over those
// frames (frames under 5 ms are fixed overhead and left out). L = 125 ms / k (half the 250 ms
// deadline, so two terms at their limits still fit), floored to 2 significant digits; it must
// be ≥ 2 × the largest value of an honest frame Phase C requires to be accepted (MAY_REFUSE
// excepted: those may be refused and recovered), and that frame's apply × 4 (a 4× slower
// machine) must fit the deadline. Counts stay Phase C's (D-066.1): their time at the cap is shown.
const TERMS = ["new_structs", "new_ranges", "bytes_moved", "covered", "integration_steps", "merge_moves"] as const;
type Term = (typeof TERMS)[number];
const TARGET: [RegExp, Term | null][] = [
  [/^wideDelete/, "covered"],
  [/^(mergePairs|oneRangeMerges|exactRangeMerges)/, "merge_moves"],
  [/^(frontSplits|twoFrameDeleteSplits|inFrameDeleteSplits)/, "bytes_moved"],
  [/^deleteSplits/, "new_ranges"],
  [/^(twoFrame|accumulated|chainInGap|rightNullEarlyOrigin)\(/, "integration_steps"],
  [/^(deletedChain|mergeBack)/, "new_structs"],
  // EST-1, after the split-offset patch: these apply in the time of their items, not of their string term.
  [/^(descendingOriginSplits|freshReplaceAll|bisectingOriginSplits)/, null],
  // R3-A (D-098): the walk weight, the frame's own splits and the interim X0/X4 charges are all
  // in bytes moved, so these rows check their weights against its k.
  [/^(multiBlockBisect|ownSplitsThenRanges|chainedRun|surrogateCuts)\(/, "bytes_moved"],
];
const MAY_REFUSE = /^(selectAllDelete|ds033Batch)/;
const CAPS: Partial<Record<Term, number>> = { new_structs: 150_000, new_ranges: 250_000 };
const floor2 = (x: number) => {
  const p = 10 ** (Math.floor(Math.log10(x)) - 1);
  return Math.floor(x / p) * p;
};

function fitC1(R: Record<string, Res[]>, root: string): string[] {
  type F = { row: string; kind: string; builder: string; rep: Record<Term, number>; ms: number };
  const frames: F[] = [];
  for (const [key, runs] of Object.entries(R)) {
    if (!key.startsWith("calib-") || key === "calib-keystroke" || key.startsWith("calib-reload") || key === "hold") continue;
    const ok = runs.filter((r): r is Json => !isKilled(r) && "frames" in r);
    if (!ok.length) continue;
    const meta = JSON.parse(readFileSync(join(root, "cases", key.slice(6), "meta.json"), "utf8")) as { name: string; kind: string; builder: string };
    (ok[0].frames as Json[]).forEach((f, i) => {
      if (!f.report) return;
      frames.push({ row: meta.name, kind: meta.kind, builder: meta.builder, rep: f.report as Record<Term, number>, ms: median(ok.map((r) => (r.frames as Json[])[i].apply_ms as number)) });
    });
  }
  const k = {} as Record<Term, { k: number; row: string }>;
  for (const t of TERMS) k[t] = { k: 0, row: "-" };
  const charge = (f: F, t: Term) => {
    if (f.ms < 5 || !f.rep[t]) return;
    const r = f.ms / f.rep[t];
    if (r > k[t].k) k[t] = { k: r, row: f.row };
  };
  for (const f of frames) if (f.kind === "attack") {
    const t = TARGET.find(([re]) => re.test(f.builder))?.[1];
    if (t) charge(f, t);
  }
  const attackK = Object.fromEntries(TERMS.map((t) => [t, k[t].k])) as Record<Term, number>;
  for (const f of frames) if (f.kind === "honest") {
    const dom = TERMS.reduce((a, t) => (attackK[t] * f.rep[t] > attackK[a] * f.rep[a] ? t : a), TERMS[0]);
    charge(f, dom);
  }
  const out = ["", "### C1/C2 fit (per-term worst ms per unit; L = 125 ms / k)", "",
    "| term | k ns/unit | worst row | 250 ms / k | L = floor2(125 ms / k) | largest must-accept honest (row) | 2 × honest | that row's apply ms × 4 | largest may-refuse honest | verdict |",
    "|---|---:|---|---:|---:|---|---:|---:|---:|---|"];
  const limits = {} as Record<Term, number>;
  for (const t of TERMS) {
    const kk = k[t].k;
    const L = CAPS[t] ?? (kk ? floor2(125 / kk) : Infinity);
    limits[t] = L;
    const must = frames.filter((f) => f.kind === "honest" && !MAY_REFUSE.test(f.builder)).sort((a, b) => b.rep[t] - a.rep[t])[0];
    const may = frames.filter((f) => f.kind === "honest" && MAY_REFUSE.test(f.builder)).sort((a, b) => b.rep[t] - a.rep[t])[0];
    const floorV = 2 * (must?.rep[t] ?? 0);
    const slow = 4 * (must?.ms ?? 0);
    const verdict = [L >= floorV ? "" : "L < 2×honest", slow <= 250 ? "" : "honest×4 > 250 ms", CAPS[t] ? `cap (Phase C) at k: ${fmt(CAPS[t]! * kk, 0)} ms` : ""].filter(Boolean).join("; ") || "fits";
    out.push(`| ${t} | ${fmt(kk * 1e6, 4)} | ${k[t].row} | ${fmt(kk ? 250 / kk : NaN, 0)} | ${fmt(L, 0)} | ${fmt(must?.rep[t], 0)} (${must?.row ?? "-"}) | ${fmt(floorV, 0)} | ${fmt(slow, 1)} | ${fmt(may?.rep[t], 0)} (${may?.row ?? "-"}) | ${verdict} |`);
  }
  out.push("", "Frames admitted by those L (counts at Phase C's caps) whose apply passes 125 ms:", "");
  for (const f of frames) {
    const admitted = TERMS.every((t) => f.rep[t] <= limits[t]);
    if (admitted && f.ms > 125) out.push(`- ${f.row} (${f.kind}): ${fmt(f.ms, 1)} ms`);
  }
  out.push("", "Honest frames refused by those L:", "");
  for (const f of frames) {
    const over = TERMS.filter((t) => f.rep[t] > limits[t]);
    if (f.kind === "honest" && over.length) out.push(`- ${f.row}: ${over.join(", ")} (apply ${fmt(f.ms, 1)} ms)`);
  }
  return out;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
