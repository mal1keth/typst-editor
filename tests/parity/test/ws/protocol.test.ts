// Protocol v2 of /ws/yjs over bare sockets (plan §1 rows C1-C9, S2, S4, L6): restores and
// their history, limits on full syncs, malformed and incomplete updates, the awareness relay,
// what is broadcast, the restore budget, and the flush before a GitHub push.
// Ports apps/server/test/ws-review.test.ts:342-532 and :592-end (same describe/it names), plus
// Phase C's ws-security "restore base" (M4) and ws-cost's read-only frames (plan §8.1 WS-07).
// Node's in-process seams are replaced by env at server start (D-055): YJS_RESTORE_WINDOW_MS,
// YJS_SYNC_BUFFER_BYTES, YJS_SAVE_DEBOUNCE_MS, YJS_GC_MS. Each test starts its own server.
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { startGithubMock, type GithubMock } from "../../src/github-mock.js";
import { request } from "../../src/http.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import {
  connect,
  docText,
  syncDoc,
  textHash as hash,
  until,
  type ConnectOptions,
  type ServerMsg,
  type WsConn,
} from "../../src/ws.js";
import { FakeGithub } from "../github/fake-github.js";

const FILE = "main.typ";
const INITIAL = "Hello world";
/** Saves 200 ms after an edit; nothing is dropped from memory during a test. */
const FAST_SAVE = { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" };
/** Long enough that nothing is saved or dropped during a test. */
const SLOW = { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "60000" };
const RESTORE_SUMMARY = "Offline edits restored over newer text";
const TOO_MANY_RESTORES_REASON = "Too many restores; reconnect";
const INCOMPLETE_UPDATE_REASON = "Update refers to changes the server does not have";
const MALFORMED_UPDATE_REASON = "Update could not be read";
const SEND_BUFFER_FULL_REASON = "Too much data waiting to be sent; reconnect";
const OPEN = 1;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── The server ────────────────────────────────────────────────────────

interface Ctx {
  server: TestServer;
  db: Db;
  ownerId: string;
  ownerCookie: string;
}
const started: Ctx[] = [];
const sockets: WsConn[] = [];

async function start(env: Record<string, string>): Promise<Ctx> {
  const server = await startServer({ env });
  const db = openDb(server);
  const ownerId = createUser(db, "Owner");
  const ctx = { server, db, ownerId, ownerCookie: await authCookie(ownerId) };
  started.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const c of started.splice(0)) {
    c.db.close();
    await c.server.stop();
  }
});

afterAll(async () => {
  await stopAll();
});

const project = (r: Ctx, files: Record<string, string> = { [FILE]: INITIAL }) =>
  createProject(r.server, r.db, r.ownerId, files);

const disk = async (r: Ctx, projectId: string, file = FILE): Promise<string | null> => {
  try {
    return await readFile(join(projectDir(r.server, projectId), file), "utf8");
  } catch {
    return null;
  }
};

/** Waits until the file holds `text`. */
async function untilDisk(r: Ctx, projectId: string, text: string, label: string, ms = 5000): Promise<void> {
  await until(async () => (await disk(r, projectId)) === text, label, ms);
}

// ── Bare sockets ──────────────────────────────────────────────────────

interface RawOptions {
  session?: string;
  /** The owner's by default; none with a share link. */
  cookie?: string;
  shareToken?: string;
  file?: string;
}

function openRaw(r: Ctx, projectId: string, opts: RawOptions = {}): WsConn {
  const o: ConnectOptions = {};
  if (opts.session !== undefined) o.session = opts.session;
  if (opts.shareToken !== undefined) o.shareToken = opts.shareToken;
  else o.cookie = opts.cookie ?? r.ownerCookie;
  const conn = connect(r.server, projectId, opts.file ?? FILE, o);
  sockets.push(conn);
  return conn;
}

const ofType = (raw: WsConn, type: string) => raw.messages.filter((m) => m.type === type);

/** The socket's `n`th message of `type` (1: its first), received or yet to come. */
async function nth(raw: WsConn, type: string, n = 1, ms = 5000): Promise<ServerMsg> {
  await until(() => ofType(raw, type).length >= n, `${type} #${n}`, ms);
  return ofType(raw, type)[n - 1];
}

const textOf = docText;
const docOf = syncDoc;

/** An `update` message for what `change` does to `doc` (which keeps the change). */
function edit(doc: Y.Doc, change: (text: Y.Text) => void, seq?: number) {
  const before = Y.encodeStateVector(doc);
  change(doc.getText("content"));
  return { type: "update", data: Array.from(Y.encodeStateAsUpdate(doc, before)), seq };
}

/**
 * A restore, as the web client sends it: `text` written over the sync's document with one
 * minimal replace (common prefix and suffix kept), based on that sync's state.
 */
function restore(sync: ServerMsg, text: string, extra: { seq?: number; ref?: string } = {}) {
  const doc = docOf(sync);
  const base = Y.encodeStateVector(doc);
  const ytext = doc.getText("content");
  const old = ytext.toString();
  let start = 0;
  while (start < old.length && start < text.length && old[start] === text[start]) start++;
  let end = 0;
  while (end < old.length - start && end < text.length - start && old.at(-1 - end) === text.at(-1 - end)) end++;
  ytext.delete(start, old.length - start - end);
  ytext.insert(start, text.slice(start, text.length - end));
  return { type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)), ...extra };
}

/** An empty update with a seq: changes nothing, so a clean document acknowledges it at once. */
function noop(seq: number) {
  return { type: "update", data: Array.from(Y.encodeStateAsUpdate(new Y.Doc())), seq };
}

/** Two changes by one client, the second after the first, and only the second sent. */
function sameClientGap(): { type: "update"; data: number[] } {
  const d = new Y.Doc();
  d.clientID = 555;
  d.getText("content").insert(0, "x");
  const svAfterU1 = Y.encodeStateVector(d);
  d.getText("content").insert(1, "y");
  return { type: "update", data: Array.from(Y.encodeStateAsUpdate(d, svAfterU1)) };
}

/** Only the struct of a client that refers to another client's, which was never sent. */
function missingOrigin(): { type: "update"; data: number[] } {
  const x = new Y.Doc();
  x.clientID = 1001;
  x.getText("content").insert(0, "a");
  const y = new Y.Doc();
  y.clientID = 1002;
  Y.applyUpdate(y, Y.encodeStateAsUpdate(x));
  y.getText("content").insert(1, "b");
  return { type: "update", data: Array.from(Y.encodeStateAsUpdate(y, Y.encodeStateVector(x))) };
}

/** An update from a third client that integrates on any document. */
function integrableInsert(text: string): number[] {
  const z = new Y.Doc();
  z.clientID = 777;
  z.getText("content").insert(0, text);
  return Array.from(Y.encodeStateAsUpdate(z));
}

// ── History ───────────────────────────────────────────────────────────

interface Entry {
  userId: string | null;
  source: string;
  summary: string | null;
  groupId: string;
  diff: string | null;
}

function historyOf(r: Ctx, projectId: string): Entry[] {
  const rows = r.db
    .prepare(
      "SELECT h.user_id AS userId, h.source, h.summary, h.group_id AS groupId, " +
        "(SELECT f.unified_diff FROM edit_history_files f WHERE f.history_id = h.id) AS diff " +
        "FROM edit_history h WHERE h.project_id = ? ORDER BY h.created_at, h.rowid",
    )
    .all(projectId) as Entry[];
  return rows;
}

/** Entries whose files row is written too: Node inserts it in a second statement, so an entry can be read first. */
function historyWithFiles(r: Ctx, projectId: string): number {
  return (
    r.db
      .prepare(
        "SELECT count(DISTINCT h.id) AS n FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id WHERE h.project_id = ?",
      )
      .get(projectId) as { n: number }
  ).n;
}

/**
 * The text an entry's unified diff makes of `from` (jsdiff's applyPatch, which the parity
 * package does not depend on): each removed line must match, or this throws.
 */
function patched(from: string, entry: Entry): string {
  // Lines with their terminators, so a missing final newline survives.
  const old = from.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lines = (entry.diff ?? "").split("\n");
  const out: string[] = [];
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(lines[i]);
    if (!m) continue;
    const startLine = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    const until0 = count === 0 ? startLine : startLine - 1;
    while (pos < until0) out.push(old[pos++]);
    for (i++; i < lines.length && /^[ +-]/.test(lines[i]); i++) {
      const noEol = lines[i + 1]?.startsWith("\\") ?? false;
      const text = lines[i].slice(1) + (noEol ? "" : "\n");
      if (lines[i][0] === "+") out.push(text);
      else {
        if (old[pos] !== text) throw new Error(`patch does not apply at line ${pos + 1}`);
        if (lines[i][0] === " ") out.push(text);
        pos++;
      }
      if (noEol) i++;
    }
    i--;
  }
  while (pos < old.length) out.push(old[pos++]);
  return out.join("");
}

// ── I2: a restore that replaces text ──────────────────────────────────

describe("a restore that replaces text", () => {
  type Who = "owner" | "writer" | "anonymous";

  it.each<[string, Who, Who]>([
    ["the owner typed, the owner restores", "owner", "owner"],
    ["a write collaborator typed, an anonymous write-link visitor restores", "writer", "anonymous"],
    ["anonymous visitors typed and restore", "anonymous", "anonymous"],
    ["an anonymous visitor typed, the owner restores", "anonymous", "owner"],
  ])("is in history at once, after the typing it replaced (%s)", async (_label, typist, restorer) => {
    // No save runs; the GC's final save runs 50 ms after both sockets close.
    const r = await start({ YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "50" });
    const projectId = project(r);
    const writerId = createUser(r.db, "Writer");
    addCollaborator(r.db, projectId, writerId, "write");
    const writeLink = createShareLink(r.db, projectId, r.ownerId, { permission: "write" });
    const as = async (who: Who): Promise<RawOptions> =>
      who === "owner" ? {} : who === "writer" ? { cookie: await authCookie(writerId) } : { shareToken: writeLink };
    const userId = (who: Who) => (who === "owner" ? r.ownerId : who === "writer" ? writerId : null);

    // Someone types into the document; its save has not run.
    const t = openRaw(r, projectId, await as(typist));
    t.send(edit(docOf(await nth(t, "sync")), (text) => text.insert(0, "X"), 1));
    await nth(t, "applied"); // a tab that joins earlier may get the text without the X (D-217)
    // A tab whose last known disk text was INITIAL restores its own text over it.
    const back = openRaw(r, projectId, { ...(await as(restorer)), session: "tab-back-012345" });
    const sync = await nth(back, "sync");
    expect(textOf(docOf(sync))).toBe("XHello world");
    back.send(restore(sync, "Hello world!", { seq: 1, ref: hash(INITIAL) }));
    expect((await nth(back, "restored")).replaced).toBe(true);

    await until(() => historyOf(r, projectId).length === 2 && historyWithFiles(r, projectId) === 2, "two history entries");
    const entries = historyOf(r, projectId);
    const typed = entries.find((e) => e.summary === null)!;
    const restored = entries.find((e) => e.summary === RESTORE_SUMMARY)!;
    expect(typed).toMatchObject({ userId: userId(typist), source: "edit" });
    expect(patched(INITIAL, typed)).toBe("XHello world");
    expect(restored).toMatchObject({ userId: userId(restorer), source: "edit" });
    expect(patched("XHello world", restored)).toBe("Hello world!");
    expect(restored.groupId).not.toBe(typed.groupId);

    // The save (here the GC's final one) writes the restored text and records
    // nothing more: its diff starts from the restored text.
    t.terminate();
    back.terminate();
    await untilDisk(r, projectId, "Hello world!", "GC's final save");
    await sleep(200);
    expect(historyOf(r, projectId)).toHaveLength(2);
  });

  it("with no edits since the last save, only the restore is recorded", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const back = openRaw(r, projectId, { session: "tab-back-012345" });
    back.send(restore(await nth(back, "sync"), "Hello world!", { seq: 1 }));
    await nth(back, "restored");
    await until(() => historyOf(r, projectId).length === 1 && historyWithFiles(r, projectId) === 1, "one history entry");
    const [entry] = historyOf(r, projectId);
    expect(entry).toMatchObject({ userId: r.ownerId, summary: RESTORE_SUMMARY });
    expect(patched(INITIAL, entry)).toBe("Hello world!");
  });

  it("a restore that changes nothing records nothing, replaces nothing, and is acknowledged at once", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const back = openRaw(r, projectId, { session: "tab-back-012345" });
    const sync = await nth(back, "sync");
    back.send(restore(sync, INITIAL, { seq: 3 }));
    expect((await nth(back, "restored")).replaced).toBe(false);
    expect(await nth(back, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash(INITIAL), seq: 3 });
    await sleep(200);
    expect(historyOf(r, projectId)).toEqual([]);
  });

  it.each<[string, string, (sync: ServerMsg) => string | undefined, boolean]>([
    ["no ref", INITIAL, () => undefined, true],
    ["a ref to other text", INITIAL, () => hash("Older text"), true],
    ["a ref that is not a string", INITIAL, () => 7 as unknown as string, true],
    ["a ref to the server's text, from the sync", INITIAL, (sync) => sync.diskHash, false],
    ["a ref to the server's text, hashed here", INITIAL, () => hash(INITIAL), false],
    ["no ref, over empty text", "", () => undefined, false],
  ])("`replaced` with %s", async (_label, content, ref, replaced) => {
    const r = await start(SLOW);
    const projectId = project(r, { [FILE]: content });
    const back = openRaw(r, projectId, { session: "tab-back-012345" });
    const sync = await nth(back, "sync");
    back.send(restore(sync, "Hello world!", { seq: 1, ref: ref(sync) }));
    expect(await nth(back, "restored")).toEqual({ type: "restored", replaced });
  });
});

// ── I3: limits on full syncs ──────────────────────────────────────────

describe("refused restores", () => {
  /** A restore on an empty base: refused by any document with text. */
  const refused = { type: "update", base: [0], data: [] };

  it("a loop of refused restores is cut off with 1013 after 5 refused syncs", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const raw = openRaw(r, projectId);
    await nth(raw, "sync");
    for (let i = 0; i < 20; i++) raw.send(refused);

    expect(await raw.closed).toEqual({ code: 1013, reason: TOO_MANY_RESTORES_REASON });
    expect(ofType(raw, "sync")).toHaveLength(1 + 5);
  });

  it("counts refusals in a sliding window", async () => {
    // _setYjsLimitsForTests({ refusalWindowMs: 300 }) → YJS_RESTORE_WINDOW_MS (D-055).
    const r = await start({ ...SLOW, YJS_RESTORE_WINDOW_MS: "300" });
    const projectId = project(r);
    const raw = openRaw(r, projectId);
    await nth(raw, "sync");

    for (let i = 0; i < 5; i++) raw.send(refused);
    await nth(raw, "sync", 6);
    await sleep(400); // the first five leave the window
    for (let i = 0; i < 5; i++) raw.send(refused);
    await nth(raw, "sync", 11);
    expect(raw.ws.readyState).toBe(OPEN);

    raw.send(refused); // a sixth within the window
    expect(await raw.closed).toEqual({ code: 1013, reason: TOO_MANY_RESTORES_REASON });
    expect(ofType(raw, "sync")).toHaveLength(11);
  });

  it("a socket that does not read its syncs is closed with 1013 instead of queuing more", async () => {
    // Node's test raises the restore limit to 1000 (no env seam); here the file is 2 MiB, so
    // the first refused sync (about 8 MB of JSON) already fills the 64 KiB allowance and the
    // second restore is cut off by the buffer, well before the restore limit (5).
    const r = await start({ ...SLOW, YJS_SYNC_BUFFER_BYTES: String(64 * 1024) });
    const projectId = project(r, { [FILE]: "x".repeat(2 * 1024 * 1024) });
    const raw = openRaw(r, projectId);
    await nth(raw, "sync", 1, 15_000);

    // A client that stops reading fills the kernel's buffers, then the server's.
    raw.pause();
    const sent = 30;
    for (let i = 0; i < sent; i++) raw.send(refused);
    await sleep(500);
    raw.resume();

    expect(await raw.closed).toEqual({ code: 1013, reason: SEND_BUFFER_FULL_REASON });
    expect(ofType(raw, "sync").length).toBeLessThan(1 + sent);
  }, 30_000);
});

// ── M3: malformed and incomplete updates ──────────────────────────────

describe("updates the server cannot use", () => {
  it("an update whose data or base is not an array is ignored, and the socket keeps working", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const raw = openRaw(r, projectId, { session: "tab-bad-0123456" });
    const sync = await nth(raw, "sync");

    raw.send({ type: "update", data: 2, seq: 1 });
    raw.send({ type: "update", data: "ab", seq: 2 });
    raw.send({ type: "update", data: { length: 2 }, seq: 3 });
    raw.send({ type: "update", base: 1, data: [0, 0], seq: 4 });
    raw.send({ type: "update", base: "ab", data: [0, 0], seq: 5 });
    raw.send({ type: "update", base: null, data: [0, 0], seq: 6 });
    await sleep(300);
    expect(raw.messages.map((m) => m.type).filter((t) => t !== "presence")).toEqual(["sync"]);

    raw.send(noop(7));
    expect(await nth(raw, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash(INITIAL), seq: 7 });
    expect(raw.ws.readyState).toBe(OPEN);
  });

  it("an update with missing dependencies closes the socket with 1008 and is never acknowledged", async () => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    await nth(a, "sync");
    a.send({ ...sameClientGap(), seq: 2 });
    expect(await a.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(a, "saved")).toHaveLength(0);

    // Another tab's save is unaffected: it is acknowledged with its seq.
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    b.send(edit(docOf(await nth(b, "sync")), (t) => t.insert(11, "!"), 1));
    await untilDisk(r, projectId, "Hello world!", "B's edit saved");
    expect((await nth(b, "saved")).seq).toBe(1);
  });
});

// ── C1: frames that are not updates the server reads ──────────────────

describe("frames the server ignores", () => {
  it("malformed JSON, a non-object and an unknown type are ignored, and the socket keeps working", async () => {
    // Plan §1 C1 (ys:799-807, 912-914): parse errors and unknown types are swallowed.
    const r = await start(SLOW);
    const projectId = project(r);
    const raw = openRaw(r, projectId, { session: "tab-junk-012345" });
    const sync = await nth(raw, "sync");

    raw.sendRaw("{not json");
    raw.sendRaw("5");
    raw.sendRaw("null");
    raw.sendRaw("[]");
    raw.sendRaw('"update"');
    raw.send({ type: "hello", data: [0, 0], seq: 1 });
    raw.send({ data: [0, 0], seq: 2 });
    await sleep(300);
    expect(raw.messages.map((m) => m.type).filter((t) => t !== "presence")).toEqual(["sync"]);
    expect(raw.ws.readyState).toBe(OPEN);

    raw.send(noop(3));
    expect(await nth(raw, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash(INITIAL), seq: 3 });
  });

  it("a binary frame is read as JSON like a text frame", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const raw = openRaw(r, projectId, { session: "tab-bin-0123456" });
    const sync = await nth(raw, "sync");
    raw.sendRaw(Buffer.from(JSON.stringify(noop(5)), "utf8"));
    expect(await nth(raw, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash(INITIAL), seq: 5 });
  });

  it("a read-only socket's text frames are ignored: a malformed or long one causes no close", async () => {
    // Phase C ws-cost.test.ts:571 (read-only frames).
    const r = await start(SLOW);
    const projectId = project(r, { [FILE]: "x" });
    const reader = createUser(r.db, "Reader");
    addCollaborator(r.db, projectId, reader, "read");
    const raw = openRaw(r, projectId, { cookie: await authCookie(reader) });
    expect((await nth(raw, "sync")).readOnly).toBe(true);
    raw.sendRaw("{not json");
    raw.send({ type: "update" });
    raw.sendRaw("y".repeat(70 * 1024));
    await sleep(300);
    expect(raw.ws.readyState).toBe(OPEN);
    raw.ws.close();
  });
});

// ── C4: the restore's base ────────────────────────────────────────────

describe("restore base", () => {
  async function restoreSetup() {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    const sync = await nth(w, "sync");
    return { r, projectId, w, sync, doc: docOf(sync) };
  }

  it("M4: an oversized non-matching base is a refused restore (a new sync, no close)", async () => {
    // Phase C ws-security.test.ts:611.
    const { w, doc } = await restoreSetup();
    const u = edit(doc, (t) => t.insert(11, "!"), 1);
    w.send({ ...u, base: Array.from(new Uint8Array(100_000).fill(7)) });
    await nth(w, "sync", 2);
    expect(ofType(w, "restored")).toHaveLength(0);
    expect(w.ws.readyState).toBe(OPEN);
  });

  it("M4: a matching base is accepted", async () => {
    // Phase C ws-security.test.ts:620.
    const { r, projectId, w, doc } = await restoreSetup();
    const base = Y.encodeStateVector(doc);
    const u = edit(doc, (t) => t.insert(11, "!"), 1);
    w.send({ ...u, base: Array.from(base) });
    await nth(w, "restored");
    expect((await nth(w, "saved")).seq).toBe(1);
    expect(await disk(r, projectId)).toBe("Hello world!");
  });

  it("a base with an extra client at clock 0 does not match (a new sync)", async () => {
    // Plan §1 C4: the state vectors are compared as maps, and clock-0 entries count.
    const { w, sync, doc } = await restoreSetup();
    const sv = Y.decodeStateVector(Y.encodeStateVector(doc));
    sv.set(424242, 0);
    const base = Y.encodeStateVector(sv as unknown as Y.Doc);
    const u = edit(doc, (t) => t.insert(11, "!"), 1);
    w.send({ ...u, base: Array.from(base) });
    const again = await nth(w, "sync", 2);
    expect(again.lineage).toBe(sync.lineage);
    expect(textOf(docOf(again))).toBe(INITIAL);
    expect(ofType(w, "restored")).toHaveLength(0);
  });

  it("trailing bytes after a matching base are ignored: the restore is accepted", async () => {
    // Plan §1 C4: lib0 reads the count, then the pairs; what follows is not read.
    const { w, doc } = await restoreSetup();
    const base = [...Y.encodeStateVector(doc), 9, 9, 9];
    const u = edit(doc, (t) => t.insert(11, "!"), 1);
    w.send({ ...u, base });
    expect((await nth(w, "restored")).replaced).toBe(true); // no ref
    expect(ofType(w, "sync")).toHaveLength(1);
  });

  it("an undecodable base is ignored, but still counts as a restore", async () => {
    // Plan §1 C3, C4: the restore is counted before its base is read.
    const { w, sync, doc } = await restoreSetup();
    const u = edit(doc, (t) => t.insert(11, "!"), 1);
    for (let i = 0; i < 5; i++) w.send({ ...u, base: [5] });
    await sleep(300);
    expect(w.messages.map((m) => m.type).filter((t) => t !== "presence")).toEqual(["sync"]);
    expect(w.ws.readyState).toBe(OPEN);
    w.send(restore(sync, "Hello world?", { seq: 2 })); // a sixth restore, valid this time
    expect(await w.closed).toEqual({ code: 1013, reason: TOO_MANY_RESTORES_REASON });
    expect(ofType(w, "restored")).toHaveLength(0);
  });
});

// ── incomplete updates are refused at the door ─────────────────

describe("incomplete updates", () => {
  it("a same-client gap (only the second of two changes) closes the socket with 1008, unacknowledged", async () => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const raw = openRaw(r, projectId, { session: "tab-gap-0123456" });
    await nth(raw, "sync");
    raw.send({ ...sameClientGap(), seq: 1 });
    expect(await raw.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(raw, "saved")).toHaveLength(0);
  });

  it("a struct whose origin from another client is missing closes the socket with 1008", async () => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const raw = openRaw(r, projectId, { session: "tab-orig-012345" });
    await nth(raw, "sync");
    raw.send({ ...missingOrigin(), seq: 1 });
    expect(await raw.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(raw, "saved")).toHaveLength(0);
  });

  it.each<[string, () => { type: "update"; data: number[] }]>([
    ["a same-client gap", sameClientGap],
    ["a missing cross-client origin", missingOrigin],
  ])("after %s, other sockets are unaffected and restores still work", async (_label, poison) => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const bad = openRaw(r, projectId, { session: "tab-bad-0123456" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(bad, "sync"), nth(b, "sync")]);

    bad.send({ ...poison(), seq: 1 });
    expect((await bad.closed).code).toBe(1008);
    await sleep(300);
    expect(ofType(b, "update")).toHaveLength(0);

    // An honest update is acknowledged with its seq.
    b.send(edit(docOf(ofType(b, "sync")[0]), (t) => t.insert(11, "!"), 1));
    await untilDisk(r, projectId, "Hello world!", "B's edit saved");
    expect((await nth(b, "saved")).seq).toBe(1);

    // A restore on a fresh sync is accepted, not answered with another sync.
    const c = openRaw(r, projectId, { session: "tab-c-012345678" });
    const sync = await nth(c, "sync");
    const doc = docOf(sync);
    const base = Y.encodeStateVectorFromUpdate(new Uint8Array(sync.data!));
    const ytext = doc.getText("content");
    ytext.delete(0, ytext.length);
    ytext.insert(0, "Restored");
    c.send({ type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)), seq: 1 });
    expect((await nth(c, "restored")).replaced).toBeDefined();
    expect(ofType(c, "sync")).toHaveLength(1);
  });

  it("a partly integrable update: the sender is closed, and others get only what integrated", async () => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const bad = openRaw(r, projectId, { session: "tab-bad-0123456" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(bad, "sync"), nth(b, "sync")]);
    const bDoc = docOf(ofType(b, "sync")[0]);

    const merged = Y.mergeUpdates([new Uint8Array(integrableInsert("z")), new Uint8Array(sameClientGap().data)]);
    bad.send({ type: "update", data: Array.from(merged), seq: 1 });
    expect((await bad.closed).code).toBe(1008);
    await nth(b, "update");
    await sleep(300);
    expect(ofType(b, "update")).toHaveLength(1);

    Y.applyUpdate(bDoc, new Uint8Array(ofType(b, "update")[0].data!));
    expect(textOf(bDoc)).toContain("z");
    expect(textOf(bDoc).replace("z", "")).toBe(INITIAL);
  });
});

// ── an update that throws closes only its sender ───────────────

describe("updates that cannot be read", () => {
  it("an update cut short after its dependencies is refused; nobody else is blamed", async () => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [, bSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    const cut = sameClientGap().data.slice(0, -1);
    expect(() => Y.applyUpdate(new Y.Doc(), new Uint8Array(cut))).toThrow();

    a.send({ type: "update", data: cut, seq: 1 });
    expect(await a.closed).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });
    expect(ofType(a, "saved")).toHaveLength(0);

    // An honest update from a socket opened before it is acknowledged, not refused.
    b.send(edit(docOf(bSync), (t) => t.insert(11, "!"), 7));
    expect((await nth(b, "saved")).seq).toBe(7);
    expect(b.ws.readyState).toBe(OPEN);

    // A restore from a new socket is accepted.
    const c = openRaw(r, projectId, { session: "tab-c-012345678" });
    const cSync = await nth(c, "sync");
    const base = Y.encodeStateVectorFromUpdate(new Uint8Array(cSync.data!));
    expect(base.length).toBeGreaterThan(0);
    c.send(restore(cSync, "Hello again", { seq: 1 }));
    await nth(c, "restored");
    expect(c.ws.readyState).toBe(OPEN);

    // A socket that syncs afterwards and sends its full state is not poisoned.
    const d = openRaw(r, projectId, { session: "tab-d-012345678" });
    const dDoc = docOf(await nth(d, "sync"));
    d.send({ type: "update", data: Array.from(Y.encodeStateAsUpdate(dDoc)), seq: 3 });
    expect((await nth(d, "saved")).seq).toBe(3);
    expect(d.ws.readyState).toBe(OPEN);
  });

  it("garbage bytes close the sender with 1008; the server keeps serving others", async () => {
    const r = await start(FAST_SAVE);
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [, bSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    const garbage = [255, 255, 255, 255];
    expect(() => Y.applyUpdate(new Y.Doc(), new Uint8Array(garbage))).toThrow();
    a.send({ type: "update", data: garbage, seq: 1 });
    expect(await a.closed).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });

    b.send(edit(docOf(bSync), (t) => t.insert(11, "!"), 2));
    expect((await nth(b, "saved")).seq).toBe(2);
    expect(b.ws.readyState).toBe(OPEN);
  });
});

// ── awareness has the update relay's limits ────────────────────

describe("awareness relay", () => {
  const aware = { type: "awareness", data: [1, 2, 3] };

  it("a read-only socket's awareness is not relayed; a writer's is", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const readLink = createShareLink(r.db, projectId, r.ownerId, { permission: "read" });
    const viewer = openRaw(r, projectId, { shareToken: readLink });
    const writer = openRaw(r, projectId, { session: "tab-writer-0123" });
    const other = openRaw(r, projectId, { session: "tab-other-01234" });
    await Promise.all([viewer, writer, other].map((s) => nth(s, "sync")));

    viewer.send(aware);
    await sleep(300);
    expect(ofType(writer, "awareness")).toHaveLength(0);
    expect(ofType(other, "awareness")).toHaveLength(0);

    // D-501: the server says who sent it, whatever the sender claims.
    writer.send({ ...aware, from: -1, userId: "someone else", name: "Someone Else" });
    const relayed = { ...aware, from: expect.any(Number), userId: r.ownerId, name: "Owner" };
    expect(await nth(other, "awareness")).toEqual(relayed);
    expect(await nth(viewer, "awareness")).toEqual(relayed);
    expect(ofType(writer, "awareness")).toHaveLength(0);
  });

  it("a recipient that does not read is closed with 1013; the sender is not", async () => {
    const r = await start({ ...SLOW, YJS_SYNC_BUFFER_BYTES: String(64 * 1024) });
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    b.pause();
    // Each frame stays under 64 KiB (about 41 KB of JSON): Rust drops larger awareness frames, an
    // intentional difference that is not pinned (plan §1 C9, §4; D-056).
    const big = Array.from({ length: 20 * 1024 }, () => 7);
    for (let i = 0; i < 120; i++) a.send({ type: "awareness", data: big });
    // b reads again only once the server has handled every frame (a's frames are handled in
    // order, and a no-op on a clean document is acknowledged at once). A fixed pause is not
    // enough: the kernels hold the first few MB on Linux (macOS: under 1 MB), which a server
    // slower than Node (a debug build) has not filled by then, so b would read it all unclosed.
    a.send(noop(1));
    expect((await nth(a, "saved", 1, 20_000)).seq).toBe(1);
    b.resume();

    expect(await b.closed).toEqual({ code: 1013, reason: SEND_BUFFER_FULL_REASON });
    expect(a.ws.readyState).toBe(OPEN);
  }, 30_000);
});

describe.skipIf(TARGET === "node")("awareness limits (Rust only; plan §1 I10, D-078)", () => {
  const small = { type: "awareness", data: [1, 2, 3] };

  it("a 100 KiB awareness frame is not relayed and its sender stays open", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    a.send({ type: "awareness", data: Array.from({ length: 100 * 1024 }, () => 7) });
    // Frames are handled in order: once the small one is relayed, the big one has been dealt with.
    a.send(small);
    expect(await nth(b, "awareness")).toMatchObject(small);
    expect(ofType(b, "awareness")).toHaveLength(1);
    expect(a.ws.readyState).toBe(OPEN);
    expect(b.ws.readyState).toBe(OPEN);
  });

  it("past awareness_burst_bytes frames are not relayed (and the sender stays open)", async () => {
    const r = await start({ ...SLOW, YJS_TEST_LIMITS: "awareness_burst_bytes=100000,awareness_refill_bytes=0" });
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    const frame = { type: "awareness", data: Array.from({ length: 1000 }, () => 7) };
    for (let i = 0; i < 200; i++) a.send(frame);
    a.send(noop(1));
    expect((await nth(a, "saved", 1, 20_000)).seq).toBe(1);
    await sleep(500);
    const relayed = ofType(b, "awareness").length;
    expect(relayed).toBeGreaterThan(0);
    // Each frame is at least 1,000 bytes, so a 100,000-byte burst cannot carry more than 100.
    expect(relayed).toBeLessThanOrEqual(100);
    expect(a.ws.readyState).toBe(OPEN);
  }, 30_000);
});

// ── the broadcast is what integrated ───────────────────────────

describe("broadcasts", () => {
  it("relay what integrated, not the raw message; a repeated full state relays nothing", async () => {
    const big = "Hello world\n".repeat(850); // about 10 KB
    const r = await start(SLOW);
    const projectId = project(r, { [FILE]: big });
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [aSync, bSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);
    const aDoc = docOf(aSync);
    const bDoc = docOf(bSync);

    aDoc.getText("content").insert(5, "Q");
    const full = Array.from(Y.encodeStateAsUpdate(aDoc));
    a.send({ type: "update", data: full, seq: 1 });
    const relayed = await nth(b, "update");
    expect(relayed.data!.length).toBeLessThan(full.length / 2);
    Y.applyUpdate(bDoc, new Uint8Array(relayed.data!));
    expect(textOf(bDoc)).toBe(textOf(aDoc));

    a.send({ type: "update", data: full, seq: 2 });
    await sleep(300);
    expect(ofType(b, "update")).toHaveLength(1);
    expect(ofType(a, "update")).toHaveLength(0); // the sender gets no echo
  });

  it("a socket that does not read its broadcasts is closed with 1013; the sender is not", async () => {
    const r = await start({ ...SLOW, YJS_SYNC_BUFFER_BYTES: String(64 * 1024) });
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [aSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);
    const aDoc = docOf(aSync);

    b.pause();
    // Each broadcast is about 160 KB of JSON; the kernel's buffers fill, then the server's.
    for (let i = 0; i < 60; i++) {
      const text = String.fromCharCode(97 + (i % 26)).repeat(40 * 1024);
      a.send(edit(aDoc, (t) => t.insert(0, text), i + 1));
    }
    await sleep(500);
    b.resume();

    expect(await b.closed).toEqual({ code: 1013, reason: SEND_BUFFER_FULL_REASON });
    expect(a.ws.readyState).toBe(OPEN);
  }, 30_000);
});

// ── every restore counts ───────────────────────────────────────

describe("the restore budget", () => {
  it("5 accepted restores are served; the 6th closes the socket with 1013", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const raw = openRaw(r, projectId, { session: "tab-many-012345" });
    const doc = docOf(await nth(raw, "sync"));
    const restoreOnce = (i: number) => {
      const base = Y.encodeStateVector(doc);
      doc.getText("content").insert(0, String(i));
      raw.send({ type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)) });
    };
    for (let i = 1; i <= 5; i++) {
      restoreOnce(i);
      await nth(raw, "restored", i);
    }
    expect(ofType(raw, "sync")).toHaveLength(1);

    restoreOnce(6);
    expect(await raw.closed).toEqual({ code: 1013, reason: TOO_MANY_RESTORES_REASON });
    expect(ofType(raw, "restored")).toHaveLength(5);
  });
});

// ── restore history labelling ──────────────────────────────────

describe("restore history", () => {
  it("a restore over the text it last saw is an ordinary edit; without a ref it is labelled and grouped", async () => {
    // With a ref equal to the server's text (the disk's, taken from the sync).
    const r = await start(SLOW);
    const seen = project(r);
    const a = openRaw(r, seen, { session: "tab-seen-012345" });
    const aSync = await nth(a, "sync");
    a.send(restore(aSync, "Hello world!", { seq: 1, ref: aSync.diskHash }));
    expect((await nth(a, "restored")).replaced).toBe(false);
    await until(() => historyOf(r, seen).length === 1 && historyWithFiles(r, seen) === 1, "one history entry");
    const [plain] = historyOf(r, seen);
    expect(plain).toMatchObject({ userId: r.ownerId, source: "edit", summary: null });
    expect(patched(INITIAL, plain)).toBe("Hello world!");

    // The same restore with no ref, after someone else's unsaved typing.
    const unseen = project(r);
    const t = openRaw(r, unseen);
    t.send(edit(docOf(await nth(t, "sync")), (text) => text.insert(0, "X"), 1));
    await nth(t, "applied");
    const b = openRaw(r, unseen, { session: "tab-unseen-01234" });
    const bSync = await nth(b, "sync");
    b.send(restore(bSync, "Hello world!", { seq: 1 }));
    expect((await nth(b, "restored")).replaced).toBe(true);
    await until(() => historyOf(r, unseen).length === 2 && historyWithFiles(r, unseen) === 2, "two history entries");
    const entries = historyOf(r, unseen);
    const typed = entries.find((e) => e.summary === null)!;
    const restored = entries.find((e) => e.summary === RESTORE_SUMMARY)!;
    expect(restored).toBeDefined();
    expect(restored.groupId).not.toBe(typed.groupId);
  });
});

// ── flush a project's documents ────────────────────────────────

describe("flushProjectDocs", () => {
  let mock: GithubMock | null = null;
  afterEach(async () => {
    await mock?.close();
    mock = null;
  });

  it("saves the project's dirty documents at once, and only those", async () => {
    // Node calls flushProjectDocs directly; here a GitHub push runs it (routes/github.ts:435,
    // plan §1 L6) and pushes what it wrote.
    mock = await startGithubMock();
    const fake = new FakeGithub(mock);
    const r = await start({ ...SLOW, GITHUB_API_URL: mock.apiUrl }); // no save timer runs
    r.db.prepare("UPDATE users SET github_access_token = ? WHERE id = ?").run("gho_owner", r.ownerId);
    fake.addRepo("octo/flush");
    const c1 = fake.commit("octo/flush", "main", { [FILE]: INITIAL });
    const linked = () =>
      createProject(r.server, r.db, r.ownerId, { [FILE]: INITIAL }, {
        githubRepoFullName: "octo/flush",
        githubBranch: "main",
        githubLastSyncSha: c1,
      });
    const projectId = linked();
    const other = linked();

    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    const watcher = openRaw(r, projectId, { session: "tab-watch-01234" });
    const o = openRaw(r, other, { session: "tab-o-012345678" });
    const oWatcher = openRaw(r, other, { session: "tab-ow-01234567" });
    const [wSync] = await Promise.all([nth(w, "sync"), nth(watcher, "sync"), nth(o, "sync"), nth(oWatcher, "sync")]);
    w.send(edit(docOf(wSync), (t) => t.insert(11, "!"), 1));
    o.send(edit(docOf(await nth(o, "sync")), (t) => t.insert(11, "?"), 1));
    await Promise.all([nth(watcher, "update"), nth(oWatcher, "update")]); // both applied
    expect(await disk(r, projectId)).toBe(INITIAL);

    const blobs0 = fake.createdBlobs.length;
    const push = () =>
      request(r.server, "POST", `/api/github/projects/${projectId}/github/push`, {
        cookie: r.ownerCookie,
        json: { commitMessage: "Flush" },
      });
    const res = await push();
    expect(res.status).toBe(200);
    expect(await disk(r, projectId)).toBe("Hello world!");
    expect(await disk(r, other)).toBe(INITIAL);
    expect(fake.createdBlobs.slice(blobs0).map((b) => Buffer.from(b.content, "base64").toString("utf8"))).toEqual([
      "Hello world!",
    ]);
    const saved = await nth(w, "saved");
    expect(saved.seq).toBe(1);
    expect(saved.diskHash).toBe(hash("Hello world!"));

    // Nothing dirty: nothing written.
    const path = join(projectDir(r.server, projectId), FILE);
    const before = statSync(path).mtimeMs;
    await sleep(50);
    await push();
    expect(await disk(r, projectId)).toBe("Hello world!");
    expect(statSync(path).mtimeMs).toBe(before);
    expect(await disk(r, other)).toBe(INITIAL);
  });
});

// ── D-204: marked restore relays; one History group per session's restores ──

describe("a restore's relay to the other sockets", () => {
  it("is the plain update on Node and carries restore and replaced on Rust", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [aSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);
    a.send(restore(aSync, "Hello world!", { seq: 1 }));
    const relayed = await nth(b, "update");
    const { data, ...marks } = relayed;
    expect(Array.isArray(data)).toBe(true);
    expect(marks).toEqual(
      TARGET === "node" ? { type: "update" } : { type: "update", restore: true, replaced: true },
    );
  });
});

describe.skipIf(TARGET === "node")("restore History groups (Rust only; D-204)", () => {
  it("two replacing restores from one session land in one History group", async () => {
    const r = await start(SLOW);
    const projectId = project(r);
    const session = "tab-back-012345";
    // The first restore (no ref: it replaces text its tab had not seen), then the session reconnects.
    const first = openRaw(r, projectId, { session });
    first.send(restore(await nth(first, "sync"), "One", { seq: 1 }));
    expect((await nth(first, "restored")).replaced).toBe(true);
    await until(() => historyOf(r, projectId).length === 1, "the first restore");
    first.terminate();

    const second = openRaw(r, projectId, { session });
    second.send(restore(await nth(second, "sync"), "Two", { seq: 1 }));
    expect((await nth(second, "restored")).replaced).toBe(true);
    await until(() => historyOf(r, projectId).length === 2, "the second restore");

    const [one, two] = historyOf(r, projectId);
    expect(one.summary).toBe(RESTORE_SUMMARY);
    expect(two.summary).toBe(RESTORE_SUMMARY);
    expect(two.groupId).toBe(one.groupId);
  });
});
