#!/usr/bin/env node
// Native Typst CLI baseline (0.14.2, same Typst as typst.ts 0.7.0-rc2) for every fixture.
//
//   node bench/native/run-native.mjs [--fixtures bench/.fixtures] [--only prose-10,math-100]
//        [--runs 5] [--out <dir>] [--incremental <k>] [--typst <bin>]
//
// Writes <out>/native.json (default out: bench/results/native):
//   { typstVersion, typstBin, machine, runs, fixtures: [ { name, pages, runs: [{wallMs, compileMs, exportMs}],
//     compileOnlyMs: [...], incrementalMs: [...], typstVersion } ] }
//
// What is measured (typst compile --ignore-system-fonts --font-path apps/web/public/fonts/typst
//                   --timings t.json <main> out.pdf):
//  * wallMs      process spawn -> exit of a SEPARATE `typst compile` without --timings (includes process start,
//                embedded+Noto font loading, writing the PDF; not inflated by writing the trace).
//  * a fixture that throws is recorded as { name, pages, error } and the loop continues.
//  * --timings   (a different run than wallMs) Chrome-trace JSON (B/E events, ts in microseconds). Top-level span "compile once" wraps
//                everything; its children are:
//                  "compile" = world setup + parsing + evaluation + layout of ALL pages (the part
//                              typst.ts `compile` also does); it contains "eval" and "layout (n)" sub-spans
//                  "pdf"     = PDF export (the part the browser does not do; it exports a vector artifact)
//                -> compileMs = duration of the "compile" event, exportMs = duration of the "pdf" event.
//  * compileOnlyMs: wall of `typst query ... "<bench-no-such-label>"` (compile without export; `query` has no
//                --timings). Includes process start + font loading, like wallMs.
//  * incrementalMs: warm recompiles measured with `typst watch` (see incremental() below); [] when skipped.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { join, resolve } from "node:path";
import os from "node:os";
import { ensureTypst, verifiedInfo, FONT_DIR, REPO_ROOT, TYPST_VERSION } from "./typst-bin.mjs";

const COMMON = ["--ignore-system-fonts", "--font-path", FONT_DIR];

/**
 * Compile/export spans (ms) from a typst --timings Chrome-trace file.
 *
 * The trace is ONE line of JSON (`[{"name":"x","cat":"typst","ph":"B","ts":1.0,"pid":1,"tid":1,"args":null},...]`)
 * and reaches several GB for 1,000-page documents, far beyond V8's 512 MB string limit, so it is never
 * JSON.parse'd: it is read in 8 MB chunks and only each event's name/ph/ts prefix is matched. Memory is
 * bounded by the chunk size plus the (shallow) open-span stack. Events are assumed to start with
 * `{"name":"...","cat":"...","ph":"B|E","ts":N` as typst 0.14 writes them; a trace that yields no events throws.
 */
export function parseTimings(file) {
  const spans = { compile: 0, pdf: 0, total: 0 };
  const stack = [];
  const re = /\{"name":"((?:[^"\\]|\\.)*)","cat":"(?:[^"\\]|\\.)*","ph":"([BE])","ts":([0-9.eE+-]+)/g;
  const START = '{"name":"';
  const CHUNK = 8 << 20;
  const fd = openSync(file, "r");
  let events = 0;
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let carry = "";
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK, null);
      const last = n === 0;
      // latin1: 1 byte = 1 char, so a chunk boundary can never split a character; names are ASCII anyway
      const text = carry + buf.toString("latin1", 0, n);
      // an event may be cut at the chunk end: only scan up to the start of the last (possibly partial) event
      let end = last ? text.length : text.lastIndexOf(START);
      if (end <= 0 && !last) { carry = text; continue; }
      re.lastIndex = 0;
      const scan = text.slice(0, end);
      let m;
      while ((m = re.exec(scan))) {
        events++;
        const ts = Number(m[3]);
        if (m[2] === "B") stack.push({ name: m[1], ts });
        else {
          const b = stack.pop();
          if (!b) continue;
          const ms = (ts - b.ts) / 1000;
          if (b.name === "compile") spans.compile += ms;
          else if (b.name === "pdf") spans.pdf += ms;
          else if (b.name === "compile once") spans.total += ms;
        }
      }
      carry = text.slice(end);
      if (last) break;
    }
  } finally {
    closeSync(fd);
  }
  if (!events) throw new Error(`no trace events found in ${file}`);
  return spans;
}

function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; }
const hr = () => Number(process.hrtime.bigint()) / 1e6;

/** One `typst compile` WITHOUT --timings: the wall time is not inflated by writing a (multi-GB) trace. */
function wallOnce(bin, dir, main, tmp) {
  const pdf = join(tmp, "wall.pdf");
  const t0 = hr();
  const r = spawnSync(bin, ["compile", ...COMMON, main, pdf], { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20 });
  const wallMs = hr() - t0;
  rmSync(pdf, { force: true });
  if (r.status !== 0) throw new Error(`typst compile failed (${dir}): ${(r.stderr || "").slice(0, 500)}`);
  return wallMs;
}

/** One `typst compile --timings` run: compile/export spans only (its own wall time includes writing the trace). */
function timingsOnce(bin, dir, main, tmp) {
  const tj = join(tmp, "timings.json"), pdf = join(tmp, "out.pdf");
  const r = spawnSync(bin, ["compile", ...COMMON, "--timings", tj, main, pdf], { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20 });
  rmSync(pdf, { force: true });
  try {
    if (r.status !== 0) throw new Error(`typst compile --timings failed (${dir}): ${(r.stderr || "").slice(0, 500)}`);
    const s = parseTimings(tj);
    return { compileMs: s.compile, exportMs: s.pdf };
  } finally {
    rmSync(tj, { force: true });
  }
}

/**
 * Per-run results {wallMs, compileMs, exportMs}. wallMs comes from a separate plain compile; compileMs/exportMs
 * from the --timings compile. Writing the trace is slow for big documents (GBs), so for fixtures with
 * >= 500 pages the --timings compile runs only min(runs, 2) times (the plain one still runs `runs` times); runs[]
 * then holds one entry per plain run, with the span values reused (cycled) from the timings runs.
 */
function measureRuns(bin, dir, man, runs, tmp) {
  const timingsRuns = (man.actualPages ?? 0) >= 500 ? Math.min(runs, 2) : runs;
  const spans = [];
  for (let i = 0; i < timingsRuns; i++) spans.push(timingsOnce(bin, dir, man.mainFile, tmp));
  const out = [];
  for (let i = 0; i < runs; i++) out.push({ wallMs: wallOnce(bin, dir, man.mainFile, tmp), ...spans[i % spans.length] });
  return out;
}

function queryOnce(bin, dir, main) {
  const t0 = hr();
  const r = spawnSync(bin, ["query", ...COMMON, main, "<bench-no-such-label>"], { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20 });
  const ms = hr() - t0;
  if (r.status !== 0) throw new Error(`typst query failed (${dir}): ${(r.stderr || "").slice(0, 500)}`);
  return ms;
}

/**
 * Warm recompile baseline: `typst watch` on a scratch copy of the fixture; append "a" at the end of
 * edit.startLine k times and read the time typst prints per recompile ("compiled successfully in 123ms").
 * Returns [] when the output cannot be parsed reliably.
 */
async function incremental(bin, dir, manifest, k, tmp) {
  const work = join(tmp, "watch");
  rmSync(work, { recursive: true, force: true });
  cpSync(dir, work, { recursive: true });
  rmSync(join(work, "bench-manifest.json"), { force: true });
  const file = join(work, manifest.edit.file);
  const lines = readFileSync(file, "utf8").split("\n");
  const child = spawn(bin, ["watch", ...COMMON, manifest.mainFile, join(work, "watch-out.pdf")], { cwd: work, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let buf = "";
  const results = [];
  let waiters = [];
  const onData = (d) => {
    buf += d.toString();
    // e.g. "[12:00:00] compiled successfully in 87.31ms" (units may be ms or s)
    const re = /compiled (?:successfully|with warnings)[^\n]*? in ([\d.]+)\s*(ms|s)\b/g;
    let m;
    let last = 0;
    while ((m = re.exec(buf))) { results.push(m[2] === "s" ? Number(m[1]) * 1000 : Number(m[1])); last = re.lastIndex; waiters.splice(0).forEach((w) => w()); }
    if (last) buf = buf.slice(last);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const waitFor = (n, ms) => new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error("timeout waiting for typst watch")), ms);
    const check = () => { if (results.length >= n) { clearTimeout(t); ok(); } else waiters.push(check); };
    check();
  });
  try {
    const t0 = hr();
    await waitFor(1, 300000); // initial compile
    const patience = 15000 + 6 * (hr() - t0);
    await new Promise((r) => setTimeout(r, 500)); // let the watcher register its file watches
    const initial = results.length;
    for (let i = 0; i < k; i++) {
      // the edit may be missed right after startup: retry (appending another letter) a few times
      for (let attempt = 0; ; attempt++) {
        lines[manifest.edit.startLine - 1] += "a";
        writeFileSync(file, lines.join("\n"));
        try { await waitFor(initial + i + 1, patience); break; } catch (e) { if (attempt >= 2) throw e; }
      }
      await new Promise((r) => setTimeout(r, 300)); // settle before the next edit
    }
    return results.slice(initial);
  } catch {
    return [];
  } finally {
    child.kill("SIGTERM");
    rmSync(work, { recursive: true, force: true });
  }
}

export async function runNative(opts = {}) {
  const fixturesDir = resolve(opts.fixtures ?? join(REPO_ROOT, "bench/.fixtures"));
  const runs = opts.runs ?? 5;
  const only = opts.only ? new Set(opts.only) : null;
  const bin = opts.typst ?? (await ensureTypst());
  const log = opts.log ?? ((s) => console.error(s));
  const names = readdirSync(fixturesDir).filter((n) => existsSync(join(fixturesDir, n, "bench-manifest.json")) && (!only || only.has(n)));
  const order = (n) => { const m = /-(\d+)$/.exec(n); return [n.startsWith("template") ? 1 : 0, m ? Number(m[1]) : 0, n]; };
  names.sort((a, b) => { const x = order(a), y = order(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : 1); });
  const tmp = mkdtempSync(join(REPO_ROOT, "bench/.cache/native-"));
  const ver = spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout.trim();
  const result = {
    typstVersion: ver, typstBin: bin, typstSha256: verifiedInfo()?.sha256 ?? null, runs, date: new Date().toISOString(),
    machine: { platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model, cores: os.cpus().length, totalMemGB: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version },
    fixtures: [],
  };
  try {
    for (const name of names) {
      const dir = join(fixturesDir, name);
      let entry = { name, runs: [], compileOnlyMs: [], incrementalMs: [], typstVersion: TYPST_VERSION };
      try {
        const man = JSON.parse(readFileSync(join(dir, "bench-manifest.json"), "utf8"));
        entry.pages = man.actualPages;
        entry.runs = measureRuns(bin, dir, man, runs, tmp);
        for (let i = 0; i < runs; i++) entry.compileOnlyMs.push(queryOnce(bin, dir, man.mainFile));
        if (opts.incremental && man.edit?.startLine) entry.incrementalMs = await incremental(bin, dir, man, opts.incremental, tmp);
      } catch (e) {
        // one failing fixture must not lose the others: record it and carry on
        entry = { name, pages: entry.pages ?? null, error: String(e?.message ?? e).slice(0, 1000) };
        log(`${name}: FAILED ${entry.error.split("\n")[0]}`);
        result.fixtures.push(entry);
        continue;
      }
      const r = entry.runs;
      log(`${name}: ${entry.pages} pages  wall ${median(r.map((x) => x.wallMs)).toFixed(0)} ms  compile ${median(r.map((x) => x.compileMs)).toFixed(0)} ms  export ${median(r.map((x) => x.exportMs)).toFixed(0)} ms  compile-only ${median(entry.compileOnlyMs).toFixed(0)} ms${entry.incrementalMs.length ? `  incremental ${median(entry.incrementalMs).toFixed(0)} ms` : ""}`);
      result.fixtures.push(entry);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (opts.out !== null) {
    const out = resolve(opts.out ?? join(REPO_ROOT, "bench/results/native"));
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "native.json"), JSON.stringify(result, null, 2) + "\n");
    result.file = join(out, "native.json");
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2);
  const o = {};
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === "--fixtures") o.fixtures = a[++i];
    else if (k === "--only") o.only = a[++i].split(",");
    else if (k === "--runs") o.runs = Number(a[++i]);
    else if (k === "--out") o.out = a[++i];
    else if (k === "--incremental") o.incremental = Number(a[++i]);
    else if (k === "--typst") o.typst = resolve(a[++i]);
    else { console.error(`unknown argument ${k}`); process.exit(2); }
  }
  const r = await runNative(o);
  console.error(`wrote ${r.file}`);
}
