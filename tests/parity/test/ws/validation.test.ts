// Rust-only socket tests of the validation, ownership and cost protections (plan §3.1-3.2, §3.5; WS-09).
// Node v2 has none of these, so the whole file is skipped for PARITY_TARGET=node. It translates the socket-level rows of
// Phase C's ws-cost.test.ts (perf/phase-c @ 5508129) onto v2 frames: refusals close 1008 (validation, ownership) or 1013
// (cost: D-051), and the small limits come from the Rust-only YJS_TEST_LIMITS hook (C8) instead of in-process seams.
// The server's document is installed over a socket by a "seeder" tab (the file starts empty), since the shapes of
// apps/server/scripts/crdt-bench/shapes.ts name the server's own client as 1,000,000.
import { afterAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { addCollaborator, createProject, createUser, openDb, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { connect, docText, syncDoc, until, updateFrame, type ServerMsg, type WsConn } from "../../src/ws.js";
import {
  chainInGap,
  deleteSplits,
  inFrameDeleteSplits,
  strItem,
  v1,
  type Built,
} from "../../../../apps/server/scripts/crdt-bench/shapes.js";

const FILE = "main.typ";
const RESET = "Document reset; reconnect";
const TOO_COSTLY = "Update too costly to apply; reconnect";
/** D-133: the sender of the frame that reset the document gets its own reason on Rust; Node sends it RESET. */
const SENDER_RESET = TARGET === "rust" ? "Update too costly to apply; document reset" : RESET;
const MALFORMED = "Update could not be read";
const NON_TEXT = "Update changes something other than the file's text";
const STRUCTURAL_LIMIT = "Update exceeds a structural limit";
const TOO_MANY_CLIENTS = "Update adds changes from too many clients";
const CLAIMS_EVICTED = "This tab used too many client ids; reload the page";
const OTHER_TAB = "Update contains another tab's changes";
const SLOW_DOWN = "Too many costly changes; slow down";

/** Budgets that never trip, long deadlines (a debug build is slow) and room for big frames: only the rule under test refuses. */
const BIG = [
  "session_capacity_ms=1000000000",
  "session_refill_ms=1000000000",
  "identity_capacity_ms=1000000000",
  "identity_refill_ms=1000000000",
  "process_capacity_ms=1000000000",
  "process_refill_ms=1000000000",
  "apply_deadline=120000",
  "job_deadline=120000",
  "max_message_bytes=134217728",
];

interface World {
  server: TestServer;
  db: Db;
  ownerId: string;
  cookie: string;
}

const conns: WsConn[] = [];
const dbs: Db[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function boot(limits: string[], env: Record<string, string> = {}): Promise<World> {
  const server = await startServer({
 realBudgets: true, // D-224: this file tests budgets.
    env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000", YJS_TEST_LIMITS: limits.join(","), ...env },
  });
  const db = openDb(server);
  dbs.push(db);
  const ownerId = createUser(db, "Owner");
  return { server, db, ownerId, cookie: await authCookie(ownerId) };
}

function project(w: World, files: Record<string, string> = { [FILE]: "" }): string {
  return createProject(w.server, w.db, w.ownerId, files);
}

function open(w: World, projectId: string, session: string, cookie = w.cookie): WsConn {
  const c = connect(w.server, projectId, FILE, { cookie, session });
  conns.push(c);
  return c;
}

/** Opens a socket and waits for its sync. */
async function opened(w: World, projectId: string, session: string): Promise<{ c: WsConn; sync: ServerMsg }> {
  const c = open(w, projectId, session);
  return { c, sync: await c.next("sync", { ms: 20_000 }) };
}

const savedUpTo = (c: WsConn, seq: number) => c.messages.some((m) => m.type === "saved" && (m.seq ?? 0) >= seq);
const send = (c: WsConn, u: Uint8Array, seq: number, base?: Uint8Array) =>
  c.sendRaw(updateFrame(u, { seq, base }));
const isOpen = (c: WsConn) => c.ws.readyState === 1;

afterAll(async () => {
  for (const c of conns) c.terminate();
  for (const d of dbs) d.close();
  await stopAll();
});

/** The text a fresh socket is synced to. */
async function textNow(w: World, projectId: string, cookie = w.cookie): Promise<{ text: string; lineage: string | undefined }> {
  const c = open(w, projectId, `tab-peek-${Math.random().toString(36).slice(2, 12)}`, cookie);
  const sync = await c.next("sync", { ms: 20_000 });
  c.terminate();
  return { text: docText(syncDoc(sync)), lineage: sync.lineage };
}

/** A project whose server document holds `b`'s base and prelude, installed by a connected seeder tab. */
async function seeded(w: World, b: Built): Promise<{ projectId: string; seeder: WsConn; lineage: string }> {
  const projectId = project(w);
  const { c: seeder, sync } = await opened(w, projectId, "tab-seed-0123456789");
  let seq = 0;
  send(seeder, Y.encodeStateAsUpdate(b.base), ++seq);
  for (const p of b.prelude) send(seeder, p, ++seq);
  await until(() => savedUpTo(seeder, seq), "the base is saved", 60_000);
  return { projectId, seeder, lineage: sync.lineage! };
}

/** A hand-built v1 frame of one root-level char under each of `clients`. */
const claimFrame = (clients: number[]) =>
  v1(clients.map((client) => ({ client, clock: 0, n: 1, write: (b) => strItem(b, null, null, "a") })));

/** The sender of `frame` is closed 1008 with `reason`, and nothing of it is acknowledged. */
async function refusedValid(w: World, frame: Uint8Array, reason: string): Promise<void> {
  const projectId = project(w);
  const { c } = await opened(w, projectId, "tab-bad-0123456789");
  send(c, frame, 1);
  expect(await c.closed).toEqual({ code: 1008, reason });
  expect(c.messages.filter((m) => m.type === "saved" && m.seq !== undefined)).toHaveLength(0);
}

describe.skipIf(TARGET !== "rust")("validation: 1008 with the reason (plan §3.1)", () => {
  const worldP = boot(BIG);

  it("a frame that cannot be read: garbage, a truncated frame, a zero-length delete range, empty content; limits are STRUCTURAL_LIMIT (D-205.2)", async () => {
    const w = await worldP;
    const good = claimFrame([41]);
    const gcOrSkip = (ref: number) =>
      v1([{ client: 42, clock: 0, n: 1, write: (b) => { b.u8(ref); b.uint(1); } }]);
    const frames: [string, Uint8Array, string][] = [
      ["garbage", new Uint8Array([255, 255, 255, 255, 255]), MALFORMED],
      ["truncated", good.slice(0, good.length - 2), MALFORMED],
      ["a zero-length delete range", v1([], [{ client: 43, ranges: [[0, 0]] }]), MALFORMED],
      ["unsorted delete ranges", v1([], [{ client: 43, ranges: [[5, 1], [2, 1]] }]), STRUCTURAL_LIMIT],
      ["overlapping delete ranges", v1([], [{ client: 43, ranges: [[2, 3], [3, 1]] }]), STRUCTURAL_LIMIT],
      ["a clock past 2^31", v1([], [{ client: 43, ranges: [[2 ** 31 - 1, 5]] }]), STRUCTURAL_LIMIT],
      ["a GC struct", gcOrSkip(0), STRUCTURAL_LIMIT],
      ["a Skip struct", gcOrSkip(10), STRUCTURAL_LIMIT],
      ["empty content", v1([{ client: 44, clock: 0, n: 1, write: (b) => strItem(b, null, null, "") }]), MALFORMED],
    ];
    for (const [label, frame, reason] of frames) {
      await refusedValid(w, frame, reason).catch((e) => {
        throw new Error(`${label}: ${(e as Error).message}`);
      });
    }
  }, 120_000);

  it("a frame that changes something other than the text: a map, another root, an embed, a format", async () => {
    const w = await worldP;
    const frameOf = (fn: (d: Y.Doc) => void) => {
      const d = new Y.Doc();
      d.clientID = 51;
      fn(d);
      return Y.encodeStateAsUpdate(d);
    };
    const frames: [string, Uint8Array][] = [
      ["a map entry", frameOf((d) => d.getMap("content").set("k", "v"))],
      ["a map in another root", frameOf((d) => d.getMap("m").set("k", "v"))],
      ["text in another root", frameOf((d) => d.getText("other").insert(0, "x"))],
      ["an embed", frameOf((d) => d.getText("content").insertEmbed(0, { a: 1 }))],
      ["a format", frameOf((d) => d.getText("content").insert(0, "x", { bold: true }))],
    ];
    for (const [label, frame] of frames) {
      await refusedValid(w, frame, NON_TEXT).catch((e) => {
        throw new Error(`${label}: ${(e as Error).message}`);
      });
    }
  }, 120_000);

  it("a frame with structs of more than 4 new clients is refused; 4 are accepted", async () => {
    const w = await worldP;
    await refusedValid(w, claimFrame([61, 62, 63, 64, 65]), TOO_MANY_CLIENTS);
    const projectId = project(w);
    const { c } = await opened(w, projectId, "tab-four-0123456789");
    send(c, claimFrame([71, 72, 73, 74]), 1);
    await until(() => savedUpTo(c, 1), "four clients saved", 10_000);
    expect(isOpen(c)).toBe(true);
  }, 60_000);
});

describe.skipIf(TARGET !== "rust")("ownership: client ids belong to the session that claimed them (D-050)", () => {
  const worldP = boot(BIG);

  it("another session's frame under a claimed client, or under the server's own client, is refused 1008", async () => {
    const w = await worldP;
    const projectId = project(w, { [FILE]: "Hello" });
    const { c: a, sync } = await opened(w, projectId, "tab-a-0123456789");
    const serverClient = [...syncDoc(sync).store.clients.keys()][0];
    // A claims client 31 and may extend it.
    send(a, claimFrame([31]), 1);
    send(a, v1([{ client: 31, clock: 1, n: 1, write: (b) => strItem(b, [31, 0], null, "b") }]), 2);
    await until(() => savedUpTo(a, 2), "A's own client saved", 10_000);
    // B may not write under it.
    const { c: b } = await opened(w, projectId, "tab-b-0123456789");
    send(b, v1([{ client: 31, clock: 2, n: 1, write: (x) => strItem(x, [31, 1], null, "c") }]), 1);
    expect(await b.closed).toEqual({ code: 1008, reason: OTHER_TAB });
    // Nor under a client the document already has and nobody claimed: the server's own.
    const { c: c3 } = await opened(w, projectId, "tab-c-0123456789");
    send(c3, v1([{ client: serverClient, clock: 5, n: 1, write: (x) => strItem(x, [serverClient, 4], null, "z") }]), 1);
    expect(await c3.closed).toEqual({ code: 1008, reason: OTHER_TAB });
    expect(isOpen(a)).toBe(true);
    expect((await textNow(w, projectId)).text).not.toContain("z");
  }, 60_000);

  it("two tabs' whole-state frames are accepted: what the document has is reduced away, never another tab's changes", async () => {
    const w = await worldP;
    const projectId = project(w, { [FILE]: "Hello world" });
    const { c: a, sync: sa } = await opened(w, projectId, "tab-a-0123456789");
    const { c: b, sync: sb } = await opened(w, projectId, "tab-b-0123456789");
    const da = syncDoc(sa);
    const db = syncDoc(sb);
    da.getText("content").insert(0, "A:");
    db.getText("content").insert(db.getText("content").length, ":B");
    send(a, Y.encodeStateAsUpdate(da), 1);
    send(b, Y.encodeStateAsUpdate(db), 1);
    await until(() => savedUpTo(a, 1) && savedUpTo(b, 1), "both whole-state frames saved", 10_000);
    // B hears A's edit; its next whole states carry A's structs, which the server has: nothing new, nothing refused.
    const relayed = await b.next("update", { ms: 5000 });
    Y.applyUpdate(db, new Uint8Array(relayed.data!));
    db.getText("content").insert(2, "!");
    send(b, Y.encodeStateAsUpdate(db), 2);
    send(b, Y.encodeStateAsUpdate(db), 3);
    await until(() => savedUpTo(b, 3), "B's later whole states saved", 10_000);
    expect(isOpen(a) && isOpen(b)).toBe(true);
    const text = (await textNow(w, projectId)).text;
    expect(text).toContain("A:");
    expect(text).toContain(":B");
    expect(text).toContain("!");
    expect(text).toBe(docText(db));
  }, 60_000);

  it("a session keeps 8 claims: the oldest is evicted, and still refused to everyone", async () => {
    const w = await worldP;
    const projectId = project(w);
    const { c: x } = await opened(w, projectId, "tab-x-0123456789");
    for (let k = 1; k <= 9; k++) send(x, claimFrame([100 + k]), k);
    await until(() => savedUpTo(x, 9), "nine claims saved", 10_000);
    // The newest 8 claims (clients 102..109) are still X's.
    send(x, v1([{ client: 109, clock: 1, n: 1, write: (b) => strItem(b, [109, 0], null, "b") }]), 10);
    send(x, v1([{ client: 102, clock: 1, n: 1, write: (b) => strItem(b, [102, 0], null, "b") }]), 11);
    await until(() => savedUpTo(x, 11), "X extends a kept claim", 10_000);
    // Client 101 was evicted: it stays in the document, so no session writes under it.
    const extend101 = v1([{ client: 101, clock: 1, n: 1, write: (b) => strItem(b, [101, 0], null, "b") }]);
    const { c: y } = await opened(w, projectId, "tab-y-0123456789");
    send(y, extend101, 1);
    expect(await y.closed).toEqual({ code: 1008, reason: OTHER_TAB });
    send(x, extend101, 12);
    expect(await x.closed).toEqual({ code: 1008, reason: CLAIMS_EVICTED });
  }, 60_000);
});

describe.skipIf(TARGET !== "rust")("C-D033: a reconnect diff on a document with more than 100k deleted ranges", () => {
  it("is accepted: the document's own deletes are reduced away before the count", async () => {
    const w = await boot([...BIG, "max_new_ranges=100000"]);
    const N = 240_000;
    const projectId = project(w, { [FILE]: "ab".repeat(N / 2) });
    const { c: a, sync } = await opened(w, projectId, "tab-a-0123456789");
    const [fileClient] = [...syncDoc(sync).store.clients.keys()];
    for (let k = 0; k < 3; k++) {
      const ranges: [number, number][] = [];
      for (let i = k * 40_000; i < (k + 1) * 40_000; i++) ranges.push([2 * i + 1, 1]);
      send(a, v1([], [{ client: fileClient, ranges }]), k + 1);
    }
    await until(() => savedUpTo(a, 3), "A's deletes saved", 60_000);
    expect(isOpen(a)).toBe(true);

    const { c: b, sync: sb } = await opened(w, projectId, "tab-b-0123456789");
    const bdoc = syncDoc(sb);
    const serverSv = Y.encodeStateVector(bdoc);
    b.terminate();
    await b.closed;
    bdoc.getText("content").insert(0, "x");
    const diff = Y.encodeStateAsUpdate(bdoc, serverSv);
    const b2 = open(w, projectId, "tab-b-0123456789");
    await b2.next("sync", { ms: 20_000 });
    send(b2, diff, 1);
    await until(() => savedUpTo(b2, 1), "B's diff saved", 20_000);
    expect(isOpen(b2)).toBe(true);
    expect((await textNow(w, projectId)).text.startsWith("x")).toBe(true);
  }, 120_000);
});

describe.skipIf(TARGET !== "rust")("cost refusals over a socket: D-051's reset, at most once per 10 s per document", () => {
  /** Counts over the limit, built without any base (a chain of items under a fresh client). */
  const tooMany = (client: number, n = 60) =>
    v1([{ client, clock: 0, n, write: (b) => { for (let i = 0; i < n; i++) strItem(b, i === 0 ? null : [client, i - 1], null, "a"); } }]);

  it("the first costly frame resets the document for every socket; the next within the window closes only its sender; past it, a reset again", async () => {
    const w = await boot([...BIG, "max_new_structs=50", "reset_window=3000"]);
    const projectId = project(w, { [FILE]: "Hello world" });
    const pair = async (n: number) => {
      const watcher = await opened(w, projectId, `tab-w${n}-0123456789`);
      const attacker = await opened(w, projectId, `tab-a${n}-0123456789`);
      return { watcher: watcher.c, attacker: attacker.c, sync: watcher.sync };
    };

    // 1. A frame over the counts: the sender and every other socket get 1013 "Document reset".
    const first = await pair(1);
    const t0 = Date.now();
    send(first.attacker, tooMany(7), 1);
    expect(await first.attacker.closed).toEqual({ code: 1013, reason: SENDER_RESET });
    expect(await first.watcher.closed).toEqual({ code: 1013, reason: RESET });
    expect(first.watcher.messages.filter((m) => m.type === "update")).toHaveLength(0);

    // The next open is a new lineage on the saved text.
    const second = await pair(2);
    expect(second.sync.lineage).not.toBe(first.sync.lineage);
    expect(docText(syncDoc(second.sync))).toBe("Hello world");

    // 2. Within the window: only the sender is closed, 1013 "Update too costly to apply".
    send(second.attacker, tooMany(8), 1);
    expect(await second.attacker.closed).toEqual({ code: 1013, reason: TOO_COSTLY });
    await sleep(300);
    expect(isOpen(second.watcher)).toBe(true);
    expect(second.watcher.messages.filter((m) => m.type === "update")).toHaveLength(0);

    // 3. Past the window the document is reset again by another account's first costly frame (D-074: the first
    // account's second strike started its cooldown).
    await sleep(Math.max(0, 3300 - (Date.now() - t0)));
    const other = createUser(w.db, "Other");
    addCollaborator(w.db, projectId, other, "write");
    const otherCookie = await authCookie(other);
    const third = open(w, projectId, "tab-a3-0123456789", otherCookie);
    await third.next("sync", { ms: 20_000 });
    send(third, tooMany(9), 1);
    expect(await third.closed).toEqual({ code: 1013, reason: SENDER_RESET });
    expect(await second.watcher.closed).toEqual({ code: 1013, reason: RESET });
    const peek = open(w, projectId, "tab-peek-0123456789", otherCookie);
    expect(docText(syncDoc(await peek.next("sync", { ms: 20_000 })))).toBe("Hello world");
    peek.terminate();
  }, 60_000);

  it("D-074: one account's second costly frame past the reset window closes only its sender, and its next connect is told to slow down", async () => {
    const w = await boot([...BIG, "max_new_structs=50", "reset_window=300"]);
    const projectId = project(w, { [FILE]: "Hello world" });
    const other = createUser(w.db, "Other");
    addCollaborator(w.db, projectId, other, "write");
    const otherCookie = await authCookie(other);

    // The first strike resets the document.
    const first = await opened(w, projectId, "tab-a1-0123456789");
    send(first.c, tooMany(7), 1);
    expect(await first.c.closed).toEqual({ code: 1013, reason: SENDER_RESET });

    // Past the reset window, the same account's second strike closes only its sender.
    await sleep(600);
    const watcher = open(w, projectId, "tab-w2-0123456789", otherCookie);
    await watcher.next("sync", { ms: 20_000 });
    const second = await opened(w, projectId, "tab-a2-0123456789");
    send(second.c, tooMany(8), 1);
    expect(await second.c.closed).toEqual({ code: 1013, reason: TOO_COSTLY });
    await sleep(300);
    expect(isOpen(watcher)).toBe(true);
    expect(watcher.messages.filter((m) => m.type === "update")).toHaveLength(0);

    // Its cooldown refuses its next writer socket at connect.
    const third = open(w, projectId, "tab-a3-0123456789");
    expect(await third.closed).toEqual({ code: 1013, reason: SLOW_DOWN });
    expect(third.messages.filter((m) => m.type === "sync")).toHaveLength(0);
  }, 60_000);

  it("a refused restore is refused and resets the document the same way", async () => {
    const w = await boot([...BIG, "max_new_ranges=20"]);
    const projectId = project(w, { [FILE]: "Hello world" });
    const watcher = await opened(w, projectId, "tab-w-0123456789");
    const attacker = await opened(w, projectId, "tab-a-0123456789");
    const ranges: [number, number][] = Array.from({ length: 30 }, (_, i) => [2 * i, 1]);
    const frame = v1([], [{ client: 5, ranges }]);
    send(attacker.c, frame, 1, Y.encodeStateVector(syncDoc(attacker.sync)));
    expect(await attacker.c.closed).toEqual({ code: 1013, reason: SENDER_RESET });
    expect(await watcher.c.closed).toEqual({ code: 1013, reason: RESET });
    expect((await textNow(w, projectId)).text).toBe("Hello world");
  }, 60_000);

  it("after a refused frame, the frames queued behind it are dropped unprocessed", async () => {
    const w = await boot([...BIG, "max_new_structs=50"]);
    const projectId = project(w, { [FILE]: "Hello world" });
    const { c, sync } = await opened(w, projectId, "tab-a-0123456789");
    const serverClient = [...syncDoc(sync).store.clients.keys()][0];
    const valid = v1([], [{ client: serverClient, ranges: [[0, 1]] }]);
    // One burst: costly frames and valid ones that would delete a character.
    for (let i = 0; i < 3; i++) send(c, tooMany(7 + i), 2 * i + 1);
    for (let i = 0; i < 3; i++) send(c, valid, 2 * i + 2);
    expect(await c.closed).toEqual({ code: 1013, reason: SENDER_RESET });
    await sleep(300);
    expect(c.messages.filter((m) => m.type === "saved" && m.seq !== undefined)).toHaveLength(0);
    expect((await textNow(w, projectId)).text).toBe("Hello world");
  }, 60_000);

  /**
   * `b`'s first update is refused: the sender and the watcher (the seeder) are closed 1013 "Document reset", nothing
   * was relayed, and the next open is a new lineage with the text as it was.
   */
  const refusedByEstimate = async (w: World, b: Built, label: string) => {
    const { projectId, seeder, lineage } = await seeded(w, b);
    const before = (await textNow(w, projectId)).text;
    const relayed = seeder.count("update");
    const attacker = await opened(w, projectId, "tab-a-0123456789");
    const t0 = Date.now();
    send(attacker.c, b.updates[0], 1);
    expect(await attacker.c.closed).toEqual({ code: 1013, reason: SENDER_RESET });
    expect(await seeder.closed).toEqual({ code: 1013, reason: RESET });
    console.log(`${label}: refused in ${Date.now() - t0} ms`);
    expect(seeder.count("update")).toBe(relayed);
    expect(attacker.c.messages.filter((m) => m.type === "saved" && m.seq !== undefined)).toHaveLength(0);
    const after = await textNow(w, projectId);
    expect(after.lineage).not.toBe(lineage);
    expect(after.text).toBe(before);
  };

  // D-082.2 (supersedes D-064's list-term row): on the chunked block list inFrameDeleteSplits(50k) is linear and
  // under every limit, so it is applied within the deadline (BIG raises it: the parity server is a debug build).
  it("inFrameDeleteSplits(50k) is under every limit: applied, saved and relayed", async () => {
    const w = await boot(BIG);
    const b = inFrameDeleteSplits(50_000);
    const { projectId, seeder } = await seeded(w, b);
    const relayed = seeder.count("update");
    const attacker = await opened(w, projectId, "tab-a-0123456789");
    const t0 = Date.now();
    send(attacker.c, b.updates[0], 1);
    const refused = attacker.c.closed.then((c) => {
      throw new Error(`inFrameDeleteSplits(50k) was refused: ${c.code} "${c.reason}"`);
    });
    refused.catch(() => {});
    await Promise.race([until(() => savedUpTo(attacker.c, 1), "inFrameDeleteSplits(50k) saved", 60_000), refused]);
    console.log(`in-frame delete splits N=50k: accepted and saved in ${Date.now() - t0} ms`);
    expect(isOpen(attacker.c)).toBe(true);
    expect(isOpen(seeder)).toBe(true);
    await until(() => seeder.count("update") > relayed, "the frame relayed", 10_000);
    expect((await textNow(w, projectId)).text).toBe("a".repeat(2 * 50_000 + 1));
  }, 120_000);

  // D-082.2: the list-term refusal moves to inFrameDeleteSplits(150k) (estimate 5.6e9 > max_bytes_moved 4.9e9).
  it("inFrameDeleteSplits(150k) is refused by bytes moved (the list term), with nothing relayed", async () => {
    const w = await boot(BIG);
    await refusedByEstimate(w, inFrameDeleteSplits(150_000), "in-frame delete splits N=150k");
  }, 120_000);

  it("chain-in-gap (5k) is refused by its integration steps", async () => {
    const w = await boot(BIG);
    await refusedByEstimate(w, chainInGap(5_000), "chain-in-gap N=5k");
  }, 120_000);
});

describe.skipIf(TARGET !== "rust")("D-066: deleteSplits is refused by count above the cap and accepted under it", () => {
  it("deleteSplits(500k) is refused by range count before any apply, with nothing relayed", async () => {
    // Default limits (max_new_ranges 250k), but room for the 4 MB frames.
    const w = await boot(["max_message_bytes=134217728"]);
    const b = deleteSplits(500_000);
    const { projectId, seeder, lineage } = await seeded(w, { base: b.base, prelude: [], updates: [] });
    const relayed = seeder.count("update");
    const attacker = await opened(w, projectId, "tab-a-0123456789");
    const t0 = Date.now();
    send(attacker.c, b.updates[0], 1);
    expect(await attacker.c.closed).toEqual({ code: 1013, reason: SENDER_RESET });
    expect(await seeder.closed).toEqual({ code: 1013, reason: RESET });
    console.log(`deleteSplits(500k): refused by count in ${Date.now() - t0} ms`);
    expect(seeder.count("update")).toBe(relayed);
    expect(attacker.c.messages.filter((m) => m.type === "saved" && m.seq !== undefined)).toHaveLength(0);
    // D-074: the refusal is a strike that leaves the sender's account in debt, so another account peeks.
    const peeker = createUser(w.db, "Peeker");
    addCollaborator(w.db, projectId, peeker, "write");
    const after = await textNow(w, projectId, await authCookie(peeker));
    expect(after.lineage).not.toBe(lineage);
    expect(after.text).toBe("a".repeat(1_000_010));
  }, 180_000);

  it("deleteSplits(100k) is under the count cap: applied, saved, every other char removed", async () => {
    // The parity server is a debug build, so the apply deadline is raised.
    const w = await boot(["max_message_bytes=134217728", "apply_deadline=10000"]);
    const b = deleteSplits(100_000);
    const { projectId, seeder } = await seeded(w, { base: b.base, prelude: [], updates: [] });
    const attacker = await opened(w, projectId, "tab-a-0123456789");
    const t0 = Date.now();
    send(attacker.c, b.updates[0], 1);
    const refused = attacker.c.closed.then((c) => {
      throw new Error(`deleteSplits(100k) was refused: ${c.code} "${c.reason}"`);
    });
    refused.catch(() => {});
    await Promise.race([until(() => savedUpTo(attacker.c, 1), "deleteSplits(100k) saved", 60_000), refused]);
    console.log(`deleteSplits(100k): accepted and saved in ${Date.now() - t0} ms`);
    expect(isOpen(attacker.c)).toBe(true);
    expect(isOpen(seeder)).toBe(true);
    await seeder.next("update", { ms: 5000 });
    expect((await textNow(w, projectId)).text).toBe("a".repeat(100_010));
  }, 180_000);
});
