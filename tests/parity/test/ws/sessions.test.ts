// Parity: sessions and save acknowledgements (plan §1 H6, S1, S3, C7, L5). Ports the raw-socket parts of
// apps/server/test/ws-reconnect.test.ts:834-997 ("sessions") and ws-review.test.ts:286-341 ("diskHash") and
// :533-561 ("applied seqs"). The savedSeqs limits that need a hook are in UNIT_ONLY.md.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createGuest,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import { restart } from "../../src/web-client.js";
import { connect, docText, settle, syncDoc, textHash, until, updateFrame, type ConnectOptions, type WsConn } from "../../src/ws.js";

const GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILE = "main.typ";
const INITIAL = "Hello world";

// srv: saves 200 ms after a change, drops a document 300 ms after its last socket closes.
// keep: the same save, documents kept for 60 s.
// timer: saves 1000 ms after a change, documents kept.
let srv: TestServer;
let keep: TestServer;
let timer: TestServer;
const dbs = new Map<TestServer, Db>();
const conns: WsConn[] = [];

beforeAll(async () => {
  [srv, keep, timer] = await Promise.all([
    startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "300" } }),
    startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" } }),
    startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "1000", YJS_GC_MS: "60000" } }),
  ]);
}, 90_000);

afterAll(async () => {
  for (const c of conns) c.terminate();
  for (const d of dbs.values()) d.close();
  await stopAll();
});

function dbOf(server: TestServer): Db {
  let d = dbs.get(server);
  if (!d) {
    d = openDb(server);
    dbs.set(server, d);
  }
  return d;
}

/** The owner's cookie of each project `owned` made: the default credentials of `open`, like ws-reconnect's openRaw. */
const ownerCookies = new Map<string, string>();

function open(server: TestServer, projectId: string, opts: ConnectOptions = {}, file = FILE): WsConn {
  const withDefault =
    opts.cookie === undefined && opts.shareToken === undefined ? { ...opts, cookie: ownerCookies.get(projectId) } : opts;
  const c = connect(server, projectId, file, withDefault);
  conns.push(c);
  return c;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A real user who owns a project with `files`, and the cookie. */
async function owned(
  server: TestServer,
  files: Record<string, string> = { [FILE]: INITIAL },
): Promise<{ ownerId: string; cookie: string; projectId: string }> {
  const db = dbOf(server);
  const ownerId = createUser(db, "Owner");
  const cookie = await authCookie(ownerId);
  const projectId = createProject(server, db, ownerId, files);
  ownerCookies.set(projectId, cookie);
  return { ownerId, cookie, projectId };
}

function disk(server: TestServer, projectId: string, file = FILE): string | null {
  try {
    return readFileSync(join(projectDir(server, projectId), file), "utf8");
  } catch {
    return null;
  }
}

const noop = () => Y.encodeStateAsUpdate(new Y.Doc());

/** Sends `session`'s change `seq` (a no-op update) and waits for its acknowledgement. */
async function ack(
  server: TestServer,
  projectId: string,
  session: string,
  seq: number,
  opts: ConnectOptions = {},
  file = FILE,
): Promise<void> {
  const raw = open(server, projectId, { ...opts, session }, file);
  try {
    await raw.next("sync", { ms: 5000 });
    raw.sendRaw(updateFrame(noop(), { seq }));
    expect((await raw.next("saved", { ms: 5000 })).seq).toBe(seq);
  } finally {
    raw.terminate();
  }
}

/** The savedSeq a new socket for `session` is told in its sync. */
async function savedSeqFor(
  server: TestServer,
  projectId: string,
  session: string | undefined,
  opts: ConnectOptions = {},
  file = FILE,
): Promise<unknown> {
  const raw = open(server, projectId, { ...opts, session }, file);
  try {
    return (await raw.next("sync", { ms: 5000 })).savedSeq;
  } finally {
    raw.terminate();
  }
}

describe("sessions (ws-reconnect.test.ts)", () => {
  it("a socket's acknowledged changes are told to the next socket of the same session", async () => {
    const { projectId } = await owned(srv);
    await ack(srv, projectId, "tab-one-0123456789", 7);
    expect(await savedSeqFor(srv, projectId, "tab-one-0123456789")).toBe(7);
    expect(await savedSeqFor(srv, projectId, "tab-two-0123456789")).toBeUndefined();
    expect(await savedSeqFor(srv, projectId, undefined)).toBeUndefined();
  });

  it("is kept after the server drops the document, and lost on a restart", async () => {
    const { projectId } = await owned(srv);
    await ack(srv, projectId, "tab-one-0123456789", 7);
    const first = open(srv, projectId, { session: "tab-probe-012345" });
    const lineage = (await first.next("sync")).lineage;
    first.terminate();
    // Dropped 300 ms after the last close: a new socket gets a new lineage.
    await sleep(1500);
    const probe = open(srv, projectId, { session: "tab-probe-012345" });
    expect((await probe.next("sync")).lineage).not.toBe(lineage);
    probe.terminate();
    expect(await savedSeqFor(srv, projectId, "tab-one-0123456789")).toBe(7);

    srv = await restart(srv);
    expect(await savedSeqFor(srv, projectId, "tab-one-0123456789")).toBeUndefined();
    dbs.get(srv)?.close();
    dbs.delete(srv);
  });

  it.each([
    ["too short", "abc"],
    ["seven characters", "abcdefg"],
    ["not an id", "bad session!"],
    ["too long", "x".repeat(65)],
    ["a dot", "tab.one.0123456"],
  ])("a session that is %s is replaced by one the server makes up (H6)", async (_label, session) => {
    const { projectId } = await owned(keep);
    await ack(keep, projectId, session, 3);
    expect(await savedSeqFor(keep, projectId, session)).toBeUndefined();
  });

  it.each([
    ["eight characters", "abcdefgh"],
    ["64 characters", "x".repeat(64)],
    ["hyphens and underscores", "a-b_c-d_e"],
    ["digits", "01234567"],
  ])("a session of %s is kept (H6)", async (_label, session) => {
    const { projectId } = await owned(keep);
    await ack(keep, projectId, session, 3);
    expect(await savedSeqFor(keep, projectId, session)).toBe(3);
  });

  it("a session id is per user: another user sending it does not change what the first is told", async () => {
    const { projectId, cookie } = await owned(keep);
    const db = dbOf(keep);
    const writer = createUser(db, "Writer");
    addCollaborator(db, projectId, writer, "write");
    const writerCookie = await authCookie(writer);
    await ack(keep, projectId, "same-session-id", 7, { cookie });
    await ack(keep, projectId, "same-session-id", 100, { cookie: writerCookie });

    expect(await savedSeqFor(keep, projectId, "same-session-id", { cookie })).toBe(7);
    expect(await savedSeqFor(keep, projectId, "same-session-id", { cookie: writerCookie })).toBe(100);
  });

  it("anonymous sockets share one namespace: a link visitor is told another visitor's seq for the same session id", async () => {
    const { projectId, ownerId, cookie } = await owned(keep);
    const link = createShareLink(dbOf(keep), projectId, ownerId, { permission: "write" });
    await ack(keep, projectId, "anon-session-01", 4, { shareToken: link });
    expect(await savedSeqFor(keep, projectId, "anon-session-01", { shareToken: link })).toBe(4);
    // A signed-in user with that id is another namespace.
    expect(await savedSeqFor(keep, projectId, "anon-session-01", { cookie })).toBeUndefined();
  });

  it("a session is per file", async () => {
    const { projectId, cookie } = await owned(keep, { [FILE]: INITIAL, "other.typ": "other" });
    await ack(keep, projectId, "tab-0123456789", 5, { cookie }, FILE);
    expect(await savedSeqFor(keep, projectId, "tab-0123456789", { cookie }, FILE)).toBe(5);
    expect(await savedSeqFor(keep, projectId, "tab-0123456789", { cookie }, "other.typ")).toBeUndefined();
  });

  it("a file that is not on disk is not acknowledged as saved until it is written", async () => {
    const { projectId, cookie } = await owned(keep);
    const raw = open(keep, projectId, { cookie, session: "new-file-tab" }, "new.typ");
    const sync = await raw.next("sync");
    expect(sync.missing).toBe(true);
    raw.sendRaw(updateFrame(noop(), { seq: 1 }));
    await expect(raw.next("saved", { ms: 500 })).rejects.toThrow("timeout");

    const doc = new Y.Doc();
    doc.getText("content").insert(0, "new");
    raw.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc), { seq: 2 }));
    expect((await raw.next("saved")).seq).toBe(2);
    expect(disk(keep, projectId, "new.typ")).toBe("new");
    raw.terminate();
  });

  it("remembers at most 100 sessions per file, forgetting the one saved longest ago", async () => {
    const { projectId } = await owned(keep);
    const session = (i: number) => `session-${String(i).padStart(3, "0")}`;
    for (let i = 0; i < 100; i++) await ack(keep, projectId, session(i), 1);
    await ack(keep, projectId, session(0), 2); // saved again: now the most recent
    await ack(keep, projectId, session(100), 1);

    expect(await savedSeqFor(keep, projectId, session(0))).toBe(2);
    expect(await savedSeqFor(keep, projectId, session(1))).toBeUndefined();
    expect(await savedSeqFor(keep, projectId, session(2))).toBe(1);
    expect(await savedSeqFor(keep, projectId, session(100))).toBe(1);
  }, 60_000);
});

describe("a save skipped over a guest cap (ws-reconnect.test.ts)", () => {
  it("is not acknowledged later as on disk", async () => {
    const db = dbOf(keep);
    const guest = createGuest(db);
    const cookie = await authCookie(guest);
    const atCap = "é".repeat(GUEST_MAX_FILE_BYTES / 2);
    const projectId = createProject(keep, db, guest, { [FILE]: atCap });

    // One more character: the save is skipped and the socket closed (1009).
    const first = open(keep, projectId, { session: "guest-tab-one", cookie });
    const doc = syncDoc(await first.next("sync", { ms: 15_000 }));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "y");
    const update = Y.encodeStateAsUpdate(doc, before);
    first.sendRaw(updateFrame(update, { seq: 1 }));
    expect((await first.closed).code).toBe(1009);

    // The document is still in memory, clean but not on disk: a resend of the same change must not be acknowledged.
    const second = open(keep, projectId, { session: "guest-tab-two", cookie });
    expect((await second.next("sync", { ms: 15_000 })).savedSeq).toBeUndefined();
    second.sendRaw(updateFrame(update, { seq: 1 }));
    await expect(second.next("saved", { ms: 500 })).rejects.toThrow("timeout");
    second.terminate();
    expect(await savedSeqFor(keep, projectId, "guest-tab-one", { cookie })).toBeUndefined();
    expect(disk(keep, projectId)).toBe(atCap);
  }, 60_000);
});

describe("C7: seq", () => {
  it("the applied seq is the highest so far, and the immediate acknowledgement carries the seq just sent", async () => {
    const { projectId } = await owned(keep);
    const raw = open(keep, projectId, { session: "tab-max-0123456" });
    await raw.next("sync");
    raw.sendRaw(updateFrame(noop(), { seq: 5 }));
    expect((await raw.next("saved", { ms: 3000 })).seq).toBe(5);
    const seen = raw.messages.length;
    raw.sendRaw(updateFrame(noop(), { seq: 3 }));
    expect((await raw.next("saved", { after: seen, ms: 3000 })).seq).toBe(3);
    raw.terminate();
    expect(await savedSeqFor(keep, projectId, "tab-max-0123456")).toBe(5);
  });

  it("an update without a numeric seq is not acknowledged", async () => {
    const { projectId } = await owned(keep);
    const raw = open(keep, projectId, { session: "tab-noseq-01234" });
    await raw.next("sync");
    raw.sendRaw(updateFrame(noop()));
    raw.sendRaw(JSON.stringify({ type: "update", data: Array.from(noop()), seq: "9" }));
    await expect(raw.next("saved", { ms: 500 })).rejects.toThrow("timeout");
    raw.terminate();
  });

  it("an edit's seq is acknowledged by the save, not at once", async () => {
    const { projectId } = await owned(timer);
    const raw = open(timer, projectId, { session: "tab-edit-012345" });
    const doc = syncDoc(await raw.next("sync"));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(11, "!");
    const sentAt = Date.now();
    raw.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    const saved = await raw.next("saved", { ms: 5000 });
    expect(saved.seq).toBe(1);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(700); // 1000 ms debounce
    expect(disk(timer, projectId)).toBe("Hello world!");
    raw.terminate();
  });

  it("an update that changes nothing, while the document is dirty, waits for the save", async () => {
    const { projectId } = await owned(timer);
    const raw = open(timer, projectId, { session: "tab-dirty-01234" });
    const doc = syncDoc(await raw.next("sync"));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "A");
    raw.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    raw.sendRaw(updateFrame(noop(), { seq: 2 }));
    await sleep(300);
    expect(raw.count("saved")).toBe(0);
    const saved = await raw.next("saved", { ms: 5000 });
    expect(saved.seq).toBe(2);
    raw.terminate();
  });
});

describe("S3: diskHash and saved (ws-review.test.ts)", () => {
  it("a sync carries the hash of the file's text, and none for a file not on disk", async () => {
    const { projectId, cookie } = await owned(keep);
    const onDisk = open(keep, projectId, { cookie });
    expect((await onDisk.next("sync")).diskHash).toBe(textHash(INITIAL));

    const missing = open(keep, projectId, { cookie }, "new.typ");
    const sync = await missing.next("sync");
    expect(sync.missing).toBe(true);
    expect(sync).not.toHaveProperty("diskHash");
  });

  it("after a save, every open socket gets `saved` with the new hash; the seq only for its own session", async () => {
    const { projectId, ownerId } = await owned(keep);
    const readLink = createShareLink(dbOf(keep), projectId, ownerId, { permission: "read" });
    const writer = open(keep, projectId, { session: "tab-writer-0123" });
    const idle = open(keep, projectId, { session: "tab-idle-012345" });
    const noSession = open(keep, projectId);
    const viewer = open(keep, projectId, { shareToken: readLink });
    const sync = await writer.next("sync");
    await Promise.all([idle, noSession, viewer].map((s) => s.next("sync")));

    const doc = syncDoc(sync);
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(11, "!");
    writer.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    await until(() => disk(keep, projectId) === "Hello world!", "saved");
    const saved = { type: "saved", lineage: sync.lineage, diskHash: textHash("Hello world!") };
    expect(await writer.next("saved")).toEqual({ ...saved, seq: 1 });
    for (const socket of [idle, noSession, viewer]) expect(await socket.next("saved")).toEqual(saved);

    // A later socket's sync carries the new hash.
    const later = open(keep, projectId);
    expect((await later.next("sync")).diskHash).toBe(textHash("Hello world!"));
  });

  it("a file not on disk gets its hash with its first save", async () => {
    const { projectId, cookie } = await owned(keep);
    const raw = open(keep, projectId, { cookie, session: "tab-new-0123456" }, "new.typ");
    const sync = await raw.next("sync");
    const doc = syncDoc(sync);
    doc.getText("content").insert(0, "new");
    raw.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc), { seq: 1 }));
    expect(await raw.next("saved")).toEqual({
      type: "saved",
      lineage: sync.lineage,
      diskHash: textHash("new"),
      seq: 1,
    });
    expect(disk(keep, projectId, "new.typ")).toBe("new");
  });

  it("D-203: a writer's update with a seq is answered by `applied` before `saved` on Rust, never on Node", async () => {
    const { projectId } = await owned(keep);
    const raw = open(keep, projectId, { session: "tab-applied-01234" });
    const sync = await raw.next("sync");
    expect(sync.ackApplied).toBe(TARGET === "rust" ? true : undefined);
    const doc = syncDoc(sync);
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "A");
    const from = raw.messages.length;
    raw.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 5 }));
    const saved = await raw.next("saved", { after: from, ms: 5000 });
    expect(saved.seq).toBe(5);
    const types = raw.messages.slice(from).map((m) => m.type);
    if (TARGET === "rust") {
      expect(types.indexOf("applied")).toBeGreaterThanOrEqual(0);
      expect(types.indexOf("applied")).toBeLessThan(types.indexOf("saved"));
      expect(raw.messages.slice(from).find((m) => m.type === "applied")?.seq).toBe(5);
    } else {
      expect(types).not.toContain("applied");
    }
    raw.terminate();
  });

  it("an acknowledgement at once (an update that changes nothing) carries the hash", async () => {
    const { projectId } = await owned(keep);
    const raw = open(keep, projectId, { session: "tab-noop-012345" });
    const sync = await raw.next("sync");
    raw.sendRaw(updateFrame(noop(), { seq: 4 }));
    expect(await raw.next("saved")).toEqual({
      type: "saved",
      lineage: sync.lineage,
      diskHash: textHash(INITIAL),
      seq: 4,
    });
  });

  it("a read-only socket gets `saved` after another socket's save, and its sync says readOnly", async () => {
    const { projectId, ownerId, cookie } = await owned(keep);
    const readLink = createShareLink(dbOf(keep), projectId, ownerId, { permission: "read" });
    const viewer = open(keep, projectId, { shareToken: readLink });
    expect((await viewer.next("sync")).readOnly).toBe(true);
    const writer = open(keep, projectId, { cookie });
    const doc = syncDoc(await writer.next("sync"));
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, ">");
    writer.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
    expect((await viewer.next("saved", { ms: 5000 })).diskHash).toBe(textHash(">Hello world"));
    expect(docText(doc)).toBe(">Hello world");
  });
});

describe("applied seqs (ws-review.test.ts:533)", () => {
  it("a session whose socket closed is dropped by the next save, and its saved seq still reported", async () => {
    const { projectId } = await owned(timer);
    const a = open(timer, projectId, { session: "tab-a-012345678" });
    const b = open(timer, projectId, { session: "tab-b-012345678" });
    const doc = syncDoc(await a.next("sync"));
    await b.next("sync");
    b.sendRaw(updateFrame(noop(), { seq: 1 }));
    await b.next("saved"); // acknowledged at once: the document is clean
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(0, "A");
    a.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq: 1 }));
    await b.next("update"); // the server has applied A's edit
    a.terminate();
    await sleep(100);

    // Closed, but its edit is not saved yet: not on disk, so not told to a new socket.
    expect(disk(timer, projectId)).toBe(INITIAL);
    expect(await savedSeqFor(timer, projectId, "tab-a-012345678")).toBeUndefined();

    await until(() => disk(timer, projectId) === "AHello world", "saved", 8000);
    await settle(() => false, 100);
    const again = open(timer, projectId, { session: "tab-a-012345678" });
    expect((await again.next("sync")).savedSeq).toBe(1);
  });
});
