// The killable apply process, the §3.5 refusals and the Soft ceiling, over a socket (plan §2.5, §3.4,
// §3.5, §5.2 WS-11, §8.1 WS-11; D-048, D-051). Rust only: Node v2 has no apply process, no cost
// bounds and no ceilings. Every server here sets YJS_TEST_LIMITS (C8) so the deadlines and limits
// are small enough for fast tests. The attack is Phase C's `mergePairs`, at 150,002 structs, from
// crdt-bench/shapes.ts, whose base ("Hello world" under the builders' server client) the attacker
// installs itself on an empty file. On the chunked block list it applies quickly, so the kill servers
// make its apply slow deterministically with the debug-only YJS_TEST_APPLY_DELAY_MS hook (EST-1):
// a 2,000 ms sleep inside the apply of any update of 100 kB or more (the attack is 1.3 MB; the base
// and the typing frames are a few bytes), against D-082's 600 ms deadline. Its size is 2 structs over
// max_new_structs (150,000) so that under the default bounds it is still refused before any apply: on the
// chunked list its merge moves (about 1.5e8) are under max_merge_moves (1.8e8).
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { REPO_ROOT, TARGET } from "../../src/target.js";
import {
  connect,
  docText,
  serverText,
  syncDoc,
  until,
  updateFrame,
  type ServerMsg,
  type WsConn,
} from "../../src/ws.js";

const NODE = TARGET === "node";
/**
 * WS-14 (D-091.3): the kill tests need the debug-only YJS_TEST_APPLY_DELAY_MS hook, which a release build does not
 * have (`worker.rs`, `cfg(debug_assertions)`), so a release-build run (PARITY_RUST_PROFILE=release) skips them.
 */
const RELEASE = process.env.PARITY_RUST_PROFILE === "release" || /\/release\//.test(process.env.RUST_SERVER_BIN ?? "");
const debugOnly = it.skipIf(RELEASE);
if (RELEASE && !NODE) console.log("apply-process.test.ts: the three kill tests are debug-only (YJS_TEST_APPLY_DELAY_MS, D-091.3): skipped on the release build");
const DOC_RESET = { code: 1013, reason: "Document reset; reconnect" };
const TOO_COSTLY = { code: 1013, reason: "Update too costly to apply; reconnect" };
/** D-133: the sender of the frame that reset the document gets its own reason on Rust; Node sends it DOC_RESET. */
const SENDER_RESET = TARGET === "rust" ? { code: 1013, reason: "Update too costly to apply; document reset" } : DOC_RESET;
const SLOW_DOWN = { code: 1013, reason: "Too many costly changes; slow down" };
const COMPACTED = { code: 1013, reason: "Document compacted; reconnect" };
const BIG = "1000000000000000000";

interface Shapes {
  SERVER_CLIENT: number;
  mergePairs(n: number): { updates: Uint8Array[] };
}
const SHAPES_MODULE = join(REPO_ROOT, "apps/server/scripts/crdt-bench/shapes.ts");

let shapes: Shapes;
let attack: Uint8Array;
/** kill: every cost bound lifted, a 600 ms apply deadline and a 2 s apply delay on the attack, so it reaches the apply process and is killed. */
let kill: TestServer;
/** plain: the default bounds, so the attack is refused by its cost (max_new_structs). */
let plain: TestServer;
/** kill1: the kill server's limits with a single apply process, so every document shares it. */
let kill1: TestServer;
/** soft: a Soft ceiling of 20 structs and a 600 ms quiet moment. */
let soft: TestServer;
/** killLarge: the kill server's limits with a single small apply process and the default large_frame_ms (D-093.2), so the attack is applied, and killed, in LARGE. */
let killLarge: TestServer;
const dbs: Db[] = [];
const conns: WsConn[] = [];

beforeAll(async () => {
  if (NODE) return;
  shapes = (await import(/* @vite-ignore */ SHAPES_MODULE)) as Shapes;
  attack = shapes.mergePairs(150_002).updates[0];
  const lifted = [
    "max_new_structs",
    "max_new_ranges",
    "max_bytes_moved",
    "max_covered",
    "max_integration_steps",
    "max_merge_moves",
    "max_new_struct_clients",
    "process_capacity_ms",
  ].map((f) => `${f}=${BIG}`);
  const killLimits = [...lifted, "max_message_bytes=64000000", "apply_deadline=600", "reset_window=60000"].join(",");
  // EST-1: the attack's apply sleeps 2 s (frames of 100 kB or more only), past the 600 ms deadline.
  const delay = { YJS_TEST_APPLY_DELAY_MS: "2000:100000" };
  [kill, plain, soft, kill1, killLarge] = await Promise.all([
    startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_TEST_LIMITS: killLimits, ...delay } }),
    startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_TEST_LIMITS: "reset_window=60000" } }),
    startServer({
 realBudgets: true, // D-224: this file tests budgets.
      env: {
        YJS_SAVE_DEBOUNCE_MS: "100",
        YJS_TEST_LIMITS: "soft_structs=20,compact_quiet=600,compact_interval=600000",
      },
    }),
    // D-122: pin large_frame_ms far above the attack's prediction, so (D-093.2) its document stays on the
    // shared process and this server keeps testing the D-062.1 shared-process kill.
    startServer({
 realBudgets: true, // D-224: this file tests budgets.
      env: {
        YJS_TEST_LIMITS: `${killLimits},large_frame_ms=1000000000`,
        YJS_APPLY_WORKERS: "1",
        YJS_SAVE_DEBOUNCE_MS: "100",
        ...delay,
      },
    }),
    // D-122 (PERF-1 attempt 3): large_frame_ms at its default, so the attack frame (predicted far above it) moves its
    // document to the LARGE process, which the kill then takes down.
    startServer({ realBudgets: true /* D-224: this file tests budgets. */, env: { YJS_TEST_LIMITS: killLimits, YJS_APPLY_WORKERS: "1", YJS_SAVE_DEBOUNCE_MS: "100", ...delay } }),
  ]);
}, 120_000);

afterAll(async () => {
  for (const c of conns) c.terminate();
  for (const db of dbs) db.close();
  await stopAll();
});

function open(server: TestServer, projectId: string, cookie: string, file = "main.typ"): WsConn {
  const c = connect(server, projectId, file, { cookie });
  conns.push(c);
  return c;
}

/** A project of `files` owned by a new user, plus a new collaborator: their cookies. */
async function setup(server: TestServer, files: Record<string, string>) {
  const db = openDb(server);
  dbs.push(db);
  const owner = createUser(db, "Owner");
  const attacker = createUser(db, "Attacker");
  const projectId = createProject(server, db, owner, files);
  addCollaborator(db, projectId, attacker, "write");
  return { db, projectId, owner: await authCookie(owner), attacker: await authCookie(attacker) };
}

/** The attack's base: "Hello world" under the builders' server client, from an empty document. */
function attackBase(): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = shapes.SERVER_CLIENT;
  doc.getText("content").insert(0, "Hello world");
  return Y.encodeStateAsUpdate(doc);
}

/** Sends `text` typed at `at` on `doc` (kept in step) as one frame with `seq`. */
function typeFrame(conn: WsConn, doc: Y.Doc, at: number, text: string, seq: number): void {
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(at, text);
  conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq }));
}

/** The attacker installs the base, waits until it is applied, then sends `mergePairs(150_002)`. */
async function runAttack(server: TestServer, projectId: string, cookie: string, send = true): Promise<WsConn> {
  const a = open(server, projectId, cookie);
  await a.next("sync", { ms: 10_000 });
  a.sendRaw(updateFrame(attackBase(), { seq: 1 }));
  await until(async () => (await serverText(server, projectId, "main.typ", { cookie })).includes("Hello world"), "base installed", 10_000);
  if (send) a.sendRaw(updateFrame(attack, { seq: 2 }));
  return a;
}

/** The pids of the apply processes (children of the server listening on `server`'s port). */
function workerPids(server: TestServer): string[] {
  const run = (cmd: string, args: string[]) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8" }).split(/\s+/).filter(Boolean);
    } catch {
      return []; // pgrep and lsof exit 1 when nothing matches
    }
  };
  const [pid] = run("lsof", ["-nP", `-iTCP:${server.port}`, "-sTCP:LISTEN", "-t"]);
  return pid === undefined ? [] : run("pgrep", ["-P", pid, "-f", "collab-worker"]);
}

describe.skipIf(NODE)("the apply process (Rust only)", () => {
  debugOnly("kills mergePairs(150k + 2) installed on an empty file: every socket 1013, a new lineage, the sender in debt, the honest tab loses nothing", async () => {
    const p = await setup(kill, { "main.typ": "" });
    const honest = open(kill, p.projectId, p.owner);
    const first = await honest.next("sync", { ms: 10_000 });
    const hdoc = syncDoc(first);
    typeFrame(honest, hdoc, 0, "honest ", 1);
    await until(async () => (await serverText(kill, p.projectId, "main.typ", { cookie: p.owner })).includes("honest "), "honest edit applied", 10_000);

    const a = await runAttack(kill, p.projectId, p.attacker);
    expect(await a.closed).toEqual(SENDER_RESET);
    expect(await honest.closed).toEqual(DOC_RESET);

    // The killed frame was applied nowhere; the reset saved everything else.
    const again = open(kill, p.projectId, p.owner);
    const sync = await again.next("sync", { ms: 10_000 });
    expect(sync.lineage).toBeTruthy();
    expect(sync.lineage).not.toBe(first.lineage);
    const text = docText(syncDoc(sync));
    expect(text).toContain("honest ");
    expect(text).toContain("Hello world");
    expect(text).not.toMatch(/ab/);

    // A kill puts the sender's identity in debt: its next connect is refused after the upgrade.
    const back = open(kill, p.projectId, p.attacker);
    expect(await back.closed).toEqual(SLOW_DOWN);
  }, 120_000);

  debugOnly("a second costly frame within the reset window closes only its sender", async () => {
    const p = await setup(kill, { "main.typ": "" });
    const a = await runAttack(kill, p.projectId, p.attacker);
    expect(await a.closed).toEqual(SENDER_RESET);

    // Another writer repeats the attack on the new lineage within the window.
    const second = createUser(p.db, "Second");
    addCollaborator(p.db, p.projectId, second, "write");
    const honest = open(kill, p.projectId, p.owner);
    const hsync = await honest.next("sync", { ms: 10_000 });
    const hdoc = syncDoc(hsync);
    const b = await runAttack(kill, p.projectId, await authCookie(second));
    expect(await b.closed).toEqual(TOO_COSTLY);

    // The document was not reset: the honest tab stays open on the same lineage and keeps editing.
    typeFrame(honest, hdoc, 0, "still here ", 1);
    await until(async () => (await serverText(kill, p.projectId, "main.typ", { cookie: p.owner })).includes("still here "), "edit after the refusal", 10_000);
    const check = open(kill, p.projectId, p.owner);
    expect((await check.next("sync", { ms: 10_000 })).lineage).toBe(hsync.lineage);
    const closed = await Promise.race([honest.closed, new Promise<null>((r) => setTimeout(() => r(null), 100))]);
    expect(closed).toBeNull();
  }, 120_000);

  debugOnly("a tab on another document keeps editing through the kill", async () => {
    // One apply process (YJS_APPLY_WORKERS=1): the killed document and the other one share it, so
    // the kill takes the other document's mirror down with it (D-062.1).
    const p = await setup(kill1, { "main.typ": "", "other.typ": "" });
    const tab = open(kill1, p.projectId, p.owner, "other.typ");
    const tdoc = syncDoc(await tab.next("sync", { ms: 10_000 }));
    let seq = 0;
    let typed = "";
    const type = () => {
      seq++;
      const s = `${seq};`;
      typeFrame(tab, tdoc, typed.length, s, seq);
      typed += s;
    };
    type();
    await tab.next("saved", { ms: 10_000 });
    // The attacker's document is now in the same, only, apply process as the other document.
    const a = await runAttack(kill1, p.projectId, p.attacker, false);
    const before = workerPids(kill1);
    expect(before, "exactly one apply process holds both documents").toHaveLength(1);
    a.sendRaw(updateFrame(attack, { seq: 2 }));
    let attackClosed = false;
    void a.closed.then(() => (attackClosed = true));
    // Keep typing while the attack is in the apply process, and after the kill.
    while (!attackClosed && seq < 400) {
      type();
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(await a.closed).toEqual(SENDER_RESET);
    // The killed process was the one that held both documents; its replacement has another pid.
    await until(() => {
      const now = workerPids(kill1);
      return now.length >= 1 && !now.includes(before[0]);
    }, "the killed apply process is replaced", 10_000);
    const killedAt = seq;
    for (let i = 0; i < 20; i++) {
      type();
      await new Promise((r) => setTimeout(r, 30));
    }
    await until(
      async () => (await serverText(kill1, p.projectId, "other.typ", { cookie: p.owner })) === typed,
      "every edit on the other document applied",
      10_000,
    );
    // Every frame was acknowledged, in order, up to the last, and nothing closed the tab.
    await until(() => tab.messages.some((m) => m.type === "saved" && m.seq === seq), `saved seq ${seq}`, 10_000);
    const saved = tab.messages.filter((m) => m.type === "saved").map((m) => m.seq as number);
    expect(saved.at(-1)).toBe(seq);
    expect(saved, "saved seqs never go backwards").toEqual([...saved].sort((x, y) => x - y));
    expect(seq).toBeGreaterThanOrEqual(killedAt + 20);
    const closed = await Promise.race([tab.closed, new Promise<null>((r) => setTimeout(() => r(null), 100))]);
    expect(closed).toBeNull();
  }, 120_000);

  // D-122, D-093.2: an attack frame predicted above large_frame_ms is applied in the LARGE process, so its kill takes
  // down LARGE and not the small process holding the other document, whose tab keeps editing throughout. The next
  // attack (another identity, another project) gets a new LARGE process: the killed one was replaced.
  debugOnly("an attack frame on the LARGE process is killed and replaced while a tab on a small-process document keeps editing", async () => {
    const p = await setup(killLarge, { "main.typ": "", "other.typ": "" });
    const tab = open(killLarge, p.projectId, p.owner, "other.typ");
    const tdoc = syncDoc(await tab.next("sync", { ms: 10_000 }));
    let seq = 0;
    let typed = "";
    const type = () => {
      seq++;
      const s = `${seq};`;
      typeFrame(tab, tdoc, typed.length, s, seq);
      typed += s;
    };
    type();
    await tab.next("saved", { ms: 10_000 });
    // The tab's document is on the only small apply process; the attacker's base (a few bytes) joins it there.
    const a = await runAttack(killLarge, p.projectId, p.attacker, false);
    const small = workerPids(killLarge);
    expect(small, "one small apply process holds both documents").toHaveLength(1);

    /** Sends the attack on `conn`, typing and sampling the apply processes until the attack's socket closes. */
    const attackWhileTyping = async (conn: WsConn): Promise<Set<string>> => {
      conn.sendRaw(updateFrame(attack, { seq: 2 }));
      let closed = false;
      void conn.closed.then(() => (closed = true));
      const seen = new Set<string>();
      while (!closed && seq < 400) {
        type();
        for (const pid of workerPids(killLarge)) if (!small.includes(pid)) seen.add(pid);
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(await conn.closed).toEqual(SENDER_RESET);
      return seen;
    };

    const firstLarge = await attackWhileTyping(a);
    expect(firstLarge.size, "the attack ran in a LARGE process").toBeGreaterThan(0);
    // The kill took LARGE down and left the small process alone.
    await until(() => workerPids(killLarge).every((pid) => !firstLarge.has(pid)), "the LARGE process is killed", 10_000);
    expect(workerPids(killLarge)).toContain(small[0]);

    // Another identity's attack on another project: a new LARGE process runs it, and is killed in turn.
    const q = await setup(killLarge, { "main.typ": "" });
    const b = await runAttack(killLarge, q.projectId, q.attacker, false);
    expect(workerPids(killLarge), "the second attacker's base is on the same small process").toEqual(small);
    const secondLarge = await attackWhileTyping(b);
    expect(secondLarge.size, "a replacement LARGE process ran the second attack").toBeGreaterThan(0);
    expect([...secondLarge].some((pid) => firstLarge.has(pid)), "the replacement is a new process").toBe(false);
    expect(workerPids(killLarge)).toContain(small[0]);

    const killedAt = seq;
    for (let i = 0; i < 20; i++) {
      type();
      await new Promise((r) => setTimeout(r, 30));
    }
    await until(
      async () => (await serverText(killLarge, p.projectId, "other.typ", { cookie: p.owner })) === typed,
      "every edit on the other document applied",
      10_000,
    );
    // Every frame was acknowledged, in order, up to the last; nothing closed the tab, and its process was never replaced.
    await until(() => tab.messages.some((m) => m.type === "saved" && m.seq === seq), `saved seq ${seq}`, 10_000);
    const saved = tab.messages.filter((m) => m.type === "saved").map((m) => m.seq as number);
    expect(saved.at(-1)).toBe(seq);
    expect(saved, "saved seqs never go backwards").toEqual([...saved].sort((x, y) => x - y));
    expect(seq).toBeGreaterThanOrEqual(killedAt + 20);
    expect(workerPids(killLarge)).toContain(small[0]);
    const closed = await Promise.race([tab.closed, new Promise<null>((r) => setTimeout(() => r(null), 100))]);
    expect(closed).toBeNull();
  }, 120_000);

  it("accepts an honest restore after a reset", async () => {
    const p = await setup(plain, { "main.typ": "= Hello" });
    const honest = open(plain, p.projectId, p.owner);
    const first = await honest.next("sync", { ms: 10_000 });
    const hdoc = syncDoc(first);
    typeFrame(honest, hdoc, 0, "X", 1);
    await until(async () => (await serverText(plain, p.projectId, "main.typ", { cookie: p.owner })).startsWith("X"), "edit applied", 10_000);
    // An edit the tab has not sent yet when the document resets.
    hdoc.getText("content").insert(docText(hdoc).length, "Y");
    const mine = docText(hdoc);

    // Under the default bounds the attack is refused by its cost (its struct count), which resets the document.
    const a = await runAttack(plain, p.projectId, p.attacker);
    expect(await a.closed).toEqual(SENDER_RESET);
    expect(await honest.closed).toEqual(DOC_RESET);

    // The tab reconnects to the new lineage and restores its text with one replace (replaceText).
    const back = open(plain, p.projectId, p.owner);
    const sync = await back.next("sync", { ms: 10_000 });
    expect(sync.lineage).not.toBe(first.lineage);
    back.sendRaw(JSON.stringify(restoreOf(sync, mine, 2)));
    const restored = await back.next("restored", { ms: 10_000 });
    expect(restored.type).toBe("restored");
    expect(await serverText(plain, p.projectId, "main.typ", { cookie: p.owner })).toBe(mine);
    const closed = await Promise.race([back.closed, new Promise<null>((r) => setTimeout(() => r(null), 100))]);
    expect(closed).toBeNull();
  }, 120_000);

  it("compacts a document past SOFT only when it is quiet", async () => {
    const p = await setup(soft, { "main.typ": "= Hello" });
    const tab = open(soft, p.projectId, p.owner);
    const first = await tab.next("sync", { ms: 10_000 });
    const doc = syncDoc(first);
    // Each insert at 0 is its own struct: past 20 after the first 20 frames. Typing goes on for
    // 3 s past that, every 100 ms, so the document is never quiet for 600 ms.
    for (let seq = 1; seq <= 50; seq++) {
      typeFrame(tab, doc, 0, String.fromCharCode(97 + (seq % 26)), seq);
      await new Promise((r) => setTimeout(r, 100));
      const closed = await Promise.race([tab.closed, Promise.resolve(null)]);
      expect(closed, `closed while typing (frame ${seq})`).toBeNull();
    }
    const typed = docText(doc);
    // Then quiet: it saves, acknowledges, and compacts.
    expect(await tab.closed).toEqual(COMPACTED);
    const again = open(soft, p.projectId, p.owner);
    const sync: ServerMsg = await again.next("sync", { ms: 10_000 });
    expect(sync.lineage).not.toBe(first.lineage);
    expect(docText(syncDoc(sync))).toBe(typed);
    expect(Y.decodeUpdate(new Uint8Array(sync.data ?? [])).structs.length).toBe(1);
    // The compacted document is under SOFT: it stays open.
    await new Promise((r) => setTimeout(r, 1500));
    const closed = await Promise.race([again.closed, Promise.resolve(null)]);
    expect(closed).toBeNull();
  }, 120_000);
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
