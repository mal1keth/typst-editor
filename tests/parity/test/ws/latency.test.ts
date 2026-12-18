// Keystroke latency of honest tabs while attackers keep the apply processes busy (plan §5.2 WS-14; D-068, D-069.2,
// D-070; perf/phase-c:docs/phase-c-for-rust.md, "Acceptance tests for the Rust server" item 2). Rust only, release
// build only, and only on request: PARITY_WS_LATENCY=1, and the 1-minute load average (os.loadavg, what `uptime`
// prints) under 16 (C-D049.9). Otherwise every row is skipped with a message. Run it alone, under .swarm/heavy.sh.
//
// The bound (HO item 2, stated in rust-server/docs/ws-port.md): an honest typist's keystroke round trip, from its
// frame's send to another tab's receipt of the relay, has p99 ≤ 400 ms when its document's mirror is on another apply
// process than the attackers'. Rows:
//   1. a typist on a V2_MAX document (200k structs, whole-state frames of about 7.8 MB of JSON, as the v2 web client
//      sends them), without and then with a concurrent attacker on another document, at the machine's own speed;
//   2. a sustained attack under a VPS-like slowdown (D-069.2), once with YJS_PROCESS_BUDGET_CORES=2 and once with 4
//      (D-070): several attacker identities send the costliest frames the default limits admit, continuously, while
//      honest typists on other documents type, and (N4, ws-review-fixes-plan-2.md) several more identities stream
//      8 MiB frames that carry no update, so honest frames queue for in-flight permits behind 8 MiB acquires (the
//      in-flight caps at their defaults). It reports the round trips, the server's CPU over time against the slowed
//      box's capacity, and when the first attack frame was refused by the budgets.
//
// The attack frame. D-069 asked for frames that run to the apply deadline. Since the split-offset patch (D-091) no
// frame the default limits admit comes near D-082's 600 ms: the slowest, wideDelete(1.5M), applies in 109 ms on the
// M1 and cannot be built under HARD over a socket, and the old slow shapes (descendingOriginSplits, the last-to-first
// replace-all) apply in 10-30 ms. A deadline-hitting frame exists only with the debug-only YJS_TEST_APPLY_DELAY_MS hook,
// which a release build does not have. So each attacker sends mergePairs(150k), admitted at about two thirds of
// max_merge_moves, on a fresh document each time: the costliest admitted frame that is cheap to set up (its base is
// "Hello world"). Every one is applied, on the main document and in the apply process.
//
// Slowdown (macOS): the server runs under `taskpolicy -c background`, which its apply processes inherit. That clamps
// it to a fixed CPU capacity of about one M1 P-core shared by every thread (a 4-core VPS 4× slower is one such core):
// one busy thread runs about 2.8× slower than unclamped and four concurrent ones about 3.5× each. The row measures the
// factor itself and reports it. Elsewhere the slowdown rows are skipped.
//
// Placement: a document's mirror goes to the small apply process holding the fewest mirrors, at load (D-062.7). The
// rows put every honest document on process 0 (opening a throwaway document on process 1 between them, then letting it
// unload), with enough idle honest documents there that the attackers' documents all go to process 1. One more typist
// is placed on process 1 on purpose: its round trips are reported, not bounded (a frame there waits behind the
// attackers' applies, and behind a kill of up to D-082's 600 ms if one ever comes).
import { execFileSync, fork, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { REPO_ROOT, TARGET } from "../../src/target.js";
import { connect, syncDoc, until, updateFrame, type WsConn } from "../../src/ws.js";
import { connectV3, docOfSync, updateV3, type V3Conn } from "../../src/ws3.js";
import {
  fragment,
  largeUndo,
  mergePairs,
  paste,
  prose,
  replaceAll,
  rng,
  serverDoc,
  structCount,
  type Built,
} from "../../crdt-bench/shapes.js";

const LOAD = loadavg()[0];
const WANTED = process.env.PARITY_WS_LATENCY === "1" && TARGET === "rust";
const RUN = WANTED && LOAD < 16;
const DARWIN = process.platform === "darwin";
/** PARITY_WS_SMOKE=1: short runs; the p99 and saturation bounds are reported, not asserted (D-223). */
const SMOKE = process.env.PARITY_WS_SMOKE === "1";
if (!WANTED) console.log("latency.test.ts: skipped (set PARITY_WS_LATENCY=1 and PARITY_TARGET=rust)");
else if (!RUN) console.log(`latency.test.ts: skipped, the 1-minute load average is ${LOAD.toFixed(2)} (≥ 16, C-D049.9)`);

/** HO item 2: the round-trip p99 of an honest typist on another apply process than the attackers. */
const P99_BOUND_MS = 400;
/** The process bucket per core, multiplied by YJS_PROCESS_BUDGET_CORES (D-070): D-093.3's capacity, Phase C's refill. */
const PROCESS_CAPACITY_PER_CORE = 2_000;
const PROCESS_REFILL_PER_CORE = 700;
const RELEASE_BIN = `${REPO_ROOT}/rust-server/target/release/typst-editor-server`;
const SLOW_DOWN = "Too many costly changes; slow down";

const conns: WsConn[] = [];
const conns3: V3Conn[] = [];
const dbs: Db[] = [];
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const savedUpTo = (c: WsConn, seq: number) => c.messages.some((m) => m.type === "saved" && (m.seq ?? 0) >= seq);
let sid = 0;
const session = (tag: string) => `tab-${tag}-${(++sid).toString().padStart(6, "0")}`;
let scratch = "";

function report(line: string): void {
  console.log(line);
  const file = process.env.PARITY_WS_REPORT;
  if (file) appendFileSync(file, `${line}\n`);
}

function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}
const fmt = (xs: number[]) =>
  `n ${xs.length}, p50 ${quantile(xs, 0.5).toFixed(1)} ms, p99 ${quantile(xs, 0.99).toFixed(1)} ms, max ${Math.max(...xs).toFixed(1)} ms`;

beforeAll(() => {
  if (!RUN) return;
  if (process.env.RUST_SERVER_BIN === undefined) {
    if (!existsSync(RELEASE_BIN)) throw new Error(`latency.test.ts needs a release build: bash .swarm/cargo.sh build --release (${RELEASE_BIN})`);
    process.env.RUST_SERVER_BIN = RELEASE_BIN;
  }
  scratch = mkdtempSync(join(tmpdir(), "ws-latency-"));
});

afterAll(async () => {
  for (const c of conns) c.terminate();
  for (const c of conns3) c.terminate();
  for (const d of dbs) d.close();
  for (const p of children) p.kill("SIGKILL");
  await stopAll();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

interface World {
  server: TestServer;
  db: Db;
}

async function boot(env: Record<string, string>, slowed: boolean, testLimits = ""): Promise<World> {
  const real = process.env.RUST_SERVER_BIN ?? RELEASE_BIN;
  let bin = real;
  if (slowed) {
    bin = join(scratch, "slowed-server.sh");
    writeFileSync(bin, `#!/bin/sh\nexec /usr/sbin/taskpolicy -c background "${real}" "$@"\n`);
    chmodSync(bin, 0o755);
  }
  const saved = process.env.RUST_SERVER_BIN;
  process.env.RUST_SERVER_BIN = bin;
  try {
    const server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "1000", YJS_GC_MS: "1000", ...(testLimits === "" ? {} : { YJS_TEST_LIMITS: testLimits }), ...env } });
    const db = openDb(server);
    dbs.push(db);
    return { server, db };
  } finally {
    process.env.RUST_SERVER_BIN = saved;
  }
}

function open(w: World, projectId: string, cookie: string, tag: string, file: string): WsConn {
  const c = connect(w.server, projectId, file, { cookie, session: session(tag) });
  conns.push(c);
  return c;
}

function openV3(w: World, projectId: string, cookie: string, tag: string, file: string): V3Conn {
  const c = connectV3(w.server, projectId, file, { cookie, session: session(tag) });
  conns3.push(c);
  return c;
}

/** `updates` merged `per` at a time: each merged frame is causally complete given the ones before it. */
function grouped(updates: Uint8Array[], per: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < updates.length; i += per) out.push(Y.mergeUpdates(updates.slice(i, i + per)));
  return out;
}

/** The history of a document of about `target` structs, built as `fragmentedTo` builds it, `per` transactions per frame. */
function fragmentedHistory(target: number, seed: number, per: number): Uint8Array[] {
  const r = rng(seed);
  const text = prose(r, 2000);
  const doc = serverDoc(text);
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  while (structCount(doc) < target) doc.transact(() => fragment(doc, 1000, [11, 12, 13], r));
  return [Y.encodeStateAsUpdate(serverDoc(text)), ...grouped(updates, per)];
}

/**
 * Install frames for `built.base` of a shapes.ts row whose base is `text` edited by `build` (as its builder makes it,
 * same seed): the edits `per` transactions a frame, as editors made them (one frame of the whole base can be over the
 * cost limits), then whatever else the base holds (largeUndo's select-all delete) as a last frame.
 */
function baseFrames(built: Built, text: string, build: (doc: Y.Doc) => void, per: number): Uint8Array[] {
  const doc = serverDoc(text);
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  build(doc);
  const sv = Y.encodeStateVector(doc);
  expect(Buffer.from(sv)).toEqual(Buffer.from(Y.encodeStateVector(built.base)));
  return [Y.encodeStateAsUpdate(serverDoc(text)), ...grouped(updates, per), Y.encodeStateAsUpdate(built.base, sv)];
}

/** Sends `frames` over `c` and waits until the last is saved. */
async function install(c: WsConn, frames: Uint8Array[], label: string): Promise<void> {
  frames.forEach((u, i) => c.sendRaw(updateFrame(u, { seq: i + 1 })));
  await Promise.race([
    until(() => savedUpTo(c, frames.length), `${label} installed`, 300_000),
    c.closed.then((x) => {
      throw new Error(`${label}: refused while installing: ${x.code} "${x.reason}"`);
    }),
  ]);
}

// ── CPU ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Seconds of CPU time `ps` reports for `pids`, summed. */
function cpuSeconds(pids: string[]): number {
  if (pids.length === 0) return 0;
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "time=", "-p", pids.join(",")], { encoding: "utf-8" });
  } catch {
    return 0;
  }
  let total = 0;
  for (const line of out.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const parts = line.split(":").map(Number);
    let s = 0;
    for (const p of parts) s = s * 60 + p;
    total += s;
  }
  return total;
}

/** The server listening on `port` and its apply processes. */
function serverPids(port: number): string[] {
  const pid = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf-8" }).trim().split("\n")[0];
  let kids: string[];
  try {
    kids = execFileSync("pgrep", ["-P", pid], { encoding: "utf-8" }).trim().split("\n").filter(Boolean);
  } catch {
    kids = [];
  }
  return [pid, ...kids];
}

const SPIN = "let x = 0; for (;;) x = (x * 1103515245 + 12345) | 0;";
const BURN = "const t = performance.now(); let x = 0; for (let i = 0; i < 2e8; i++) x = (x * 1103515245 + 12345) | 0; console.log(performance.now() - t + (x & 0));";

/** Wall ms of `n` concurrent copies of a fixed loop, clamped or not (the median copy). */
async function burn(n: number, clamped: boolean): Promise<number> {
  const runs = Array.from({ length: n }, () =>
    new Promise<number>((resolve, reject) => {
      const args = clamped ? ["-c", "background", process.execPath, "-e", BURN] : ["-e", BURN];
      const p = spawn(clamped ? "/usr/sbin/taskpolicy" : process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      p.stdout.on("data", (d: Buffer) => (out += d.toString()));
      p.on("exit", () => resolve(Number(out.trim())));
      p.on("error", reject);
    }),
  );
  return quantile(await Promise.all(runs), 0.5);
}

/** The clamped box's capacity in `ps` CPU seconds per second: 8 clamped spinners for 4 s. */
async function capacity(): Promise<number> {
  const ps = Array.from({ length: 8 }, () => spawn("/usr/sbin/taskpolicy", ["-c", "background", process.execPath, "-e", SPIN], { stdio: "ignore" }));
  children.push(...ps);
  await sleep(1500);
  const pids = ps.map((p) => String(p.pid));
  const a = cpuSeconds(pids);
  await sleep(4000);
  const b = cpuSeconds(pids);
  for (const p of ps) p.kill("SIGKILL");
  return (b - a) / 4;
}

// ── Typists and attackers ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * An honest tab typing one keystroke at a time at a random place and sending its whole state, as the v2 web client
 * does, at most every `gapMs`; a reader tab on the same document times each relay.
 */
class Typist {
  readonly rtts: number[] = [];
  readonly at: number[] = [];
  closed: { code: number; reason: string } | null = null;
  private running = false;
  private loop: Promise<void> | undefined;
  private doc!: Y.Doc;
  private readonly r = rng(99);

  constructor(
    readonly name: string,
    private readonly typist: WsConn,
    private readonly reader: WsConn,
    private readonly gapMs: number,
  ) {}

  async ready(): Promise<void> {
    this.doc = syncDoc(await this.typist.next("sync", { ms: 120_000 }));
    await this.reader.next("sync", { ms: 120_000 });
    this.doc.clientID = 77_777 + sid;
    void this.typist.closed.then((c) => (this.closed ??= c));
    void this.reader.closed.then((c) => (this.closed ??= c));
  }

  start(): void {
    this.running = true;
    this.loop = this.run();
  }

  private async run(): Promise<void> {
    let seq = 0;
    while (this.running && this.closed === null) {
      const text = this.doc.getText("content");
      text.insert(Math.floor(this.r() * (text.length + 1)), prose(this.r, 1));
      const frame = updateFrame(Y.encodeStateAsUpdate(this.doc), { seq: ++seq });
      const after = this.reader.messages.length;
      const t0 = performance.now();
      this.typist.sendRaw(frame);
      try {
        await this.reader.next("update", { after, ms: 60_000 });
      } catch {
        break;
      }
      const ms = performance.now() - t0;
      this.rtts.push(ms);
      this.at.push(t0);
      await sleep(Math.max(0, this.gapMs - ms));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  between(from: number, to: number): number[] {
    return this.rtts.filter((_, i) => this.at[i] >= from && this.at[i] < to);
  }
}

/**
 * The same typist over protocol v3 (D-223): it sends the keystroke's update since its state vector, as a binary frame
 * `updateV3(u, {seq})`, and the reader tab times the relayed binary "update".
 */
class TypistV3 {
  readonly rtts: number[] = [];
  readonly at: number[] = [];
  closed: { code: number; reason: string } | null = null;
  private running = false;
  private loop: Promise<void> | undefined;
  private doc!: Y.Doc;
  private readonly r = rng(99);

  constructor(
    readonly name: string,
    private readonly typist: V3Conn,
    private readonly reader: V3Conn,
    private readonly gapMs: number,
  ) {}

  async ready(): Promise<void> {
    const sync = await this.typist.next("sync", { ms: 120_000 });
    if (sync.kind !== "sync") throw new Error("the first binary message is not a sync");
    this.doc = docOfSync(sync);
    await this.reader.next("sync", { ms: 120_000 });
    this.doc.clientID = 77_777 + sid;
    void this.typist.closed.then((c) => (this.closed ??= c));
    void this.reader.closed.then((c) => (this.closed ??= c));
  }

  start(): void {
    this.running = true;
    this.loop = this.run();
  }

  private async run(): Promise<void> {
    let seq = 0;
    while (this.running && this.closed === null) {
      const sv = Y.encodeStateVector(this.doc);
      const text = this.doc.getText("content");
      text.insert(Math.floor(this.r() * (text.length + 1)), prose(this.r, 1));
      const frame = updateV3(Y.encodeStateAsUpdate(this.doc, sv), { seq: ++seq });
      const after = this.reader.messages.length;
      const t0 = performance.now();
      this.typist.sendBinary(frame);
      try {
        await this.reader.next("update", { after, ms: 60_000 });
      } catch {
        break;
      }
      const ms = performance.now() - t0;
      this.rtts.push(ms);
      this.at.push(t0);
      await sleep(Math.max(0, this.gapMs - ms));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
  }

  between(from: number, to: number): number[] {
    return this.rtts.filter((_, i) => this.at[i] >= from && this.at[i] < to);
  }
}

interface Attempt {
  t: number;
  identity: number;
  kind: "connect refused" | "seed refused" | "applied" | "killed" | "frame refused" | "busy" | "other";
  code: number;
  reason: string;
  ms: number;
}

// D-119.3: the attack and flood clients run in a child process (plain CommonJS, written to the scratch directory and
// forked), so the honest typists' round trips are not measured on an event loop busy building, sending and parsing
// their frames. The child asks this process for each fresh project (one database writer), reports each attempt with
// its wall-clock time (performance.timeOrigin + performance.now(), converted back here), and on "stop" ends its loops
// and sends what it counted.
const CHILD_SOURCE = String.raw`"use strict";
const { createRequire } = require("node:module");
const fs = require("node:fs");
const WebSocket = createRequire(process.env.LATENCY_PARITY_DIR + "/package.json")("ws");
const cfg = JSON.parse(process.env.LATENCY_CHILD);
const SLOW_DOWN = ${JSON.stringify(SLOW_DOWN)};
let running = true;
let sid = 0;
let req = 0;
const pending = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wall = () => performance.timeOrigin + performance.now();
process.on("message", (m) => {
  if (m.type === "project") {
    pending.get(m.req)(m.projectId);
    pending.delete(m.req);
  } else if (m.type === "stop") running = false;
});
const project = (identity) =>
  new Promise((resolve) => {
    pending.set(++req, resolve);
    process.send({ type: "project", req, identity });
  });
function open(projectId, file, cookie, tag) {
  const session = "tab-" + tag + "-c" + String(++sid).padStart(6, "0");
  const url = cfg.wsBase + "/ws/yjs/" + projectId + "/" + encodeURIComponent(file) + "?v=2&session=" + encodeURIComponent(session);
  const ws = new WebSocket(url, { headers: { Cookie: cookie } });
  const c = { ws, messages: [], waiters: new Set(), closeInfo: null };
  const wake = () => {
    for (const w of [...c.waiters]) w();
  };
  c.closed = new Promise((resolve) => {
    const done = (info) => {
      if (c.closeInfo) return;
      c.closeInfo = info;
      resolve(info);
      wake();
    };
    ws.on("close", (code, reason) => done({ code, reason: reason.toString("utf-8") }));
    ws.on("unexpected-response", (_q, res) => {
      res.resume();
      done({ code: 1006, reason: "HTTP " + res.statusCode });
    });
    ws.on("error", (err) => done({ code: 1006, reason: String(err.message) }));
  });
  ws.on("message", (data) => {
    try {
      c.messages.push(JSON.parse(Buffer.isBuffer(data) ? data.toString("utf-8") : Buffer.concat(data).toString("utf-8")));
    } catch {}
    wake();
  });
  return c;
}
// Resolves when pred() holds (true) or after ms (false); re-checked on every message and on the close.
function until(c, pred, ms) {
  return new Promise((resolve) => {
    if (pred()) return resolve(true);
    const check = () => pred() && finish(true);
    const timer = setTimeout(() => finish(false), ms);
    function finish(v) {
      clearTimeout(timer);
      c.waiters.delete(check);
      resolve(v);
    }
    c.waiters.add(check);
  });
}
const has = (c, type) => c.messages.some((m) => m.type === type);
const savedUpTo = (c, seq) => c.messages.some((m) => m.type === "saved" && (m.seq ?? 0) >= seq);

async function attackLoop(id, base, frame, attempts) {
  while (running) {
    const projectId = await project(id.i);
    const c = open(projectId, "main.typ", id.cookie, "atk" + id.i);
    const t = performance.now();
    const tw = wall();
    await until(c, () => has(c, "sync") || c.closeInfo !== null, 60000);
    if (!has(c, "sync") && c.closeInfo !== null) {
      attempts.push({ t: tw, identity: id.i, kind: "connect refused", code: c.closeInfo.code, reason: c.closeInfo.reason, ms: performance.now() - t });
      await sleep(250);
      continue;
    }
    c.ws.send(base);
    await until(c, () => savedUpTo(c, 1) || c.closeInfo !== null, 60000);
    if (!savedUpTo(c, 1) && c.closeInfo !== null) {
      attempts.push({ t: tw, identity: id.i, kind: "seed refused", code: c.closeInfo.code, reason: c.closeInfo.reason, ms: performance.now() - t });
      continue;
    }
    const t0 = performance.now();
    const t0wall = wall();
    c.ws.send(frame);
    const answered = await until(c, () => savedUpTo(c, 2) || c.closeInfo !== null, 60000);
    const end = savedUpTo(c, 2) ? { code: 0, reason: "applied" } : answered ? c.closeInfo : { code: 0, reason: "no answer" };
    const ms = performance.now() - t0;
    const kind =
      end.reason === "applied"
        ? "applied"
        : end.reason === "Document reset; reconnect" ||
            end.reason === "Update too costly to apply; reconnect" ||
            end.reason === "Update too costly to apply; document reset" // D-133: the sender of a reset, on Rust
          ? "killed"
          : end.reason === SLOW_DOWN
            ? "frame refused"
            : end.reason === "Server busy; reconnect"
              ? "busy"
              : "other";
    attempts.push({ t: t0wall, identity: id.i, kind, code: end.code, reason: end.reason, ms });
    c.ws.terminate();
  }
}

const FLOOD_FRAME = '{"type":"x","data":[' + "1,".repeat((8 * 1024 * 1024 - 64) / 2 - 1) + "1]}";
const flood = { sentMiB: 0, closes: new Map() };
async function floodLoop(id) {
  while (running) {
    const c = open(id.projectId, id.file, id.cookie, "flood" + id.i);
    await until(c, () => has(c, "sync") || c.closeInfo !== null, 60000);
    const ok = has(c, "sync") && c.closeInfo === null;
    while (ok && running && c.ws.readyState === 1) {
      if (c.ws.bufferedAmount < 32 * 1024 * 1024) {
        c.ws.send(FLOOD_FRAME);
        flood.sentMiB += 8;
      }
      await sleep(5);
    }
    const end = await Promise.race([c.closed, sleep(50).then(() => ({ code: 0, reason: "open at stop" }))]);
    const key = end.code + " " + end.reason;
    flood.closes.set(key, (flood.closes.get(key) ?? 0) + 1);
    c.ws.terminate();
    if (running) await sleep(250);
  }
}

(async () => {
  const attempts = [];
  let loops;
  if (cfg.role === "attack") {
    const base = fs.readFileSync(cfg.baseFile, "utf-8");
    const frame = fs.readFileSync(cfg.frameFile, "utf-8");
    loops = cfg.ids.map((id) => attackLoop(id, base, frame, attempts));
  } else {
    loops = cfg.ids.map((id) => floodLoop(id));
  }
  process.send({ type: "ready" });
  await Promise.all(loops);
  process.send({ type: "done", attempts, sentMiB: flood.sentMiB, closes: [...flood.closes] }, () => process.exit(0));
})();
`;

interface Clients {
  child: ChildProcess;
  done: Promise<ChildDone>;
  exited: Promise<void>;
}

interface ChildDone {
  type: "done";
  attempts: Attempt[];
  sentMiB: number;
  closes: [string, number][];
}

/** Forks the client child (D-119.3) for `role`; `onProject` answers its requests for a fresh project. */
async function forkClients(
  role: "attack" | "flood",
  wsBase: string,
  extra: Record<string, unknown>,
  onProject: (identity: number) => string,
): Promise<Clients> {
  const file = join(scratch, "latency-clients.cjs");
  if (!existsSync(file)) writeFileSync(file, CHILD_SOURCE);
  const child = fork(file, [], {
    execArgv: [],
    env: { ...process.env, LATENCY_PARITY_DIR: join(REPO_ROOT, "tests/parity"), LATENCY_CHILD: JSON.stringify({ role, wsBase, ...extra }) },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  children.push(child);
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  const done = new Promise<ChildDone>((resolve, reject) => {
    child.on("message", (raw) => {
      const m = raw as { type: string; req?: number; identity?: number };
      if (m.type === "ready") ready();
      else if (m.type === "project") child.send({ type: "project", req: m.req, projectId: onProject(m.identity ?? 0) });
      else if (m.type === "done") resolve(m as ChildDone);
    });
    child.on("exit", (code) => reject(new Error(`the ${role} client process exited (${code}) before reporting`)));
  });
  done.catch(() => {});
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  await Promise.race([isReady, done]);
  return { child, done, exited };
}

/**
 * Attackers: `identities` accounts, each in a loop until `stop()`: a fresh project, the shape's base installed, then
 * mergePairs(150k) (see the header: the costliest admitted frame). A refused connect is retried after 250 ms. The
 * clients run in a child process (D-119.3); `attempts` holds what it reported, after `stop()`, with `t` on this
 * process's performance.now() clock.
 */
class Attack {
  attempts: Attempt[] = [];
  private client: Clients | undefined;
  private readonly shape = mergePairs(150_000);
  private readonly base = Y.encodeStateAsUpdate(this.shape.base);

  constructor(
    private readonly w: World,
    private readonly identities: number,
  ) {}

  async start(): Promise<void> {
    const ids = await Promise.all(
      Array.from({ length: this.identities }, async (_, i) => {
        const user = createUser(this.w.db, `Attacker ${i}`);
        return { i, user, cookie: await authCookie(user) };
      }),
    );
    const baseFile = join(scratch, `attack-base-${++sid}.json`);
    const frameFile = join(scratch, `attack-frame-${sid}.json`);
    writeFileSync(baseFile, updateFrame(this.base, { seq: 1 }));
    writeFileSync(frameFile, updateFrame(this.shape.updates[0], { seq: 2 }));
    this.client = await forkClients(
      "attack",
      this.w.server.wsBase,
      { ids: ids.map(({ i, cookie }) => ({ i, cookie })), baseFile, frameFile },
      (identity) => createProject(this.w.server, this.w.db, ids[identity].user, { "main.typ": "" }),
    );
  }

  async stop(): Promise<void> {
    if (!this.client) return;
    this.client.child.send({ type: "stop" });
    const done = await this.client.done;
    await this.client.exited;
    this.attempts = done.attempts.map((a) => ({ ...a, t: a.t - performance.timeOrigin }));
  }
}

/**
 * N4: `identities` accounts, each streaming 8 MiB frames that carry no update (ignored) to a document of its own,
 * keeping up to 32 MiB unsent in its client, until `stop()`; a closed socket reconnects after 250 ms. Honest frames then
 * wait for in-flight permits (FIFO) behind these 8 MiB acquires. The clients run in a child process (D-119.3).
 */
class Flood {
  sentMiB = 0;
  readonly closes = new Map<string, number>();
  private client: Clients | undefined;

  /** `onDoc`: every one of the `identities` sockets floods that existing document instead of one of its own. */
  constructor(
    private readonly w: World,
    private readonly identities: number,
    private readonly onDoc?: { projectId: string; cookie: string; file: string },
  ) {}

  async start(): Promise<void> {
    const ids = [];
    for (let i = 0; i < this.identities; i++) {
      if (this.onDoc) {
        ids.push({ i, ...this.onDoc });
        continue;
      }
      const user = createUser(this.w.db, `Flooder ${i}`);
      const cookie = await authCookie(user);
      ids.push({ i, cookie, file: "f.typ", projectId: createProject(this.w.server, this.w.db, user, { "f.typ": "" }) });
    }
    this.client = await forkClients("flood", this.w.server.wsBase, { ids }, () => {
      throw new Error("the flood clients need no new project");
    });
  }

  async stop(): Promise<void> {
    if (!this.client) return;
    this.client.child.send({ type: "stop" });
    const done = await this.client.done;
    await this.client.exited;
    this.sentMiB = done.sentMiB;
    for (const [k, n] of done.closes) this.closes.set(k, n);
  }

  summary(): string {
    return [...this.closes].map(([k, n]) => `${k} ×${n}`).join(", ");
  }
}

/**
 * Opens `honest` documents so that every one of them lands on apply process 0: before each, the previous one's
 * neighbour on process 1 is a throwaway document, which then unloads (YJS_GC_MS 1 s) and leaves process 1 empty.
 */
async function placeOnProcessZero(w: World, honest: { projectId: string; cookie: string; file: string }[]): Promise<WsConn[]> {
  const owner = createUser(w.db, "Placer");
  const cookie = await authCookie(owner);
  const opened: WsConn[] = [];
  for (const [i, h] of honest.entries()) {
    const c = open(w, h.projectId, h.cookie, `own${i}`, h.file);
    await c.next("sync", { ms: 60_000 });
    opened.push(c);
    const throwaway = createProject(w.server, w.db, owner, { "x.typ": "" });
    const t = open(w, throwaway, cookie, "throwaway", "x.typ");
    await t.next("sync", { ms: 60_000 });
    t.terminate();
  }
  // The throwaway documents unload after YJS_GC_MS (1 s), and their mirrors with them.
  await sleep(4000);
  return opened;
}

// ── Row 1: V2_MAX ──────────────────────────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RUN)("keystroke round trip on a V2_MAX document, with and without an attacker on another document (release build)", () => {
  it("p99 ≤ 400 ms both ways", async () => {
    const w = await boot({}, false);
    const user = createUser(w.db, "Typist");
    const cookie = await authCookie(user);
    const docs = Array.from({ length: 8 }, (_, i) => ({ projectId: createProject(w.server, w.db, user, { "main.typ": i === 0 ? "" : "idle" }), cookie, file: "main.typ" }));
    const owners = await placeOnProcessZero(w, docs);
    const t0 = performance.now();
    const frames = fragmentedHistory(200_000, 7, 10);
    const built = performance.now() - t0;
    await install(owners[0], frames, "V2_MAX");
    const typist = new Typist(
      "V2_MAX",
      open(w, docs[0].projectId, cookie, "typist", "main.typ"),
      open(w, docs[0].projectId, cookie, "reader", "main.typ"),
      50,
    );
    await typist.ready();
    const start = performance.now();
    const load0 = loadavg()[0];
    typist.start();
    await until(() => typist.rtts.length >= 80, "80 keystrokes without an attacker", 300_000);
    const mid = performance.now();
    const attack = new Attack(w, 1);
    await attack.start();
    await until(() => typist.rtts.length >= 160 || typist.closed !== null, "80 keystrokes with an attacker", 600_000);
    const end = performance.now();
    await typist.stop();
    await attack.stop();
    const load1 = loadavg()[0];
    const without = typist.between(start, mid);
    const withAttack = typist.between(mid, end);
    const hits = attack.attempts.filter((a) => a.kind === "applied" || a.kind === "killed");
    const kinds = new Map<string, number>();
    for (const a of attack.attempts) kinds.set(a.kind, (kinds.get(a.kind) ?? 0) + 1);
    const v2max = applied(frames);
    report(
      `V2_MAX row (release, 1×): ${structCount(v2max)} structs, ` +
        `frame ${(updateFrame(Y.encodeStateAsUpdate(v2max)).length / 1e6).toFixed(2)} MB of JSON, history built in ${(built / 1000).toFixed(1)} s; ` +
        `load ${load0.toFixed(2)} → ${load1.toFixed(2)}; without an attacker ${fmt(without)}; with an attacker (${[...kinds].map(([k, n]) => `${k} ${n}`).join(", ")}; ` +
        `attack frame to saved ${hits.map((k) => Math.round(k.ms)).join("/")} ms) ${fmt(withAttack)}`,
    );
    // D-223: the same document, now typed on over protocol v3 (binary frames of the keystroke's update), no attacker.
    const typist3 = new TypistV3(
      "V2_MAX v3",
      openV3(w, docs[0].projectId, cookie, "typist3", "main.typ"),
      openV3(w, docs[0].projectId, cookie, "reader3", "main.typ"),
      50,
    );
    await typist3.ready();
    typist3.start();
    await until(() => typist3.rtts.length >= 80 || typist3.closed !== null, "80 v3 keystrokes without an attacker", 300_000);
    await typist3.stop();
    report(`V2_MAX row, protocol v3 typist on the same document, no attacker (release, 1×): ${typist3.rtts.length > 0 ? fmt(typist3.rtts) : "no keystrokes"}`);
    expect(typist.closed).toBeNull();
    expect(typist3.closed).toBeNull();
    expect(hits.length).toBeGreaterThan(0);
    expect(typist3.rtts.length).toBeGreaterThanOrEqual(80);
    if (!SMOKE) {
      expect(quantile(without, 0.99)).toBeLessThanOrEqual(P99_BOUND_MS);
      expect(quantile(withAttack, 0.99)).toBeLessThanOrEqual(P99_BOUND_MS);
      expect(quantile(typist3.rtts, 0.99)).toBeLessThanOrEqual(P99_BOUND_MS);
    }
  }, 1_200_000);
});

function applied(frames: Uint8Array[]): Y.Doc {
  const d = new Y.Doc();
  for (const f of frames) Y.applyUpdate(d, f);
  return d;
}

// ── Row 2: sustained attack at a VPS-like slowdown ─────────────────────────────────────────────────────────────────

describe.skipIf(!RUN || !DARWIN)("a sustained multi-identity attack at a VPS-like 4× slowdown (D-069.2, D-070; release build, macOS)", () => {
  const IDENTITIES = 6;
  /** N4: identities streaming 8 MiB frames without an update, with the in-flight caps at their defaults. */
  const FLOODERS = 3;
  const SECONDS = SMOKE ? 10 : 60;
  let factor1 = 0;
  let factor4 = 0;
  let box = 0;

  beforeAll(async () => {
    const plain = await burn(1, false);
    factor1 = (await burn(1, true)) / plain;
    factor4 = (await burn(4, true)) / plain;
    box = await capacity();
    report(
      `slowdown: taskpolicy -c background; one thread ${factor1.toFixed(2)}× slower, four concurrent threads ${factor4.toFixed(2)}× each; ` +
        `box capacity ${box.toFixed(2)} ps-CPU-s/s (8 clamped spinners); load ${loadavg()[0].toFixed(2)}`,
    );
  }, 120_000);

  type Wire = "v2" | "v3";
  /**
   * One sustained-attack row: honest typists on `wire`, the attackers and flooders on v2 as before. `testLimits` is the
   * YJS_TEST_LIMITS the server starts with and `env` more server environment. Only the rows on v3 with the default
   * limits and no extra environment are bounds; the others are diagnostics that assert only that no honest tab closed.
   */
  async function sustained(cores: number, wire: Wire, testLimits: string, env: Record<string, string>): Promise<void> {
    const bound = wire === "v3" && testLimits === "" && Object.keys(env).length === 0;
    {
      const w = await boot({ YJS_APPLY_WORKERS: "2", YJS_PROCESS_BUDGET_CORES: String(cores), ...env }, true, testLimits);
      const user = createUser(w.db, "Honest");
      const cookie = await authCookie(user);
      // Process 0: three typists' documents and five idle ones (so the attackers' documents, at most 7 open at once
      // with the shared typist's, all fit on process 1 by the fewest-mirrors rule).
      const docs = Array.from({ length: 8 }, () => ({ projectId: createProject(w.server, w.db, user, { "main.typ": "" }), cookie, file: "main.typ" }));
      const owners = await placeOnProcessZero(w, docs);
      // Process 1: the shared typist's document.
      const sharedDoc = { projectId: createProject(w.server, w.db, user, { "main.typ": "" }), cookie, file: "main.typ" };
      const sharedOwner = open(w, sharedDoc.projectId, cookie, "shared", "main.typ");
      await sharedOwner.next("sync", { ms: 60_000 });
      // Ordinary documents of about 10k structs (about 400 KB of JSON per whole-state frame).
      for (const [i, o] of [...owners.slice(0, 3), sharedOwner].entries()) await install(o, fragmentedHistory(10_000, 20 + i, 10), `doc ${i}`);

      const typing = (name: string, projectId: string, tag: string, rtag: string): Typist | TypistV3 =>
        wire === "v3"
          ? new TypistV3(name, openV3(w, projectId, cookie, tag, "main.typ"), openV3(w, projectId, cookie, rtag, "main.typ"), 100)
          : new Typist(name, open(w, projectId, cookie, tag, "main.typ"), open(w, projectId, cookie, rtag, "main.typ"), 100);
      const typists = [0, 1, 2].map((i) => typing(`other ${i}`, docs[i].projectId, `t${i}`, `r${i}`));
      const shared = typing("shared", sharedDoc.projectId, "ts", "rs");
      for (const t of [...typists, shared]) await t.ready();

      const pids = serverPids(w.server.port);
      const load0 = loadavg()[0];
      const start = performance.now();
      for (const t of [...typists, shared]) t.start();
      await sleep(5000);
      const attack = new Attack(w, IDENTITIES);
      const attackStart = performance.now();
      await attack.start();
      const flood = new Flood(w, FLOODERS);
      await flood.start();
      const cpu: { t: number; use: number }[] = [];
      let last = cpuSeconds(serverPids(w.server.port));
      let lastT = performance.now();
      while (performance.now() - attackStart < SECONDS * 1000) {
        await sleep(1000);
        const now = performance.now();
        const c = cpuSeconds(serverPids(w.server.port));
        cpu.push({ t: (now - attackStart) / 1000, use: (c - last) / ((now - lastT) / 1000) });
        last = c;
        lastT = now;
      }
      await attack.stop();
      await flood.stop();
      const attackEnd = performance.now();
      await sleep(3000);
      for (const t of [...typists, shared]) await t.stop();
      const load1 = loadavg()[0];

      const before = typists.flatMap((t) => t.between(start, attackStart));
      const during = typists.flatMap((t) => t.between(attackStart, attackEnd));
      const sharedDuring = shared.between(attackStart, attackEnd);
      const rel = (a: Attempt) => ((a.t - attackStart) / 1000).toFixed(1);
      const refused = attack.attempts.filter((a) => a.kind === "connect refused" || a.kind === "frame refused");
      const firstRefusal = refused.length > 0 ? Math.min(...refused.map((a) => a.t)) : NaN;
      const kinds = new Map<string, number>();
      for (const a of attack.attempts) kinds.set(a.kind, (kinds.get(a.kind) ?? 0) + 1);
      const util = (x: number) => `${Math.round((100 * x) / box)}%`;
      const peak = Math.max(...cpu.map((c) => c.use));
      const firstSaturated = cpu.find((c) => c.use >= 0.95 * box);
      report(
        [
          `sustained attack, wire ${wire}, limits "${testLimits}", env ${JSON.stringify(env)}, ${bound ? "bound" : "diagnostic"}, YJS_PROCESS_BUDGET_CORES=${cores} (process bucket ${cores * PROCESS_CAPACITY_PER_CORE} ms, refill ${cores * PROCESS_REFILL_PER_CORE} ms/s), YJS_APPLY_WORKERS=2, ${IDENTITIES} identities, ${SECONDS} s, load ${load0.toFixed(2)} → ${load1.toFixed(2)}, server pids ${pids.length}`,
          `  honest typists on process 0: before the attack ${fmt(before)}; during ${fmt(during)}; closed: ${typists.map((t) => (t.closed ? `${t.closed.code} ${t.closed.reason}` : "no")).join(", ")}`,
          `  the typist sharing process 1 with the attackers: during ${sharedDuring.length > 0 ? fmt(sharedDuring) : "none"}; closed: ${shared.closed ? `${shared.closed.code} ${shared.closed.reason}` : "no"}`,
          `  attempts: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(", ")}; attack frame to saved, p50 ${quantile(attack.attempts.filter((a) => a.kind === "applied").map((a) => a.ms), 0.5).toFixed(0)} ms`,
          `  N4 flood: ${FLOODERS} identities streamed ${flood.sentMiB} MiB of 8 MiB frames without an update; closes: ${flood.summary()}`,
          `  first budget refusal of an attack at ${Number.isNaN(firstRefusal) ? "never" : `${((firstRefusal - attackStart) / 1000).toFixed(1)} s`}; refusals (s:identity): ${refused.map((a) => `${rel(a)}:${a.identity}`).join(" ")}`,
          `  server CPU, % of the box (1 s steps): ${cpu.map((c) => util(c.use)).join(" ")}; peak ${util(peak)}; first ≥ 95 %: ${firstSaturated ? `${firstSaturated.t.toFixed(0)} s` : "never"}`,
        ].join("\n"),
      );
      expect(typists.every((t) => t.closed === null)).toBe(true);
      // D-093.4: the account's fourth tab, on the attackers' apply process, is not shed either.
      expect(shared.closed).toBeNull();
      if (!bound) return;
      expect(during.length).toBeGreaterThan(50);
      expect(attack.attempts.some((a) => a.kind === "applied" || a.kind === "killed")).toBe(true);
      if (SMOKE) return;
      expect(quantile(during, 0.99)).toBeLessThanOrEqual(P99_BOUND_MS);
      // D-069.2: if the box saturates, the budgets were already refusing attack frames before it did.
      if (firstSaturated) {
        expect(refused.length).toBeGreaterThan(0);
        expect(firstRefusal - attackStart).toBeLessThan(firstSaturated.t * 1000);
      }
    }
  }

  const NO_FAIR = "fair_mailbox=0,fair_slots=0,small_frame_bytes=0";
  const ROWS: { cores: number; wire: Wire; limits: string; env: Record<string, string> }[] = [
    { cores: 2, wire: "v3", limits: "", env: {} },
    { cores: 4, wire: "v3", limits: "", env: {} },
    { cores: 2, wire: "v3", limits: NO_FAIR, env: {} },
    { cores: 2, wire: "v2", limits: "", env: {} },
    { cores: 4, wire: "v3", limits: "", env: { YJS_SHED_LAG_MS: "25" } },
  ];
  for (const { cores, wire, limits, env } of ROWS) {
    const bound = wire === "v3" && limits === "" && Object.keys(env).length === 0;
    const name = `${wire} typists, YJS_PROCESS_BUDGET_CORES=${cores}${limits ? `, limits ${limits}` : ""}${Object.keys(env).length > 0 ? `, env ${JSON.stringify(env)}` : ""}`;
    it(
      bound
        ? `${name}: honest typists on the other apply process keep p99 ≤ 400 ms; the budgets refuse attack frames before the box saturates`
        : `${name} (diagnostic): no honest tab is closed`,
      () => sustained(cores, wire, limits, env),
      1_200_000,
    );
  }

  // PERF-1 (the planner's added case for D-093.3's smaller process bucket): on an otherwise idle server at the same
  // slowdown, one honest account sends the biggest must-accept rows back to back, each on its own document (the
  // builders of shapes.ts): undo select-all on the 50k-edit document, the 10k replace-all, and the largest paste row
  // whose frame fits the 8 MiB v2 cap. A second tab on each of those documents and a typist (with its reader) on
  // another document stay open and keep receiving updates. Nobody gets a 1013 or 1008, and the process bucket never
  // goes below zero (the server logs its level after every charge with RUST_LOG=yjs_budget=debug).
  for (const cores of [2, 4]) {
    it(`YJS_PROCESS_BUDGET_CORES=${cores}: one honest account's heaviest must-accept frames back to back shed nobody, and the process bucket never refuses`, async () => {
      const w = await boot({ YJS_APPLY_WORKERS: "2", YJS_PROCESS_BUDGET_CORES: String(cores), RUST_LOG: "info,yjs_budget=debug" }, true);
      const user = createUser(w.db, "Heavy");
      const cookie = await authCookie(user);
      const MAX_FRAME = 8 * 1024 * 1024;
      const one = (b: Built) => (b.updates.length === 1 ? b.updates[0] : Y.mergeUpdates(b.updates));
      // "a. paste 6 MB" if its frame fits the cap, else "a. paste 2 MB" (fixtures.ts).
      let pasteRow = { name: "a. paste 6 MB", built: paste(6_000_000) };
      if (updateFrame(one(pasteRow.built), { seq: 2 }).length > MAX_FRAME) pasteRow = { name: "a. paste 2 MB", built: paste(2_000_000) };
      // The bases, as shapes.ts builds them (fragmentedBase(200_000, 50_000, 4); replaceAll's 1 MB of "foo" every 100
      // chars, then 10,000 edits), installed 1,000 edits a frame.
      const undoBuilt = largeUndo(50_000);
      const r4 = rng(4);
      const undoText = prose(r4, 200_000);
      const replaceBuilt = replaceAll(10_000);
      const r8 = rng(8);
      const replaceText = Array.from({ length: 10_000 }, () => `${prose(r8, 96)} foo`).join("");
      const rows = [
        { name: "c. undo select-all, 50k-edit doc", built: undoBuilt, base: baseFrames(undoBuilt, undoText, (d) => fragment(d, 50_000, [21, 22, 23], r4), 1_000) },
        { name: "e. replace-all 10,000", built: replaceBuilt, base: baseFrames(replaceBuilt, replaceText, (d) => fragment(d, 10_000, [21, 22, 23], r8), 1_000) },
        { ...pasteRow, base: [Y.encodeStateAsUpdate(pasteRow.built.base)] },
      ];
      const docs = [];
      for (const [i, row] of rows.entries()) {
        const projectId = createProject(w.server, w.db, user, { "main.typ": "" });
        const owner = open(w, projectId, cookie, `heavy${i}`, "main.typ");
        await owner.next("sync", { ms: 60_000 });
        await install(owner, row.base, row.name);
        const reader = open(w, projectId, cookie, `heavyr${i}`, "main.typ");
        await reader.next("sync", { ms: 120_000 });
        const frame = updateFrame(one(row.built), { seq: row.base.length + 1 });
        expect(frame.length).toBeLessThanOrEqual(MAX_FRAME);
        docs.push({ row, owner, reader, frame });
      }
      const otherDoc = { projectId: createProject(w.server, w.db, user, { "main.typ": "" }), cookie, file: "main.typ" };
      const otherOwner = open(w, otherDoc.projectId, cookie, "other", "main.typ");
      await otherOwner.next("sync", { ms: 60_000 });
      await install(otherOwner, fragmentedHistory(10_000, 40, 10), "other doc");
      const typist = new Typist("other", open(w, otherDoc.projectId, cookie, "to", "main.typ"), open(w, otherDoc.projectId, cookie, "ro", "main.typ"), 100);
      await typist.ready();
      const all = [...docs.flatMap((d) => [d.owner, d.reader]), otherOwner];
      const closes: string[] = [];
      for (const c of all) void c.closed.then((x) => closes.push(`${x.code} ${x.reason}`));

      const logFrom = w.server.output().length;
      const load0 = loadavg()[0];
      typist.start();
      await sleep(3000);
      const marks = docs.map((d) => d.reader.messages.length);
      const t0 = performance.now();
      for (const d of docs) d.owner.sendRaw(d.frame);
      const done: number[] = [];
      await Promise.all(
        docs.map(async (d, i) => {
          await Promise.race([
            until(() => savedUpTo(d.owner, d.row.base.length + 1) && d.reader.messages.slice(marks[i]).some((m) => m.type === "update"), `${d.row.name} saved and relayed`, 600_000),
            d.owner.closed.then((x) => {
              throw new Error(`${d.row.name}: closed ${x.code} "${x.reason}"`);
            }),
          ]);
          done[i] = performance.now() - t0;
        }),
      );
      const burstEnd = performance.now();
      await sleep(3000);
      await typist.stop();
      const load1 = loadavg()[0];

      const levels = [...w.server.output().slice(logFrom).matchAll(/process budget (-?\d+) ms of (\d+) after/g)].map((m) => Number(m[1]));
      const capacity = cores * PROCESS_CAPACITY_PER_CORE;
      const lowest = Math.min(...levels);
      const duringBurst = typist.between(t0, burstEnd);
      report(
        [
          `honest heavy burst, YJS_PROCESS_BUDGET_CORES=${cores} (process bucket ${capacity} ms, refill ${cores * PROCESS_REFILL_PER_CORE} ms/s), 4× emulation, load ${load0.toFixed(2)} → ${load1.toFixed(2)}`,
          `  rows (frame MB of JSON, send to saved and relayed ms): ${docs.map((d, i) => `${d.row.name} ${(d.frame.length / 1e6).toFixed(2)} MB ${Math.round(done[i])} ms`).join("; ")}`,
          `  process bucket: lowest ${lowest.toFixed(0)} ms of ${capacity} over ${levels.length} charges${lowest < 0 ? `; it would need a capacity of ${Math.ceil(capacity - lowest)} ms` : ""}`,
          `  typist on another document during the burst: ${duringBurst.length > 0 ? fmt(duringBurst) : "none"}; closed: ${typist.closed ? `${typist.closed.code} ${typist.closed.reason}` : "no"}; other closes: ${closes.join(", ") || "none"}`,
        ].join("\n"),
      );
      expect(closes).toEqual([]);
      expect(typist.closed).toBeNull();
      expect(duringBurst.length).toBeGreaterThan(0);
      expect(levels.length).toBeGreaterThan(0);
      expect(lowest).toBeGreaterThanOrEqual(0);
    }, 1_200_000);
  }
});

// ── Row 3: a flooder on the typist's own document ──────────────────────────────────────────────────────────────────

describe.skipIf(!RUN || !DARWIN)("same document: a flooder on the typist's document (D-217, D-219; release build, macOS)", () => {
  const SECONDS = SMOKE ? 10 : 30;
  const FLOOD_SOCKETS = 4;

  // Honest account H types over v3 on a document of about 10k structs, with a reader tab; another account F, a
  // collaborator with write access, streams 8 MiB frames without an update on four sockets to the same document.
  // With the fair mailbox and the small-frame lane (the default limits) the typist's keystrokes must not wait
  // behind the flood: p99 ≤ 400 ms and H is never closed. With both off the row is a diagnostic: it is reported.
  for (const limits of ["", "fair_mailbox=0,small_frame_bytes=0"]) {
    const bound = limits === "";
    it(`4× emulation, YJS_PROCESS_BUDGET_CORES=2, limits "${limits}": ${bound ? "the typist keeps p99 ≤ 400 ms and is never closed" : "diagnostic, reported"}`, async () => {
      const w = await boot({ YJS_APPLY_WORKERS: "2", YJS_PROCESS_BUDGET_CORES: "2" }, true, limits);
      const h = createUser(w.db, "Honest H");
      const hCookie = await authCookie(h);
      const f = createUser(w.db, "Flooder F");
      const fCookie = await authCookie(f);
      const projectId = createProject(w.server, w.db, h, { "main.typ": "" });
      addCollaborator(w.db, projectId, f, "write");
      const owner = open(w, projectId, hCookie, "owner", "main.typ");
      await owner.next("sync", { ms: 60_000 });
      await install(owner, fragmentedHistory(10_000, 30, 10), "10k doc");
      const typist = new TypistV3(
        "same doc",
        openV3(w, projectId, hCookie, "th", "main.typ"),
        openV3(w, projectId, hCookie, "rh", "main.typ"),
        100,
      );
      await typist.ready();

      const load0 = loadavg()[0];
      const start = performance.now();
      typist.start();
      await sleep(5000);
      const flood = new Flood(w, FLOOD_SOCKETS, { projectId, cookie: fCookie, file: "main.typ" });
      const floodStart = performance.now();
      await flood.start();
      await sleep(SECONDS * 1000);
      await flood.stop();
      const floodEnd = performance.now();
      await sleep(3000);
      await typist.stop();
      const load1 = loadavg()[0];

      const before = typist.between(start, floodStart);
      const during = typist.between(floodStart, floodEnd);
      report(
        [
          `same-document flood, limits "${limits}", ${bound ? "bound" : "diagnostic"}, YJS_PROCESS_BUDGET_CORES=2, ${FLOOD_SOCKETS} flood sockets, ${SECONDS} s, load ${load0.toFixed(2)} → ${load1.toFixed(2)}`,
          `  typist H over v3: before the flood ${before.length > 0 ? fmt(before) : "none"}; during ${during.length > 0 ? fmt(during) : "none"}; closed: ${typist.closed ? `${typist.closed.code} ${typist.closed.reason}` : "no"}`,
          `  flooder F streamed ${flood.sentMiB} MiB of 8 MiB frames without an update; closes: ${flood.summary()}`,
        ].join("\n"),
      );
      if (!bound) return;
      expect(typist.closed).toBeNull();
      expect(during.length).toBeGreaterThan(0);
      if (SMOKE) return;
      expect(quantile(during, 0.99)).toBeLessThanOrEqual(P99_BOUND_MS);
    }, 1_200_000);
  }
});
