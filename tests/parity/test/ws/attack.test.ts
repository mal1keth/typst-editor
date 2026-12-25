// Final acceptance of the WebSocket protections against Phase C's attack shapes, over v2 sockets (plan §5.2 WS-14,
// §8.1 WS-14; perf/phase-c:docs/phase-c-for-rust.md items 1, 3 and 6 of "Acceptance tests for the Rust server").
// Rust only: Node v2 has no protections at all (plan §3), so the whole file is skipped for PARITY_TARGET=node.
//
// Every attack shape of apps/server/scripts/crdt-bench/shapes.ts is sent by an attacker tab against the server's
// DEFAULT limits (EST-1's calibration on the chunked block list and the split-offset patch, D-082's apply deadline of
// 600 ms): no YJS_TEST_LIMITS, except the rows that say why. Each row states its outcome:
//   - "malformed": 1008 "Update could not be read" to the sender only (validation, §3.1);
//   - "too big": 1009 from the 8 MiB message cap, before any parse (H5);
//   - "refused": the estimate or a count refuses it before any apply, so the document is reset (D-051): 1013
//     "Document reset; reconnect" to every other socket, and on Rust "Update too costly to apply; document reset"
//     to the sender (D-133);
//   - "killed": admitted, then killed by the apply deadline in the apply process (D-048), and reset the same way. Since
//     the split-offset patch (D-091) no shape the default limits admit runs near 600 ms (the slowest, wideDelete(1.5M),
//     applies in 109 ms on the M1, ws-limits.md), so no row expects it; the kill machinery is pinned in
//     apply-process.test.ts with the debug-only delay hook;
//   - "applied": under every limit and applied within the deadline (D-046.4 allows that). On the chunked block list
//     (D-082) several of Phase C's attacks are linear now: they are applied, and the row says by which term.
// Never applied over budget (D-046.4): a refused or killed frame is relayed to nobody and its text is in no later sync.
// Meanwhile an honest tab on ANOTHER document types throughout the file and its round trips stay bounded, and an
// honest tab on the SAME document gets the reset, and its next sync has every edit it had sent; it then restores
// the edit it had not sent yet.
//
// Round 2 rows (ws-review-fixes-plan-2.md §3): an empty-frame flood (D-083), one link's strikes leaving the minter's
// other link editing (D-086, D-074), and a join that never closes a member still downloading its sync (D-087). The last
// describe is the memory budget: relief in §3.4's order, and in-flight bytes counted but never refusing growth (D-089).
//
// Seeding (plan §8): the file starts empty, and a seeder tab (its own account, so the attacker's budget is untouched)
// installs the shape's base and prelude over the socket, waiting for each to be saved.
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createShareLink, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connectV3, savedUpTo3, updateV3, type V3Conn } from "../../src/ws3.js";
import type { TypistMessage } from "../../src/typist.js";
import { connect, docText, syncDoc, until, updateFrame, type CloseInfo, type ServerMsg, type WsConn } from "../../src/ws.js";
import {
  accumulated,
  bisectingOriginSplits,
  chainInGap,
  deleteSplits,
  deletedChain,
  descendingOriginSplits,
  exactRangeMerges,
  fragment,
  freshReplaceAll,
  frontSplits,
  inFrameDeleteSplits,
  mergeBack,
  mergePairs,
  oneRangeMerges,
  prose,
  rightNullEarlyOrigin,
  rng,
  SERVER_CLIENT,
  serverDoc,
  structCount,
  twoFrame,
  twoFrameDeleteSplits,
  siblings,
  v1,
  wideDelete,
  type Built,
} from "../../crdt-bench/shapes.js";

const NODE = TARGET === "node";
/** The release build (I12a): PARITY_RUST_PROFILE=release, or a RUST_SERVER_BIN under target/release. */
const RELEASE = process.env.PARITY_RUST_PROFILE === "release" || /\/release\//.test(process.env.RUST_SERVER_BIN ?? "");
if (!NODE && !RELEASE) console.log("attack.test.ts: the honest heavy rows (I12a) run on the release build only (PARITY_RUST_PROFILE=release)");
const FILE = "main.typ";
const RESET = { code: 1013, reason: "Document reset; reconnect" };
const MALFORMED = { code: 1008, reason: "Update could not be read" };
const SLOW_DOWN = { code: 1013, reason: "Too many costly changes; slow down" };
const TOO_COSTLY = { code: 1013, reason: "Update too costly to apply; reconnect" };
/** D-133: the sender of the frame that reset the document gets its own reason on Rust; Node sends it RESET. */
const SENDER_RESET = NODE ? RESET : { code: 1013, reason: "Update too costly to apply; document reset" };
/** D-207: the sender of a frame refused by the HARD ceiling or the memory budget on Rust (Node has no such refusal). */
const SIZE_LIMIT_CLOSE = NODE ? RESET : { code: 1013, reason: "Document too large; reconnect" };
/** D-082.1: the default apply deadline. */
const DEADLINE_MS = 600;
/**
 * Every row's bound, from the frame's send to the sender's close (or, for "applied", to its relay): the apply
 * deadline plus 3 s for the parse, the scan, the kill and the reset on the slowest build this runs on (the debug
 * build on a CI runner). The release-build times are in rust-server/docs/ws-port.md.
 */
const ROW_BOUND_MS = DEADLINE_MS + 3000;
/**
 * The honest typist on another document: its worst round trip is a frame queued in an apply process behind a frame
 * that is then killed (deadline 600 ms), followed by the respawn and the reload of its mirror (plan §2.5).
 */
const OTHER_DOC_MAX_BASE_MS = 2 * DEADLINE_MS + 1000;
/**
 * D-230: the absolute bound holds on the reference machine; a slower runner scales it by a slowdown factor measured
 * before any attack from a fixed CPU-bound workload (never derived from the attack), clamped to [1, 4].
 */
const REFERENCE_WORKLOAD_MS = 22; // median of 5 runs on the reference machine (M1, release build; ~19-26 ms observed)
function runnerSlowdown(): number {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const text = doc.getText("t");
  doc.transact(() => {
    let x = 12345;
    for (let i = 0; i < 100_000; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      text.insert(x % (text.length + 1), "x");
    }
  });
  const times: number[] = [];
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    Y.encodeStateAsUpdate(doc);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return Math.min(4, Math.max(1, times[2]! / REFERENCE_WORKLOAD_MS));
}
let slowdown = 1;
let OTHER_DOC_MAX_MS = OTHER_DOC_MAX_BASE_MS;
/** Its median: ordinary small frames, on any build. */
const OTHER_DOC_P50_MS = 250;

type Outcome = "malformed" | "too big" | "refused" | "killed" | "applied";

const conns: WsConn[] = [];
const v3conns: V3Conn[] = [];
const dbs: Db[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isOpen = (c: WsConn) => c.ws.readyState === 1;
const savedUpTo = (c: WsConn, seq: number) => c.messages.some((m) => m.type === "saved" && (m.seq ?? 0) >= seq);
let sid = 0;
const session = (tag: string) => `tab-${tag}-${(++sid).toString().padStart(6, "0")}`;

interface World {
  server: TestServer;
  db: Db;
}

async function boot(env: Record<string, string> = {}): Promise<World> {
  const server = await startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "600000", ...env } });
  const db = openDb(server);
  dbs.push(db);
  return { server, db };
}

function open(w: World, projectId: string, cookie: string, tag: string, file = FILE): WsConn {
  const c = connect(w.server, projectId, file, { cookie, session: session(tag) });
  conns.push(c);
  return c;
}

/** A fresh socket's text and lineage. */
async function peek(w: World, projectId: string, cookie: string, file = FILE) {
  const c = open(w, projectId, cookie, "peek", file);
  try {
    const sync = await c.next("sync", { ms: 30_000 });
    return { text: docText(syncDoc(sync)), lineage: sync.lineage };
  } finally {
    c.terminate();
  }
}

/** Sends `text` typed at `at` on `doc` as one incremental frame. */
function typeInto(c: WsConn, doc: Y.Doc, at: number, text: string, seq: number): void {
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(at, text);
  c.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq }));
}

/** Prints a measurement, and appends it to $PARITY_WS_REPORT when that is set (vitest hides a passing test's logs). */
function report(line: string): void {
  console.log(line);
  const file = process.env.PARITY_WS_REPORT;
  if (file) appendFileSync(file, `${line}\n`);
}

/** `updates` merged `per` at a time: each merged frame is causally complete given the ones before it. */
function grouped(updates: Uint8Array[], per: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < updates.length; i += per) out.push(Y.mergeUpdates(updates.slice(i, i + per)));
  return out;
}

/**
 * The frames that build a document the way its editors did, in order: what `build` does to a fresh `serverDoc`, one
 * frame per `per` of its transactions. A document whose history is thousands of edits is installed as that history:
 * as one whole-state frame onto an empty document, its integration is quadratic and the estimate refuses it, which is
 * right for an attack and is not how an honest document grows.
 */
function history(text: string, build: (doc: Y.Doc) => void, per: number): { frames: Uint8Array[]; doc: Y.Doc } {
  const doc = serverDoc(text);
  const updates: Uint8Array[] = [];
  const on = (u: Uint8Array) => updates.push(u);
  doc.on("update", on);
  build(doc);
  doc.off("update", on);
  return { frames: [Y.encodeStateAsUpdate(serverDoc(text)), ...grouped(updates, per)], doc };
}

/** `p`, or an error naming `label` after `ms`. */
async function within<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

// D-131: seeding is setup, not what a row measures. A seed frame closed 1013 "slow down" (the seeder's CPU budget, which
// a slow runner's debug build can exhaust) is resent on a fresh socket after a backoff, as a real client does. The
// backoff doubles from 1 s up to the time an empty identity bucket needs to refill completely at the default limits
// (identity capacity 6,000 ms / refill 600 ms per s = 10 s); a fresh socket also starts a fresh session bucket. After
// SEED_TRIES tries the seed gives up with an error, so a server that refuses honest seeds forever still fails the row.
const SEED_TRIES = 8;
const SEED_BACKOFF_FIRST_MS = 1_000;
const SEED_BACKOFF_CAP_MS = (6_000 / 600) * 1000;

/**
 * Installs `frames` in order over the seeder's sockets and waits for each to be saved. Returns the last seed socket
 * (still open) and the FIRST seed socket's sync (whose lineage the rows compare with). Any close other than a slow-down
 * is an error at once, as before D-131.
 */
async function seedFrames(
  w: World,
  projectId: string,
  cookie: string,
  frames: Uint8Array[],
  label: string,
): Promise<{ seed: WsConn; seedSync: ServerMsg }> {
  let firstSync: ServerMsg | undefined;
  let from = 0; // frames[0..from) are saved
  const slowDowns: number[] = [];
  for (let attempt = 0; attempt < SEED_TRIES; attempt++) {
    if (attempt > 0) await sleep(Math.min(SEED_BACKOFF_CAP_MS, SEED_BACKOFF_FIRST_MS * 2 ** (attempt - 1)));
    const seed = open(w, projectId, cookie, "seed");
    const got = await Promise.race([seed.closed.then((c) => ({ closed: c })), seed.next("sync", { ms: 30_000 }).then((m) => ({ sync: m }))]);
    if ("closed" in got) {
      if (got.closed.code === SLOW_DOWN.code && got.closed.reason === SLOW_DOWN.reason) {
        slowDowns.push(from); // refused at connect: the seeder is still in debt
        continue;
      }
      throw new Error(`${label}: the seed socket was closed before its sync: ${got.closed.code} "${got.closed.reason}"`);
    }
    if (firstSync === undefined) firstSync = got.sync;
    else if (got.sync.lineage !== firstSync.lineage) throw new Error(`${label}: the document was reset while seeding`);
    const rest = frames.slice(from);
    rest.forEach((u, i) => seed.sendRaw(updateFrame(u, { seq: i + 1 })));
    if (rest.length === 0) return { seed, seedSync: firstSync };
    const closed = await Promise.race([
      until(() => savedUpTo(seed, rest.length), `${label}: the seed is saved`, 120_000).then(() => null),
      seed.closed,
    ]);
    if (closed === null) return { seed, seedSync: firstSync };
    if (closed.code !== SLOW_DOWN.code || closed.reason !== SLOW_DOWN.reason) {
      const log = w.server.output().split("\n").filter((l) => l.includes("refused")).slice(-3).join("\n");
      throw new Error(`${label}: the seed was refused: ${closed.code} "${closed.reason}"\n${log}`);
    }
    // Frames this socket saw saved are installed; the rest are resent on the next socket.
    const saved = Math.max(0, ...seed.messages.filter((m) => m.type === "saved").map((m) => m.seq ?? 0));
    from += Math.min(saved, rest.length);
    slowDowns.push(from);
    seed.terminate();
  }
  throw new Error(
    `${label}: gave up seeding after ${SEED_TRIES} tries, each closed 1013 "${SLOW_DOWN.reason}" ` +
      `(frames installed before each: ${slowDowns.join(", ")} of ${frames.length}): the server refuses an honest seed`,
  );
}

/** One row's setup: a project with an owner, a seeder and an attacker, the seeder's frames installed. */
async function setupDocument(w: World, frames: Uint8Array[], label: string) {
  const owner = createUser(w.db, "Owner");
  const seeder = createUser(w.db, "Seeder");
  const attacker = createUser(w.db, "Attacker");
  const projectId = createProject(w.server, w.db, owner, { [FILE]: "" });
  addCollaborator(w.db, projectId, seeder, "write");
  addCollaborator(w.db, projectId, attacker, "write");
  const [ownerCookie, seederCookie, attackerCookie] = await Promise.all([authCookie(owner), authCookie(seeder), authCookie(attacker)]);
  const { seed, seedSync } = await seedFrames(w, projectId, seederCookie, frames, label);
  return { projectId, ownerCookie, attackerCookie, seed, seedSync };
}

function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

afterAll(async () => {
  for (const c of conns) c.terminate();
  for (const c of v3conns) c.terminate();
  for (const d of dbs) d.close();
  await stopAll();
});

/**
 * An honest typist and a reader on a document of their own, in their own process (src/typist.ts): one keystroke at a
 * time, every 50 ms, each timed from its send to the reader's relay of it.
 */
class Typist {
  readonly rtts: number[] = [];
  readonly at: number[] = [];
  closed: CloseInfo | null = null;
  private child!: ChildProcess;
  private typed!: Promise<string>;
  private projectId!: string;
  private cookie!: string;

  constructor(private readonly w: World) {}

  async start(): Promise<void> {
    const owner = createUser(this.w.db, "Typist");
    this.cookie = await authCookie(owner);
    this.projectId = createProject(this.w.server, this.w.db, owner, { "notes.typ": "" });
    const config = JSON.stringify({ wsBase: this.w.server.wsBase, projectId: this.projectId, cookie: this.cookie });
    this.child = fork(fileURLToPath(new URL("../../src/typist.ts", import.meta.url)), [config], { execArgv: ["--import", "tsx"] });
    await new Promise<void>((ready, failed) => {
      this.typed = new Promise((stopped, crashed) => {
        this.child.on("message", (m: TypistMessage) => {
          if (m.type === "ready") ready();
          else if (m.type === "closed") this.closed = m.closed;
          else if (m.type === "stopped") stopped(m.typed);
          else {
            this.rtts.push(m.ms);
            this.at.push(m.at - performance.timeOrigin);
          }
        });
        this.child.once("exit", (code) => {
          const e = new Error(`the typist's process exited (${code}) before it was stopped`);
          failed(e);
          crashed(e);
        });
      });
      this.typed.catch(() => {}); // `stop` reports it
    });
  }

  /** The round trips of keystrokes sent in [from, to). */
  between(from: number, to: number): number[] {
    return this.rtts.filter((_, i) => this.at[i] >= from && this.at[i] < to);
  }

  async stop(): Promise<{ text: string; typed: string }> {
    if (this.child.connected) this.child.send("stop");
    const typed = await this.typed;
    await until(async () => (await peek(this.w, this.projectId, this.cookie, "notes.typ")).text === typed, "the typist's text", 20_000);
    return { text: (await peek(this.w, this.projectId, this.cookie, "notes.typ")).text, typed };
  }
}

interface Row {
  name: string;
  build: () => Built;
  /** The outcomes this row may have (a frame near a limit may go either way between builds). */
  expect: Outcome[];
  /** Why the outcome is what it is (the term or rule that decides it). */
  by: string;
  /** D-210: when the seed is refused, redo the whole setup in a fresh project/document with a fresh seeder. */
  freshSeed?: boolean;
  /** D-230: closes the sender may get instead of SENDER_RESET (a slow runner trips another budget first). */
  senderCloses?: { code: number; reason: string }[];
}

/** The attack shapes of shapes.ts at Phase C's sizes (ws-cost.test.ts, measure-apply-cost.ts CASES). */
const ROWS: Row[] = [
  {
    name: "zero-length delete range",
    build: () => ({ base: new Y.Doc(), prelude: [], updates: [v1([], [{ client: SERVER_CLIENT, ranges: [[0, 0]] }])] }),
    expect: ["malformed"],
    by: "validation (§3.1)",
  },
  {
    name: "two-frame siblings N=2k (frame 1: 900)",
    build: () => ({ ...twoFrame(2_000), prelude: [siblings(1, 900, [SERVER_CLIENT, 0])] }),
    expect: ["refused"],
    by: "integration steps",
  },
  {
    name: "accumulated siblings 100 × 200",
    build: () => accumulated(100, 200),
    expect: ["refused"],
    by: "integration steps",
    // D-230: on a slow runner the costly-change budget can refuse before the estimator does. The claim is that the
    // attack is stopped and the other tabs keep their text; the estimator's integration-steps refusal stays pinned by
    // validation.test.ts ("chain-in-gap (5k) is refused by its integration steps") and the cost.rs unit tests.
    senderCloses: [SENDER_RESET, TOO_COSTLY, SLOW_DOWN],
  },
  { name: "chain-in-gap N=5k", build: () => chainInGap(5_000), expect: ["refused"], by: "integration steps" },
  {
    name: "rightOrigin null, early origins N=2k",
    // The 10k-edit base is installed as its history (see `history`), 1,000 edits per frame.
    build: () => {
      const b = rightNullEarlyOrigin(2_000, 10_000);
      const r = rng(7);
      const h = history(prose(r, 100_000), (doc) => fragment(doc, 10_000, [11, 12, 13], r), 1_000);
      if (docText(h.doc) !== docText(b.base)) throw new Error("the base's history does not rebuild rightNullEarlyOrigin's base");
      return { base: new Y.Doc(), prelude: h.frames, updates: b.updates };
    },
    expect: ["refused"],
    by: "integration steps",
  },
  { name: "deleteSplits(500k)", build: () => deleteSplits(500_000), expect: ["too big", "refused"], by: "the 8 MiB message cap (else the range count, D-066.1)" },
  {
    name: "frontSplits(30k, 30k)",
    // Its base (30k two-char items typed at the front) is installed as its history, 1,000 items per frame.
    build: () => {
      const b = frontSplits(30_000, 30_000);
      const h = history("", (doc) => { for (let i = 0; i < 30_000; i++) doc.getText("content").insert(0, "ab"); }, 1_000);
      return { base: new Y.Doc(), prelude: h.frames, updates: b.updates };
    },
    expect: ["refused", "applied"],
    by: "bytes moved",
  },
  // D-082.2: on the chunked block list inFrameDeleteSplits(50k) is linear and under every limit; 150k is over.
  { name: "inFrameDeleteSplits(50k)", build: () => inFrameDeleteSplits(50_000), expect: ["applied"], by: "under every limit (D-082.2)" },
  // Its frame is over the 8 MiB message cap as v2 JSON; validation.test.ts pins its list-term refusal with a larger cap.
  { name: "inFrameDeleteSplits(150k)", build: () => inFrameDeleteSplits(150_000), expect: ["too big", "refused"], by: "the 8 MiB message cap (else bytes moved, the list term, D-082.2)" },
  { name: "twoFrameDeleteSplits(50k)", build: () => twoFrameDeleteSplits(50_000), expect: ["refused", "applied"], by: "bytes moved" },
  { name: "deletedChain(150k)", build: () => deletedChain(150_000), expect: ["refused", "applied"], by: "new structs (at the cap)" },
  // On the chunked list mergePairs(150k)'s merge moves (about 1.2e8) are under max_merge_moves (1.8e8); two structs more
  // are over max_new_structs (apply-process.test.ts's attack).
  { name: "mergePairs(150k)", build: () => mergePairs(150_000), expect: ["applied"], by: "under every limit (merge moves under the cap)" },
  { name: "mergePairs(150k + 2)", build: () => mergePairs(150_002), expect: ["refused"], by: "new structs" },
  { name: "oneRangeMerges(75k, 150k)", build: () => oneRangeMerges(75_000, 150_000), expect: ["refused"], by: "merge moves" },
  { name: "exactRangeMerges(100k, 400k)", build: () => exactRangeMerges(100_000, 400_000), expect: ["refused"], by: "merge moves", freshSeed: true },
  { name: "mergeBack(150k)", build: () => mergeBack(150_000), expect: ["too big", "refused", "applied"], by: "new structs" },
  // D-091: the split-offset patch makes these cut orders cheap (27 ms and 10 ms on the M1): the string term admits them.
  { name: "descendingOriginSplits(50k)", build: () => descendingOriginSplits(50_000), expect: ["applied"], by: "the string term, under (D-091)" },
  { name: "bisectingOriginSplits(50k)", build: () => bisectingOriginSplits(50_000), expect: ["applied"], by: "the string term × log2 cuts, under (D-091.2)" },
  {
    name: "last-to-first replace-all 10,000 on a fresh 1 MB doc",
    build: () => freshReplaceAll(10_000, "descending"),
    expect: ["applied"],
    by: "under every limit since the split-offset patch (D-091)",
  },
  // Phase C's wideDelete(3M) cannot be built under the default HARD ceiling (1,001,105 structs): the next row shows the
  // ceiling. Under it, a delete over the 300k structs two seed frames build is applied within the deadline.
  { name: "wideDelete(300k)", build: () => wideDelete(300_000), expect: ["applied"], by: "covered blocks, under HARD" },
];

interface Result {
  name: string;
  outcome: Outcome;
  ms: number;
}
const results: Result[] = [];

interface Attacker {
  ready(): Promise<void>;
  send(update: Uint8Array, seq: number): void;
  saved(seq: number): boolean;
  closed: Promise<{ code: number; reason: string }>;
  terminate(): void;
}

function v2Attacker(w: World, projectId: string, cookie: string): Attacker {
  const c = open(w, projectId, cookie, "attack");
  return {
    ready: async () => void (await c.next("sync", { ms: 30_000 })),
    send: (u, seq) => c.sendRaw(updateFrame(u, { seq })),
    saved: (seq) => savedUpTo(c, seq),
    closed: c.closed,
    terminate: () => c.terminate(),
  };
}

/** D-223: the same attacker over a protocol v3 socket (binary frames). */
function v3Attacker(w: World, projectId: string, cookie: string): Attacker {
  const c = connectV3(w.server, projectId, FILE, { cookie, session: session("attack") });
  v3conns.push(c);
  return {
    ready: async () => void (await c.next("sync", { ms: 30_000 })),
    send: (u, seq) => c.sendBinary(updateV3(u, { seq })),
    saved: (seq) => savedUpTo3(c, seq),
    closed: c.closed,
    terminate: () => c.terminate(),
  };
}

/** One attack row; `wire` picks the attacker's protocol (the seeder, honest tab and restore steps stay v2). */
async function runRow(row: Row, wire: "v2" | "v3", w: World): Promise<void> {
    const b = row.build();
    // The seeder installs the base and the prelude. D-210: a row with `freshSeed` whose seed is refused (1008 ownership
    // on a fresh session, 1013 from the strike rule) redoes the WHOLE setup in a new project with a new seeder session,
    // never a resend into the document whose ownership/strike state refused it. Other rows set up once, as before.
    const frames = [Y.encodeStateAsUpdate(b.base), ...b.prelude].filter((u) => Y.decodeUpdate(u).structs.length > 0 || u.length > 2);
    const setupTries = row.freshSeed ? SEED_TRIES : 1;
    let setup: Awaited<ReturnType<typeof setupDocument>> | undefined;
    for (let attempt = 0; setup === undefined; attempt++) {
      try {
        setup = await setupDocument(w, frames, row.name);
      } catch (e) {
        if (attempt + 1 >= setupTries) throw e;
        report(`attack row ${row.name}: seed refused (${(e as Error).message.split("\n")[0]}); retrying in a fresh document`);
        await sleep(Math.min(SEED_BACKOFF_CAP_MS, SEED_BACKOFF_FIRST_MS * 2 ** attempt));
      }
    }
    const { projectId, ownerCookie, attackerCookie, seed, seedSync } = setup;

    // The honest tab on the same document: "ONE" sent and applied, "TWO" not sent yet.
    const honest = open(w, projectId, ownerCookie, "honest");
    const hsync = await honest.next("sync", { ms: 30_000 });
    const hdoc = syncDoc(hsync);
    const seeded = docText(hdoc);
    typeInto(honest, hdoc, seeded.length, "ONE", 1);
    await until(() => savedUpTo(honest, 1), `${row.name}: the honest edit is saved`, 30_000);
    hdoc.getText("content").insert(seeded.length + 3, "TWO");
    const before = `${seeded}ONE`;

    // The attack.
    const a: Attacker = wire === "v3" ? v3Attacker(w, projectId, attackerCookie) : v2Attacker(w, projectId, attackerCookie);
    await a.ready();
    const relaysBefore = honest.count("update");
    const logBefore = w.server.output().length;
    const t0 = performance.now();
    b.updates.forEach((u, i) => a.send(u, i + 1));
    const relayed = () => honest.count("update") > relaysBefore;
    const last = b.updates.length;
    const done = await Promise.race([
      a.closed.then((c) => ({ closed: c })),
      until(() => a.saved(last), "applied", ROW_BOUND_MS + 30_000).then(() => ({ closed: null })),
    ]);
    const ms = performance.now() - t0;

    let outcome: Outcome;
    if (done.closed === null) outcome = "applied";
    else if (done.closed.code === 1009) outcome = "too big";
    else if (done.closed.code === 1008) outcome = "malformed";
    // The server's WARN line says which: "was estimated too costly to apply" or "ran past the apply deadline".
    else outcome = w.server.output().slice(logBefore).includes("ran past the apply deadline") ? "killed" : "refused";
    results.push({ name: row.name, outcome, ms });
    report(`attack row ${row.name}${wire === "v3" ? " (v3 attacker)" : ""}: ${outcome} in ${Math.round(ms)} ms`);
    expect(row.expect, `${row.name}: ${JSON.stringify(done.closed)} after ${Math.round(ms)} ms`).toContain(outcome);
    expect(ms).toBeLessThan(ROW_BOUND_MS);

    if (outcome === "refused" || outcome === "killed") {
      if (row.senderCloses) {
        report(`attack row ${row.name}: sender closed ${JSON.stringify(done.closed)}`);
        expect(row.senderCloses).toContainEqual(done.closed);
      } else expect(done.closed).toEqual(SENDER_RESET);
      // Every socket of the document gets the reset; nothing of the attack was relayed (a multi-frame shape may have
      // had frames under the limits applied before the refused one).
      expect(await honest.closed).toEqual(RESET);
      expect(await seed.closed).toEqual(RESET);
      if (last === 1) expect(relayed()).toBe(false);
      // The honest tab reconnects: the new lineage holds everything it had sent, and its restore lands.
      const back = open(w, projectId, ownerCookie, "back");
      const sync = await back.next("sync", { ms: 30_000 });
      expect(sync.lineage).not.toBe(hsync.lineage);
      const text = docText(syncDoc(sync));
      if (last === 1) expect(text).toBe(before);
      else expect(text.endsWith("ONE") && text.startsWith(seeded.slice(0, 1))).toBe(true);
      back.sendRaw(JSON.stringify(restoreOf(sync, `${text}TWO`, 1)));
      await back.next("restored", { ms: 30_000 });
      expect((await peek(w, projectId, ownerCookie)).text).toBe(`${text}TWO`);
    } else {
      // Only the sender is concerned: the honest tab and the seeder stay on the same lineage.
      if (outcome === "malformed") expect(done.closed).toEqual(MALFORMED);
      await sleep(200);
      expect(isOpen(honest)).toBe(true);
      expect(isOpen(seed)).toBe(true);
      if (outcome !== "applied") {
        expect(relayed()).toBe(false);
        expect((await peek(w, projectId, ownerCookie)).text).toBe(before);
      }
      expect((await peek(w, projectId, ownerCookie)).lineage).toBe(seedSync.lineage);
    }
    for (const c of [seed, honest]) c.terminate();
    a.terminate();
}

describe.skipIf(NODE)("attack shapes over v2 sockets, default limits (Rust only: Node v2 has no protections)", () => {
  let w: World;
  let typist: Typist;

  beforeAll(async () => {
    slowdown = runnerSlowdown();
    OTHER_DOC_MAX_MS = Math.round(OTHER_DOC_MAX_BASE_MS * slowdown);
    report(`attack.test.ts: runner slowdown factor ${slowdown.toFixed(2)}, other-document max bound ${OTHER_DOC_MAX_MS} ms`);
    w = await boot();
    typist = new Typist(w);
    await typist.start();
  }, 120_000);

  for (const row of ROWS) {
    it(`${row.name}: ${row.expect.join(" or ")} (${row.by}); other tabs keep their text`, () => runRow(row, "v2", w), 300_000);
  }

  it("wideDelete(3M) is bounded by the HARD ceiling: its seed frame past HARD resets the document", async () => {
    // hard_structs=200000 shrinks time only: the ceiling is reached by the 2nd of wideDelete(3M)'s 150k-struct seed
    // frames instead of the 7th (the default HARD is 1,001,105). Every other limit is the default.
    const hw = await boot({ YJS_TEST_LIMITS: "hard_structs=200000" });
    const b = wideDelete(3_000_000);
    const owner = createUser(hw.db, "Owner");
    const cookie = await authCookie(owner);
    const projectId = createProject(hw.server, hw.db, owner, { [FILE]: "" });
    const s = open(hw, projectId, cookie, "seed");
    const first = await s.next("sync", { ms: 30_000 });
    const frames = [Y.encodeStateAsUpdate(b.base), ...b.prelude];
    let accepted = 0;
    for (const [i, u] of frames.entries()) {
      s.sendRaw(updateFrame(u, { seq: i + 1 }));
      const ok = await Promise.race([until(() => savedUpTo(s, i + 1), "seed frame saved", 120_000).then(() => true), s.closed.then(() => false)]);
      if (!ok) break;
      accepted = i + 1;
    }
    expect(await s.closed).toEqual(SIZE_LIMIT_CLOSE);
    // The base and two 150k frames were applied (300,011 structs, past HARD); the third would add structs: refused.
    expect(accepted).toBe(3);
    const after = await peek(hw, projectId, cookie);
    expect(after.lineage).not.toBe(first.lineage);
    const want = new Y.Doc();
    for (const u of frames.slice(0, accepted)) Y.applyUpdate(want, u);
    expect(after.text).toBe(docText(want));
    report(`wideDelete(3M): the document stopped growing at ${accepted - 1} seed frames of 150k (HARD 200,000 here)`);
  }, 300_000);

  it("an empty-frame flood is held at 1,024 frames per socket and closes its sender (slow down); the typist types on (D-083)", async () => {
    // Every frame has a floor cost (D-083): 512 permits, one of 1,024 frame permits per socket, and a 20 µs charge for a
    // frame without an update. An empty text frame is such a frame: 100k of them empty a session bucket (2,000 ms).
    // The exact hold of 1,024 frames is pinned by rf2_empty_frames_take_permits; here the flood's RSS stays bounded.
    const user = createUser(w.db, "Flooder");
    const cookie = await authCookie(user);
    const projectId = createProject(w.server, w.db, user, { [FILE]: "" });
    const f = open(w, projectId, cookie, "flood");
    await f.next("sync", { ms: 30_000 });
    const rss0 = rssMiB(w.server.port);
    let peak = rss0.server + rss0.workers;
    let sent = 0;
    let closed: { code: number; reason: string } | null = null;
    void f.closed.then((c) => (closed = c));
    const t0 = performance.now();
    while (closed === null && sent < 3_000_000 && performance.now() - t0 < 120_000) {
      // Batches of 10,000, then yield (the client's own buffer is what grows when the server holds back).
      if (f.ws.bufferedAmount < 64 * 1024 * 1024) {
        for (let k = 0; k < 10_000; k++) f.sendRaw("");
        sent += 10_000;
      }
      await sleep(sent % 200_000 === 0 ? 50 : 1);
      if (sent % 200_000 === 0) {
        const r = rssMiB(w.server.port);
        peak = Math.max(peak, r.server + r.workers);
      }
    }
    const end = await Promise.race([f.closed, sleep(30_000).then(() => null)]);
    const ms = performance.now() - t0;
    const r1 = rssMiB(w.server.port);
    peak = Math.max(peak, r1.server + r1.workers);
    const during = typist.between(t0, performance.now());
    report(
      `empty-frame flood: ${sent} frames sent in ${Math.round(ms)} ms, closed ${JSON.stringify(end)}; server RSS (server + apply processes) ${(rss0.server + rss0.workers).toFixed(1)} MiB before, peak ${peak.toFixed(1)} MiB; ` +
        `the other-document typist during the flood: ${during.length} keystrokes, p50 ${quantile(during, 0.5).toFixed(1)} ms, max ${Math.max(0, ...during).toFixed(1)} ms`,
    );
    expect(end).toEqual(SLOW_DOWN);
    // 1,024 frames of 512 permits are 0.5 MiB: the flood's held memory is a fraction of the bound (the client's own
    // unsent buffer is not the server's).
    expect(peak - (rss0.server + rss0.workers)).toBeLessThan(100);
    expect(typist.closed).toBeNull();
    expect(during.length).toBeGreaterThan(0);
    expect(Math.max(...during)).toBeLessThan(OTHER_DOC_MAX_MS);
  }, 300_000);

  it("one link's strikes cool only that link: the minter's other link keeps editing (D-086, D-074)", async () => {
    const minter = createUser(w.db, "Minter");
    const cookie = await authCookie(minter);
    const projectId = createProject(w.server, w.db, minter, { [FILE]: "", "other.typ": "" });
    const linkA = createShareLink(w.db, projectId, minter, { permission: "write" });
    const linkB = createShareLink(w.db, projectId, minter, { permission: "write" });
    const viaLink = (token: string, tag: string, file: string) => {
      const c = connect(w.server, projectId, file, { shareToken: token, session: session(tag) });
      conns.push(c);
      return c;
    };
    // The owner installs mergePairs' base ("Hello world" under the builders' server client) in both files.
    const base = mergePairs(150_002);
    for (const file of [FILE, "other.typ"]) {
      const s = open(w, projectId, cookie, "seed", file);
      await s.next("sync", { ms: 30_000 });
      s.sendRaw(updateFrame(Y.encodeStateAsUpdate(base.base), { seq: 1 }));
      await until(() => savedUpTo(s, 1), `${file}: base saved`, 30_000);
    }
    // On other.typ: the owner, a holder of link A and a holder of link B, all connected before the strike.
    const owner = open(w, projectId, cookie, "owner", "other.typ");
    const osync = await owner.next("sync", { ms: 30_000 });
    const a2 = viaLink(linkA, "a2", "other.typ");
    await a2.next("sync", { ms: 30_000 });
    const b1 = viaLink(linkB, "b1", "other.typ");
    const bdoc = syncDoc(await b1.next("sync", { ms: 30_000 }));

    // Link A's first costly frame (over max_new_structs) resets main.typ: its first strike, and a full charge.
    const a1 = viaLink(linkA, "a1", FILE);
    await a1.next("sync", { ms: 30_000 });
    a1.sendRaw(updateFrame(base.updates[0], { seq: 1 }));
    expect(await within(a1.closed, 30_000, "link A's first costly frame closes its sender")).toEqual(SENDER_RESET);
    // The strike charged link A a full bucket (identity_capacity_ms, 6,000 ms); 3 s of refill (600 ms/s) lets its next
    // frame past the debt check. Its second costly frame, from another holder of the same link on another document, is
    // its second strike within 5 minutes: only that sender is closed, and the link's cooldown starts (D-074, D-086.1).
    // other.typ keeps its lineage.
    await sleep(3000);
    a2.sendRaw(updateFrame(base.updates[0], { seq: 1 }));
    const second = await within(a2.closed, 30_000, "link A's second costly frame closes its sender");
    expect(second).toEqual(TOO_COSTLY);
    await sleep(300);
    expect(isOpen(owner)).toBe(true);
    expect(isOpen(b1)).toBe(true);
    // Link A, in cooldown, is refused at its next connect; link B, minted by the same account, edits on, old socket and
    // new (the minter's parent counts kills against 4 × kills_to_cooldown, D-086.2).
    const a3 = viaLink(linkA, "a3", "other.typ");
    expect(await within(a3.closed, 30_000, "link A's next connect is refused")).toEqual(SLOW_DOWN);
    typeInto(b1, bdoc, docText(bdoc).length, " B1", 1);
    await until(() => savedUpTo(b1, 1), "link B's old socket saved", 30_000);
    const b2 = viaLink(linkB, "b2", "other.typ");
    const b2doc = syncDoc(await b2.next("sync", { ms: 30_000 }));
    typeInto(b2, b2doc, docText(b2doc).length, " B2", 1);
    await until(() => savedUpTo(b2, 1), "link B's new socket saved", 30_000);
    const after = await peek(w, projectId, cookie, "other.typ");
    expect(after.lineage).toBe(osync.lineage);
    expect(after.text).toBe("Hello world B1 B2");
    report(`link strikes: link A's first costly frame reset main.typ; its second closed only the sender (${second.code} "${second.reason}"); link B edited on`);
    for (const c of [owner, b1, b2]) c.terminate();
  }, 120_000);

  it("the honest typist on another document kept typing, with bounded round trips", async () => {
    const { text, typed } = await typist.stop();
    const p50 = quantile(typist.rtts, 0.5);
    const p99 = quantile(typist.rtts, 0.99);
    const max = Math.max(...typist.rtts);
    report(
      `other-document typist: ${typist.rtts.length} keystrokes, round trip p50 ${p50.toFixed(1)} ms, p99 ${p99.toFixed(1)} ms, max ${max.toFixed(1)} ms`,
    );
    report(`attack outcomes: ${results.map((r) => `${r.name}=${r.outcome}/${Math.round(r.ms)}ms`).join("; ")}`);
    expect(typist.closed).toBeNull();
    expect(text).toBe(typed);
    expect(typist.rtts.length).toBeGreaterThan(20);
    expect(p50).toBeLessThan(OTHER_DOC_P50_MS);
    expect(max).toBeLessThan(OTHER_DOC_MAX_MS);
  }, 60_000);
});

describe.skipIf(NODE)("attack shapes with a v3 attacker (D-223; Rust only)", () => {
  let w: World;

  beforeAll(async () => {
    w = await boot();
  }, 120_000);

  for (const row of ROWS) {
    // The 8 MiB JSON cap does not apply to binary frames: a row whose only v2 outcome is "too big" is skipped.
    const skipped = row.expect.length === 1 && row.expect[0] === "too big";
    if (skipped) {
      report(`attack row ${row.name} (v3 attacker): skipped (v2 outcome is only the 8 MiB JSON cap)`);
      continue;
    }
    it(`${row.name}: ${row.expect.join(" or ")} (${row.by}); other tabs keep their text (v3 attacker)`, () => runRow(row, "v3", w), 300_000);
  }
});

describe.skipIf(NODE)("a join never closes a member still downloading its sync (D-087; Rust only)", () => {
  it("joins broadcast presence to a member whose own sync is still queued past sync_buffer_bytes: it is not closed", async () => {
    // YJS_SYNC_BUFFER_BYTES (a production env var) at 1 MB, and a 2 MB file: its sync is about 7 MB of JSON, more than
    // the loopback socket buffers take on Linux or macOS, so most of it stays queued in the server while the member
    // does not read. D-087: a presence broadcast closes a member only past sync_buffer_bytes plus what its own
    // connect queued.
    const jw = await boot({ YJS_SYNC_BUFFER_BYTES: "1000000" });
    const owner = createUser(jw.db, "Owner");
    const cookie = await authCookie(owner);
    const big = prose(rng(5), 2_000_000);
    const projectId = createProject(jw.server, jw.db, owner, { "big.typ": big, "small.typ": "" });
    const m = open(jw, projectId, cookie, "downloading", "big.typ");
    m.ws.once("open", () => m.ws.pause());
    await sleep(1500);
    // Three joins (each broadcasts the project's presence to every member, the paused one included).
    const joiners = await Promise.all(
      [0, 1, 2].map(async (i) => {
        const u = createUser(jw.db, `Joiner ${i}`);
        addCollaborator(jw.db, projectId, u, "write");
        const c = open(jw, projectId, await authCookie(u), `join${i}`, "small.typ");
        await c.next("sync", { ms: 30_000 });
        return c;
      }),
    );
    await sleep(1000);
    m.resume();
    const sync = await m.next("sync", { ms: 60_000 });
    expect(docText(syncDoc(sync))).toBe(big);
    await until(() => m.count("presence") >= 2, "presence after the joins", 30_000);
    const closed = await Promise.race([m.closed, sleep(1000).then(() => null)]);
    report(`downloading member: sync ${(JSON.stringify(sync).length / 1e6).toFixed(1)} MB of JSON, ${m.count("presence")} presence messages, closed: ${JSON.stringify(closed)}`);
    expect(closed).toBeNull();
    for (const c of [m, ...joiners]) c.terminate();
  }, 180_000);
});

// ── I12a: honest heavy work at the default limits (release build) ─────────────────────────────────────────────────

describe.skipIf(NODE || !RELEASE)("honest heavy work at the default limits is never refused (I12a; release build only)", () => {
  it("a replace-all of 10,000 on a 1 MB document fragmented by 10,000 edits is applied and saved", async () => {
    const w = await boot();
    const owner = createUser(w.db, "Owner");
    const cookie = await authCookie(owner);
    const projectId = createProject(w.server, w.db, owner, { [FILE]: "" });
    // The document as its editors built it: 1 MB with "foo" every 100 chars, then 10,000 edits, 1,000 per frame.
    const r = rng(8);
    const parts: string[] = [];
    for (let i = 0; i < 10_000; i++) parts.push(`${prose(r, 96)} foo`);
    const h = history(parts.join(""), (doc) => fragment(doc, 10_000, [21, 22, 23], r), 1_000);
    const seed = open(w, projectId, cookie, "seed");
    await seed.next("sync", { ms: 30_000 });
    h.frames.forEach((u, i) => seed.sendRaw(updateFrame(u, { seq: i + 1 })));
    await Promise.race([
      until(() => savedUpTo(seed, h.frames.length), "the document is installed", 120_000),
      seed.closed.then((c) => {
        throw new Error(`refused while installing: ${c.code} "${c.reason}"`);
      }),
    ]);
    // A tab replaces the first 10,000 "foo" with "barbaz" in one transaction, first to last (as the editor writes it).
    const tab = open(w, projectId, cookie, "tab");
    const tdoc = syncDoc(await tab.next("sync", { ms: 30_000 }));
    const text = tdoc.getText("content");
    const before = Y.encodeStateVector(tdoc);
    const str = text.toString();
    const at: number[] = [];
    for (let i = str.indexOf("foo"); i >= 0 && at.length < 10_000; i = str.indexOf("foo", i + 3)) at.push(i);
    tdoc.transact(() => {
      for (let k = 0; k < at.length; k++) {
        text.delete(at[k] + 3 * k, 3);
        text.insert(at[k] + 3 * k, "barbaz");
      }
    });
    const frame = updateFrame(Y.encodeStateAsUpdate(tdoc, before), { seq: 1 });
    const t0 = performance.now();
    tab.sendRaw(frame);
    await Promise.race([
      until(() => savedUpTo(tab, 1), "the replace-all is saved", 60_000),
      tab.closed.then((c) => {
        throw new Error(`the replace-all was refused: ${c.code} "${c.reason}"`);
      }),
    ]);
    const ms = performance.now() - t0;
    expect(at.length).toBeGreaterThan(9_000);
    expect((await peek(w, projectId, cookie)).text).toBe(docText(tdoc));
    report(`I12a replace-all (${at.length} occurrences) on a 1 MB doc of 10,000 edits: frame ${(frame.length / 1e6).toFixed(2)} MB, sent to saved ${Math.round(ms)} ms`);
    tab.terminate();
    seed.terminate();
  }, 600_000);

  it("about 60 s of whole-state typing on a V2_MAX document: every keystroke relayed, none refused", async () => {
    const w = await boot();
    const owner = createUser(w.db, "Owner");
    const cookie = await authCookie(owner);
    const projectId = createProject(w.server, w.db, owner, { [FILE]: "" });
    const t0 = performance.now();
    const { frames } = fragmentedFrames(200_000, 7);
    const built = performance.now() - t0;
    const seed = open(w, projectId, cookie, "seed");
    await seed.next("sync", { ms: 30_000 });
    frames.forEach((u, i) => seed.sendRaw(updateFrame(u, { seq: i + 1 })));
    await Promise.race([
      until(() => savedUpTo(seed, frames.length), "V2_MAX installed", 300_000),
      seed.closed.then((c) => {
        throw new Error(`refused while installing V2_MAX: ${c.code} "${c.reason}"`);
      }),
    ]);
    seed.terminate();
    const typist = open(w, projectId, cookie, "typist");
    const reader = open(w, projectId, cookie, "reader");
    const doc = syncDoc(await typist.next("sync", { ms: 60_000 }));
    await reader.next("sync", { ms: 60_000 });
    let closed: { code: number; reason: string } | null = null;
    void typist.closed.then((c) => (closed ??= c));
    void reader.closed.then((c) => (closed ??= c));
    // The v2 web client sends its whole state on every change: one keystroke at a random place, at most every 100 ms.
    const r = rng(99);
    const rtts: number[] = [];
    let bytes = 0;
    let seq = 0;
    const start = performance.now();
    while (performance.now() - start < 60_000 && closed === null) {
      const text = doc.getText("content");
      text.insert(Math.floor(r() * (text.length + 1)), prose(r, 1));
      const frame = updateFrame(Y.encodeStateAsUpdate(doc), { seq: ++seq });
      bytes = frame.length;
      const after = reader.messages.length;
      const k0 = performance.now();
      typist.sendRaw(frame);
      await reader.next("update", { after, ms: 60_000 });
      const ms = performance.now() - k0;
      rtts.push(ms);
      await sleep(Math.max(0, 100 - ms));
    }
    await until(() => savedUpTo(typist, seq) || closed !== null, "the last keystroke saved", 60_000);
    report(
      `I12a V2_MAX typing: ${structCount(doc)} structs (history built in ${(built / 1000).toFixed(1)} s), whole-state frame ${(bytes / 1e6).toFixed(2)} MB; ` +
        `${rtts.length} keystrokes in ${((performance.now() - start) / 1000).toFixed(0)} s, round trip p50 ${quantile(rtts, 0.5).toFixed(1)} ms, p99 ${quantile(rtts, 0.99).toFixed(1)} ms, max ${Math.max(...rtts).toFixed(1)} ms; closed ${JSON.stringify(closed)}`,
    );
    expect(closed).toBeNull();
    expect(rtts.length).toBeGreaterThan(100);
    expect((await peek(w, projectId, cookie)).text).toBe(docText(doc));
    typist.terminate();
    reader.terminate();
  }, 900_000);
});

/** A restore as the web client's replaceText builds it: one minimal replace over the sync's document. */
function restoreOf(sync: ServerMsg, text: string, seq: number) {
  const doc = syncDoc(sync);
  const base = Y.encodeStateVector(doc);
  const ytext = doc.getText("content");
  const old = ytext.toString();
  let start = 0;
  while (start < old.length && start < text.length && old[start] === text[start]) start++;
  let end = 0;
  while (end < old.length - start && end < text.length - start && old.at(-1 - end) === text.at(-1 - end)) end++;
  ytext.delete(start, old.length - start - end);
  ytext.insert(start, text.slice(start, text.length - end));
  return { type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)), seq };
}

// ── Memory (§3.4; HO item 6) ────────────────────────────────────────────────────────────────────────────────────────

/** RSS in MiB of the server listening on `port` and of every apply process it spawned. */
function rssMiB(port: number): { server: number; workers: number } {
  const pid = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf-8" }).trim().split("\n")[0];
  const kib = (p: string) => Number(execFileSync("ps", ["-o", "rss=", "-p", p], { encoding: "utf-8" }).trim() || 0);
  let children: string[];
  try {
    children = execFileSync("pgrep", ["-P", pid], { encoding: "utf-8" }).trim().split("\n").filter(Boolean);
  } catch {
    children = [];
  }
  return { server: kib(pid) / 1024, workers: children.reduce((s, c) => s + kib(c), 0) / 1024 };
}

/** The history of a document of about `target` structs (as `fragmentedTo` builds it), 10,000 edits per frame. */
function fragmentedFrames(target: number, seed: number): { frames: Uint8Array[]; doc: Y.Doc } {
  const r = rng(seed);
  return history(
    prose(r, 2000),
    (doc) => {
      while (structCount(doc) < target) doc.transact(() => fragment(doc, 1000, [11, 12, 13], r));
    },
    10,
  );
}

describe.skipIf(NODE)("the memory budget (§3.4): relief in order, RSS bounded (Rust only)", () => {
  /**
   * YJS_MEMORY_BUDGET_MB for this row. D-092: the ledger counts each document again while its mirror is loaded, so
   * documents of 10k, 20k and 25k structs count about 9, 17 and 22 MiB with their mirrors (estimates of 2 × (structs ×
   * 191 B + text) plus the cached sync, ws-limits.md C5, each twice): all three do not fit, two do. (WS-14 used 20k, 40k
   * and 50k, sized for a ledger that counted the mirrors once.)
   */
  const BUDGET_MB = 45;
  /** RSS may exceed the budget by the idle server's own RSS plus 60 % (ws-limits C5: RSS is 1.45-1.55 × the heap). */
  const MARGIN = 0.6;

  it("unloads a document with no socket first, drops idle mirrors next, and only then refuses growth of the largest", async () => {
    // idle_drop_pressure shrinks the 30 s wait before an idle mirror may be dropped (shrinks time only).
    const w = await boot({ YJS_MEMORY_BUDGET_MB: String(BUDGET_MB), YJS_TEST_LIMITS: "idle_drop_pressure=500" });
    const idle = rssMiB(w.server.port);
    const owner = createUser(w.db, "Owner");
    const cookie = await authCookie(owner);
    const projectId = createProject(w.server, w.db, owner, { "a.typ": "", "b.typ": "", "c.typ": "" });

    const install = async (file: string, target: number, seed: number) => {
      const c = open(w, projectId, cookie, `mem-${file}`, file);
      const sync = await c.next("sync", { ms: 30_000 });
      const { frames, doc } = fragmentedFrames(target, seed);
      frames.forEach((u, i) => c.sendRaw(updateFrame(u, { seq: i + 1 })));
      await Promise.race([
        until(() => savedUpTo(c, frames.length), `${file} installed`, 120_000),
        c.closed.then((x) => {
          throw new Error(`${file}: refused while installing: ${x.code} "${x.reason}"`);
        }),
      ]);
      return { c, lineage: sync.lineage, doc };
    };

    // A: loaded, then left with no socket (its GC is 10 minutes away). B: open, its mirror goes idle.
    const a = await install("a.typ", 10_000, 1);
    a.c.terminate();
    const b = await install("b.typ", 20_000, 2);
    // C, the largest: its install takes the estimate over the budget, and relief unloads A (no socket).
    const c = await install("c.typ", 25_000, 3);
    await sleep(1000);
    const afterC = rssMiB(w.server.port);
    expect(isOpen(b.c)).toBe(true);
    expect(isOpen(c.c)).toBe(true);

    // C grows, 2,000 scattered one-char inserts per frame. Without A the estimate fits again, so C's growth is
    // accepted until it is over once more; then relief drops B's idle mirror (B keeps its socket), and C's next
    // growth is refused: the reset of the largest document (§3.5).
    const tab = open(w, projectId, cookie, "mem-grow", "c.typ");
    const tdoc = syncDoc(await tab.next("sync", { ms: 30_000 }));
    let refused: { code: number; reason: string } | null = null;
    void tab.closed.then((x) => (refused = x));
    let accepted = 0;
    const series: string[] = [];
    for (let k = 1; k <= 60 && refused === null; k++) {
      const before = Y.encodeStateVector(tdoc);
      const text = tdoc.getText("content");
      tdoc.transact(() => {
        for (let j = 0; j < 2000; j++) text.insert((j * 7919 + k * 104729) % (text.length + 1), "x");
      });
      tab.sendRaw(updateFrame(Y.encodeStateAsUpdate(tdoc, before), { seq: k }));
      await Promise.race([until(() => savedUpTo(tab, k), "growth saved", 60_000), tab.closed]);
      if (refused === null) accepted = k;
      const r = rssMiB(w.server.port);
      series.push(`${k}:${r.server.toFixed(0)}+${r.workers.toFixed(0)}`);
    }
    const peak = rssMiB(w.server.port);
    expect(refused).toEqual(SIZE_LIMIT_CLOSE);
    expect(await c.c.closed).toEqual(RESET);
    // A was unloaded before anything was refused: C's growth was accepted at first.
    expect(accepted).toBeGreaterThan(0);
    // B was never refused or reset: open, same lineage.
    expect(isOpen(b.c)).toBe(true);
    expect((await peek(w, projectId, cookie, "b.typ")).lineage).toBe(b.lineage);
    // A's next open loads it again: a new lineage.
    expect((await peek(w, projectId, cookie, "a.typ")).lineage).not.toBe(a.lineage);

    const limit = idle.server + idle.workers + BUDGET_MB * (1 + MARGIN);
    report(
      `memory row: budget ${BUDGET_MB} MiB; C's growth accepted ${accepted} frames, then refused; RSS MiB (server + apply processes) idle ${idle.server.toFixed(1)} + ${idle.workers.toFixed(1)}, after C ${afterC.server.toFixed(1)} + ${afterC.workers.toFixed(1)}, at the refusal ${peak.server.toFixed(1)} + ${peak.workers.toFixed(1)}; limit ${limit.toFixed(1)}; per growth frame ${series.join(" ")}`,
    );
    expect(peak.server + peak.workers).toBeLessThan(limit);
  }, 300_000);

  it("in-flight frames count in the ledger but never refuse growth: honest edits go on while 8 MiB frames stream (D-089, D-071)", async () => {
    // Four sockets on documents of their own stream 8 MiB frames that carry no update: two ignored, two oversized
    // awareness frames (dropped, D-078). Their in-flight bytes (up to YJS_SOCKET_INFLIGHT_BYTES, 16 MiB, each) are
    // more than the 40 MiB budget, so the ledger is over budget, but refuses_growth compares the documents' estimates
    // alone (D-089): an honest document under the budget keeps growing. YJS_PROCESS_INFLIGHT_BYTES (a production env
    // var, D-090) bounds the in-flight total at 64 MiB here. RSS stays under the idle server + the budget × 1.6 (the
    // relief row's margin) + 2 × the in-flight cap (a held frame can be in memory twice: the socket's read buffer and
    // its text).
    const BUDGET = 40;
    const INFLIGHT = 64;
    const w = await boot({ YJS_MEMORY_BUDGET_MB: String(BUDGET), YJS_PROCESS_INFLIGHT_BYTES: String(INFLIGHT * 1024 * 1024) });
    const idle = rssMiB(w.server.port);
    const owner = createUser(w.db, "Owner");
    const cookie = await authCookie(owner);
    const projectId = createProject(w.server, w.db, owner, { "honest.typ": "" });
    const tab = open(w, projectId, cookie, "honest", "honest.typ");
    const tdoc = syncDoc(await tab.next("sync", { ms: 30_000 }));
    const lineage = (await peek(w, projectId, cookie, "honest.typ")).lineage;

    const n = (8 * 1024 * 1024 - 64) / 2;
    const ignored = `{"type":"x","data":[${"1,".repeat(n - 1)}1]}`;
    const awareness = `{"type":"awareness","state":"${"a".repeat(8 * 1024 * 1024 - 64)}"}`;
    let running = true;
    const closes: string[] = [];
    let sentMiB = 0;
    const streams = [0, 1, 2, 3].map(async (i) => {
      const u = createUser(w.db, `Streamer ${i}`);
      const uc = await authCookie(u);
      const pid = createProject(w.server, w.db, u, { "s.typ": "" });
      while (running) {
        const c = open(w, pid, uc, `stream${i}`, "s.typ");
        const ok = await Promise.race([c.next("sync", { ms: 30_000 }).then(() => true, () => false), c.closed.then(() => false)]);
        if (!ok) {
          closes.push(`connect ${JSON.stringify(await Promise.race([c.closed, sleep(10).then(() => null)]))}`);
          await sleep(500);
          continue;
        }
        while (running && isOpen(c)) {
          if (c.ws.bufferedAmount < 32 * 1024 * 1024) {
            c.sendRaw(i % 2 === 0 ? ignored : awareness);
            sentMiB += 8;
          }
          await sleep(5);
        }
        closes.push(JSON.stringify(await Promise.race([c.closed, sleep(5000).then(() => "still open 5 s later")])));
        c.terminate();
      }
    });

    // Meanwhile the honest tab grows its document, 200 chars a frame, every 100 ms, for 15 s.
    let peak = idle.server + idle.workers;
    let refused: { code: number; reason: string } | null = null;
    void tab.closed.then((x) => (refused = x));
    let k = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 15_000 && refused === null) {
      typeInto(tab, tdoc, docText(tdoc).length, prose(rng(k), 200), ++k);
      await sleep(100);
      const r = rssMiB(w.server.port);
      peak = Math.max(peak, r.server + r.workers);
    }
    running = false;
    await Promise.all(streams);
    await until(() => savedUpTo(tab, k) || refused !== null, "the last growth saved", 30_000);
    const limit = idle.server + idle.workers + BUDGET * (1 + MARGIN) + 2 * INFLIGHT;
    report(
      `in-flight row: budget ${BUDGET} MiB, process in-flight cap ${INFLIGHT} MiB; ${sentMiB} MiB streamed by 4 sockets; ${k} honest growth frames, refused: ${JSON.stringify(refused)}; ` +
        `RSS MiB idle ${(idle.server + idle.workers).toFixed(1)}, peak ${peak.toFixed(1)}, limit ${limit.toFixed(1)}; streamer closes: ${closes.join(", ")}`,
    );
    expect(refused).toBeNull();
    expect((await peek(w, projectId, cookie, "honest.typ")).lineage).toBe(lineage);
    expect((await peek(w, projectId, cookie, "honest.typ")).text).toBe(docText(tdoc));
    expect(peak).toBeLessThan(limit);
  }, 300_000);
});
