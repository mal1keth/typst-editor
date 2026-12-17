// CRDT bench orchestrator (contract: .swarm/specs/CB-shared.md).
// node --import tsx scripts/crdt-bench/run.ts [--fix dir] [--bin path] [--server-bin path] [--timeout s] [--out file]
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generate } from "./fixtures.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(HERE, "../..");

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const FIX = resolve(arg("--fix", join(process.env.TMPDIR ?? tmpdir(), "crdt-bench")));
const BIN = resolve(arg("--bin", "../../rust-server/target/release/examples/crdt_bench"));
const SERVER_BIN = resolve(arg("--server-bin", "../../rust-server/target/release/typst-editor-server"));
const TIMEOUT = Number(arg("--timeout", "180"));
const OUT = arg("--out", join(FIX, "results.json"));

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

const runtimes: { name: "yjs" | "yrs"; cmd: string; args: string[] }[] = [
  { name: "yjs", cmd: process.execPath, args: ["--expose-gc", join(HERE, "yjs.mjs")] },
];
if (existsSync(BIN)) runtimes.push({ name: "yrs", cmd: BIN, args: [] });
else console.error(`crdt_bench not found at ${BIN}: yrs column left empty`);

async function hold(rt: (typeof runtimes)[number], target: string) {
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
  const { SCENARIOS, slugOf } = await import("./fixtures.js");
  const slugs = SCENARIOS.map((s) => slugOf(s.name)).filter((s) => attackDirs.includes(s));

  const results: Record<string, Json> = {};
  for (const rt of runtimes) {
    const R: Json = { typing: [], attacks: {} };
    results[rt.name] = R;
    console.error(`[${rt.name}] typing`);
    for (let i = 0; i < 3; i++) (R.typing as Res[]).push(await runProc(rt.cmd, [...rt.args, "typing", FIX]));
    console.error(`[${rt.name}] load`);
    R.load = await runProc(rt.cmd, [...rt.args, "load", FIX, "7"]);
    for (const s of slugs) {
      console.error(`[${rt.name}] attack ${s}`);
      const runs: Res[] = [];
      for (let i = 0; i < 3; i++) runs.push(await runProc(rt.cmd, [...rt.args, "attack", join(FIX, "attacks", s)]));
      (R.attacks as Record<string, Res[]>)[s] = runs;
    }
    console.error(`[${rt.name}] hold`);
    R.hold_doc = await hold(rt, FIX);
    R.hold_none = await hold(rt, "none");
  }
  console.error("[idle servers]");
  const idle: Json = {
    yjs: await idleServer(process.execPath, ["--import", "tsx", "src/index.ts"], SERVER_DIR),
  };
  if (existsSync(SERVER_BIN)) idle.yrs = await idleServer(SERVER_BIN, [], tmpdir());
  results.idle_rss_bytes = idle;

  const hashMismatches: string[] = [];
  if (results.yjs && results.yrs) {
    const h = (rs: Res[] | undefined) => rs?.find((r) => !isKilled(r) && "text_hash" in r) as Json | undefined;
    const A = results.yjs.attacks as Record<string, Res[]>;
    const B = results.yrs.attacks as Record<string, Res[]>;
    for (const s of slugs) {
      const a = h(A[s])?.text_hash;
      const b = h(B[s])?.text_hash;
      if (a && b && a !== b) hashMismatches.push(`${s}: yjs ${String(a)} yrs ${String(b)}`);
    }
    const ta = h(results.yjs.typing as Res[])?.text_hash;
    const tb = h(results.yrs.typing as Res[])?.text_hash;
    if (ta && tb && ta !== tb) hashMismatches.push(`typing: yjs ${String(ta)} yrs ${String(tb)}`);
    const la = (results.yjs.load as Json).text_hash;
    const lb = (results.yrs.load as Json).text_hash;
    if (la && lb && la !== lb) hashMismatches.push(`load: yjs ${String(la)} yrs ${String(lb)}`);
  }
  writeFileSync(OUT, JSON.stringify({ meta, results, hashMismatches }, null, 1));

  // ------------------------------------------------------------- table ---
  const Y = results.yjs;
  const X = results.yrs;
  const lines: string[] = [];
  const row = (label: string, a?: number, b?: number, d = 2) =>
    lines.push(`| ${label} | ${fmt(a, d)} | ${fmt(b, d)} | ${ratio(a, b)} |`);
  const head = (title: string) => lines.push("", `### ${title}`, "", "| metric | yjs | yrs | yjs/yrs |", "|---|---|---|---|");

  lines.push(`Fixture: ${String(meta.structs)} structs, ${String(meta.chars)} chars`);
  const typingStats = (R?: Json) => {
    const ok = ((R?.typing as Res[] | undefined) ?? []).filter((r): r is Json => !isKilled(r) && "per_update_ms" in r);
    if (!ok.length) return undefined;
    const med = [...ok].sort((p, q) => sum(num(p.per_update_ms)) - sum(num(q.per_update_ms)))[Math.floor(ok.length / 2)];
    const us = num(med.per_update_ms).map((x) => x * 1000);
    return { p50: median(us), p99: pct(us, 0.99), max: Math.max(...us), total: sum(num(med.per_update_ms)), rss: median(ok.map((r) => r.peak_rss_bytes as number)) };
  };
  const ty = typingStats(Y);
  const tx = typingStats(X);
  head("Typing (5000 keystrokes, per update)");
  row("p50 us", ty?.p50, tx?.p50);
  row("p99 us", ty?.p99, tx?.p99);
  row("max us", ty?.max, tx?.max);
  row("total ms", ty?.total, tx?.total);
  row("peak RSS MiB", ty && ty.rss / 1048576, tx && tx.rss / 1048576);

  const loadStats = (R?: Json) => {
    const l = R?.load as Json | undefined;
    if (!l || isKilled(l as Res) || !("load_ms" in l)) return undefined;
    return { load: median(num(l.load_ms)), sv: median(num(l.sv_ms)), full: median(num(l.full_ms)), svb: l.sv_bytes as number, fb: l.full_bytes as number };
  };
  const ly = loadStats(Y);
  const lx = loadStats(X);
  head("Load (median of 7)");
  row("load ms", ly?.load, lx?.load);
  row("encodeStateVector ms", ly?.sv, lx?.sv);
  row("encode full update ms", ly?.full, lx?.full);
  row("SV bytes", ly?.svb, lx?.svb, 0);
  row("full update bytes", ly?.fb, lx?.fb, 0);

  head("Attacks (median of 3 runs; apply ms per update frame)");
  for (const s of slugs) {
    const get = (R?: Json) => {
      const rs = (R?.attacks as Record<string, Res[]> | undefined)?.[s] ?? [];
      const ok = rs.filter((r): r is Json => !isKilled(r) && "apply_ms" in r);
      if (!ok.length) return { text: rs.some(isKilled) ? "killed" : "-", n: undefined as number | undefined, rss: undefined as number | undefined, bytes: "" };
      const frames = num(ok[0].apply_ms).length;
      const perFrame = Array.from({ length: frames }, (_, i) => median(ok.map((r) => num(r.apply_ms)[i])));
      return {
        text: perFrame.map((x) => fmt(x, 1)).join(" / "),
        n: perFrame.length === 1 ? perFrame[0] : sum(perFrame),
        rss: median(ok.map((r) => r.peak_rss_bytes as number)) / 1048576,
        bytes: num(ok[0].frame_bytes).join("/"),
      };
    };
    const a = get(Y);
    const b = get(X);
    const killed = (R?: Json) => ((R?.attacks as Record<string, Res[]> | undefined)?.[s] ?? []).filter(isKilled).length;
    lines.push(
      `| ${slugMeta[s].name} [frame ${a.bytes || b.bytes} B] apply ms | ${a.text}${killed(Y) ? ` (${killed(Y)} killed)` : ""} | ${b.text}${killed(X) ? ` (${killed(X)} killed)` : ""} | ${ratio(a.n, b.n)} |`,
    );
    lines.push(`| ${slugMeta[s].name} peak RSS MiB | ${fmt(a.rss, 0)} | ${fmt(b.rss, 0)} | ${ratio(a.rss, b.rss)} |`);
  }

  const holdOf = (R: Json | undefined, k: string) => R?.[k] as { rss_bytes?: number; heap_bytes?: number } | undefined;
  head("Memory (hold, MiB)");
  const mib = (x?: number) => (x === undefined ? undefined : x / 1048576);
  row("doc RSS", mib(holdOf(Y, "hold_doc")?.rss_bytes), mib(holdOf(X, "hold_doc")?.rss_bytes), 1);
  row("doc heap", mib(holdOf(Y, "hold_doc")?.heap_bytes), mib(holdOf(X, "hold_doc")?.heap_bytes), 1);
  row("baseline RSS", mib(holdOf(Y, "hold_none")?.rss_bytes), mib(holdOf(X, "hold_none")?.rss_bytes), 1);
  row("baseline heap", mib(holdOf(Y, "hold_none")?.heap_bytes), mib(holdOf(X, "hold_none")?.heap_bytes), 1);
  const iy = typeof idle.yjs === "number" ? idle.yjs : undefined;
  const ix = typeof idle.yrs === "number" ? idle.yrs : undefined;
  row("idle server RSS (node vs rust)", mib(iy), mib(ix), 1);
  lines.push("", hashMismatches.length ? `Text hash MISMATCHES:\n${hashMismatches.join("\n")}` : "Text hashes: no mismatches (or yrs side absent).");
  console.log(lines.join("\n"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
