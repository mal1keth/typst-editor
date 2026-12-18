// Parity: opening a file, the save timer, guest caps, write failures, GC and history on save
// (plan §1 O1-O3, L2-L4, K2). Ports apps/server/test/ws-guest-limit.test.ts except :396-449 (UNIT_ONLY.md),
// the CRLF test of ws-text-source.test.ts ("l."), and a history check of ws-review.test.ts's save path.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
import { request } from "../../src/http.js";
import { TARGET } from "../../src/target.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { closeClients, edit, loadWebClient, openClient, shim, type } from "../../src/web-client.js";
import { connect, docText, settle, syncDoc, textHash, until, updateFrame, type ConnectOptions, type WsConn } from "../../src/ws.js";

const GUEST_MAX_FILE_BYTES = 5 * 1024 * 1024;
const GUEST_MAX_PROJECT_BYTES = 20 * 1024 * 1024;
const TOO_LARGE_REASON = "Document too large. Sign in to store larger documents.";
const SAVE_FAILED_REASON = "Could not save the file";
const FILE_UNREADABLE_REASON = "File cannot be opened";
const NOT_A_FILE_REASON = "Not a file";
const SAVE_WAIT_MS = 10_000;

// Exactly GUEST_MAX_FILE_BYTES in UTF-8 but half as many characters, so a check that counted characters
// instead of bytes would let it through.
const AT_CAP_MULTIBYTE = "é".repeat(GUEST_MAX_FILE_BYTES / 2);
const AT_CAP_ASCII = "x".repeat(GUEST_MAX_FILE_BYTES);

// fast: saves 200 ms after the first change, drops a document 60 s after its last socket closes.
// timer: a long debounce, to see when a save happens.
// gc: no save before the GC, a short GC.
let fast: TestServer;
let timer: TestServer;
let gc: TestServer;
let db: Db;
const conns: WsConn[] = [];

beforeAll(async () => {
  [fast, timer, gc] = await Promise.all([
    startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "200", YJS_GC_MS: "60000" } }),
    startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "800", YJS_GC_MS: "60000" } }),
    startServer({ env: { YJS_SAVE_DEBOUNCE_MS: "60000", YJS_GC_MS: "600" } }),
  ]);
  db = openDb(fast);
  await loadWebClient();
}, 90_000);

afterEach(() => {
  closeClients();
  shim.reset();
});

afterAll(async () => {
  for (const c of conns) c.terminate();
  db?.close();
  await stopAll();
});

/** Another handle on a server's database (one per server: each has its own data dir). */
const dbs = new Map<TestServer, Db>();
function dbOf(server: TestServer): Db {
  if (server === fast) return db;
  let d = dbs.get(server);
  if (!d) {
    d = openDb(server);
    dbs.set(server, d);
  }
  return d;
}

function open(server: TestServer, projectId: string, file: string, opts: ConnectOptions = {}): WsConn {
  const c = connect(server, projectId, file, opts);
  conns.push(c);
  return c;
}

/** Opens, waits for the first sync and returns the connection with the client's copy of the document. */
async function openSynced(
  server: TestServer,
  projectId: string,
  file: string,
  opts: ConnectOptions = {},
): Promise<{ conn: WsConn; doc: Y.Doc }> {
  const conn = open(server, projectId, file, opts);
  const doc = syncDoc(await conn.next("sync", { ms: 15_000 }));
  return { conn, doc };
}

/** Inserts `text` at `at` in the client's copy and sends the change as an update frame. */
function insert(conn: WsConn, doc: Y.Doc, at: number, text: string, seq?: number): void {
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(at, text);
  conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), { seq }));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function diskOf(server: TestServer, projectId: string, file = "main.typ"): string | null {
  try {
    return readFileSync(join(projectDir(server, projectId), file), "utf8");
  } catch {
    return null;
  }
}

async function waitForFile(server: TestServer, projectId: string, expected: string, file = "main.typ"): Promise<void> {
  await until(() => diskOf(server, projectId, file) === expected, `file ${file} was not saved`, SAVE_WAIT_MS);
}

/** A main.typ of "= Hello" plus filler files: `total` bytes in all. */
function projectOfSize(total: number): Record<string, string> {
  const files: Record<string, string> = { "main.typ": "= Hello" };
  let rest = total - Buffer.byteLength(files["main.typ"]);
  for (let i = 0; rest > 0; i++) {
    const size = Math.min(rest, GUEST_MAX_FILE_BYTES);
    files[`filler-${i}.bin`] = "x".repeat(size);
    rest -= size;
  }
  return files;
}

async function expectServerAnswers(server: TestServer): Promise<void> {
  const res = await request(server, "GET", "/api/health");
  expect(res.status).toBe(200);
  expect(res.json()).toEqual({ ok: true });
}

describe("O1: opening a file", () => {
  it("a guest's socket for a file that is not on disk is refused with 1008, and nothing is created", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest);
    const c = open(fast, projectId, "new.typ", { cookie: await authCookie(guest) });
    expect(await c.closed).toEqual({ code: 1008, reason: "File not found" });
    expect(c.count()).toBe(0);
    expect(diskOf(fast, projectId, "new.typ")).toBeNull();
  });

  it("a guest's socket for a directory is refused with 1008", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest, { "main.typ": "= Hello", "sub/a.typ": "a" });
    const c = open(fast, projectId, "sub", { cookie: await authCookie(guest) });
    expect(await c.closed).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
    expect(c.count()).toBe(0);
  });

  it("a real user's socket on a folder is refused with 1008", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": "= Hello", "sub/a.typ": "a" });
    const c = open(fast, projectId, "sub", { cookie: await authCookie(user) });
    expect(await c.closed).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
  });

  it("a socket on a path through a file is refused with 1008 'File cannot be opened'", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": "= Hello" });
    const c = open(fast, projectId, "main.typ/x", { cookie: await authCookie(user) });
    expect(await c.closed).toEqual({ code: 1008, reason: FILE_UNREADABLE_REASON });
    expect(c.count()).toBe(0);
    await expectServerAnswers(fast);
  });

  it("a real user's socket for a new file opens with `missing` and no diskHash, and its first save creates the file", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user);
    const { conn, doc } = await openSynced(fast, projectId, "new.typ", { cookie: await authCookie(user) });
    const sync = conn.messages[0]!;
    expect(sync.missing).toBe(true);
    expect(sync).not.toHaveProperty("diskHash");
    expect(docText(doc)).toBe("");

    insert(conn, doc, 0, "fresh", 1);
    await waitForFile(fast, projectId, "fresh", "new.typ");
    const saved = await conn.next("saved");
    expect(saved).toMatchObject({ lineage: sync.lineage, diskHash: textHash("fresh"), seq: 1 });
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  });

  it("a new file in a folder that does not exist yet is created with its folder", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user);
    const { conn, doc } = await openSynced(fast, projectId, "deep/er/new.typ", { cookie: await authCookie(user) });
    insert(conn, doc, 0, "nested");
    await waitForFile(fast, projectId, "nested", "deep/er/new.typ");
  });

  it("a folder's document stays refused even while the old document is in memory", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user, { "main.typ": "= Hello" });
    const first = await openSynced(fast, projectId, "main.typ", { cookie }); // keeps the document in memory
    const file = join(projectDir(fast, projectId), "main.typ");
    rmSync(file);
    mkdirSync(file);
    const again = open(fast, projectId, "main.typ", { cookie });
    expect(await again.closed).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
    expect(first.conn.ws.readyState).toBe(first.conn.ws.OPEN);
  });
});

describe("O2: building the document", () => {
  it("the sync carries the file's text, a UUID lineage and the hash of the text", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": "= Hello\n\nbody" });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(user) });
    const sync = conn.messages[0]!;
    expect(docText(doc)).toBe("= Hello\n\nbody");
    expect(sync.lineage).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(sync.diskHash).toBe(textHash("= Hello\n\nbody"));
    expect(sync.missing).toBeUndefined();
    expect(sync.readOnly).toBeUndefined();
    expect(sync.savedSeq).toBeUndefined();
  });

  it("an empty file syncs an empty text with the hash of the empty string", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": "" });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(user) });
    expect(docText(doc)).toBe("");
    expect(conn.messages[0]!.diskHash).toBe(textHash(""));
    expect(conn.messages[0]!.missing).toBeUndefined();
  });

  it("CRLF and lone CR become \\n; the hash is of the normalised text", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": "a\r\nb\rc\n" });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(user) });
    expect(docText(doc)).toBe("a\nb\nc\n");
    expect(conn.messages[0]!.diskHash).toBe(textHash("a\nb\nc\n"));
  });

  it("two sockets on one file share one document (same lineage and text)", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user, { "main.typ": "shared" });
    const a = await openSynced(fast, projectId, "main.typ", { cookie });
    const b = await openSynced(fast, projectId, "main.typ", { cookie });
    expect(b.conn.messages[0]!.lineage).toBe(a.conn.messages[0]!.lineage);
    expect(docText(b.doc)).toBe("shared");
  });

  it("files of one project are separate documents (different lineage)", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user, { "main.typ": "one", "two.typ": "two" });
    const a = await openSynced(fast, projectId, "main.typ", { cookie });
    const b = await openSynced(fast, projectId, "two.typ", { cookie });
    expect(b.conn.messages[0]!.lineage).not.toBe(a.conn.messages[0]!.lineage);
    expect(docText(b.doc)).toBe("two");
  });
});

// D-213: the web client speaks v3; the frozen Node server speaks only v2.
describe.skipIf(TARGET !== "rust")("K2: the web client's text source", () => {
  it("l. a CRLF file reaches the client as \\n and is saved without \\r", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user, { "main.typ": "l1\r\nl2\r\n" });
    const c = openClient(fast, projectId, { cookie });
    await until(() => c.collab.connected && c.collab.ytext.toString() === "l1\nl2\n", "first sync");
    type(c.collab, 6, "l3\n");
    expect(c.collab.ytext.toString()).not.toContain("\r");
    // D-065 (N9): Rust writes back the style recorded when the document was built, so CRLF stays on disk.
    await waitForFile(fast, projectId, "l1\r\nl2\r\nl3\r\n");
  });

  it("a client that edits a file saves it, and a second client sees the edit", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user, { "main.typ": "Hello world" });
    const a = openClient(fast, projectId, { cookie });
    const b = openClient(fast, projectId, { cookie });
    // D-210: wait for both first syncs, not just the open sockets: an edit before A's sync raced the sync under load.
    await until(
      () => a.collab.ytext.toString() === "Hello world" && b.collab.ytext.toString() === "Hello world",
      "both synced",
    );
    edit(a.collab, 0, 5, "Howdy");
    await until(() => b.collab.ytext.toString() === "Howdy world", "B shows A's edit");
    await waitForFile(fast, projectId, "Howdy world");
  });
});

describe("O3/L4: leaving a document and the GC", () => {
  it("a new socket within the GC delay keeps the document (same lineage, unsaved text kept)", async () => {
    const user = createUser(dbOf(gc));
    const cookie = await authCookie(user);
    const projectId = createProject(gc, dbOf(gc), user, { "main.typ": "start" });
    const a = await openSynced(gc, projectId, "main.typ", { cookie });
    const lineage = a.conn.messages[0]!.lineage;
    insert(a.conn, a.doc, 5, "!");
    await sleep(100);
    a.conn.terminate();
    await a.conn.closed;
    await sleep(250); // the GC is 600 ms
    const b = await openSynced(gc, projectId, "main.typ", { cookie });
    expect(b.conn.messages[0]!.lineage).toBe(lineage);
    expect(docText(b.doc)).toBe("start!");
    // The timer was cancelled: well past the first close's GC time the document is still the same.
    await sleep(1000);
    const c = await openSynced(gc, projectId, "main.typ", { cookie });
    expect(c.conn.messages[0]!.lineage).toBe(lineage);
    expect(diskOf(gc, projectId)).toBe("start"); // 60 s debounce: not saved by the timer, nor by a GC
  });

  it("after the last socket closes, the GC writes the document and drops it (new lineage)", async () => {
    const user = createUser(dbOf(gc));
    const cookie = await authCookie(user);
    const projectId = createProject(gc, dbOf(gc), user, { "main.typ": "start" });
    const a = await openSynced(gc, projectId, "main.typ", { cookie });
    const lineage = a.conn.messages[0]!.lineage;
    insert(a.conn, a.doc, 5, "!");
    await sleep(100);
    a.conn.terminate();
    await waitForFile(gc, projectId, "start!"); // the final persist
    await until(async () => {
      const c = open(gc, projectId, "main.typ", { cookie });
      const sync = await c.next("sync", { ms: 5000 });
      c.terminate();
      return sync.lineage !== lineage;
    }, "the document is dropped", 10_000);
  });

  it("a document that cannot be written is dropped anyway; the next open reads the disk", async () => {
    const user = createUser(dbOf(gc));
    const cookie = await authCookie(user);
    const projectId = createProject(gc, dbOf(gc), user, { "main.typ": "= Hello" });
    const a = await openSynced(gc, projectId, "main.typ", { cookie });
    insert(a.conn, a.doc, 0, "x");
    await sleep(100);
    const file = join(projectDir(gc, projectId), "main.typ");
    rmSync(file);
    mkdirSync(file);
    a.conn.terminate();
    await sleep(2000); // GC 600 ms: the final persist fails (a folder) and the document is dropped
    rmSync(file, { recursive: true });
    writeFileSync(file, "restored on disk");
    const b = await openSynced(gc, projectId, "main.typ", { cookie });
    expect(docText(b.doc)).toBe("restored on disk");
    expect(b.conn.messages[0]!.diskHash).toBe(textHash("restored on disk"));
  });

  it("a clean document is dropped without a write: a file changed on disk later is read afresh", async () => {
    const user = createUser(dbOf(gc));
    const cookie = await authCookie(user);
    const projectId = createProject(gc, dbOf(gc), user, { "main.typ": "before" });
    const a = await openSynced(gc, projectId, "main.typ", { cookie });
    a.conn.terminate();
    await sleep(1500);
    writeFileSync(join(projectDir(gc, projectId), "main.typ"), "changed outside");
    const b = await openSynced(gc, projectId, "main.typ", { cookie });
    expect(docText(b.doc)).toBe("changed outside");
    expect(b.conn.messages[0]!.lineage).not.toBe(a.conn.messages[0]!.lineage);
  });
});

describe("L2: the save timer", () => {
  it("the first change arms one timer that later changes do not restart", async () => {
    const user = createUser(dbOf(timer));
    const cookie = await authCookie(user);
    const projectId = createProject(timer, dbOf(timer), user, { "main.typ": "0" });
    const { conn, doc } = await openSynced(timer, projectId, "main.typ", { cookie });
    const t0 = Date.now();
    insert(conn, doc, 1, "a", 1);
    await sleep(350);
    insert(conn, doc, 2, "b", 2);
    await sleep(350);
    expect(diskOf(timer, projectId)).toBe("0"); // 700 ms in, nothing written yet
    insert(conn, doc, 3, "c", 3);
    await until(() => diskOf(timer, projectId) !== "0", "first save", 5000);
    const elapsed = Date.now() - t0;
    // The timer fires 800 ms after the first change. A restarting timer would fire after 1500 ms.
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(1400);
    // Whatever the document held when it fired is written, then the document is clean.
    await waitForFile(timer, projectId, "0abc");
    const saved = await conn.next("saved");
    expect(saved.seq).toBeGreaterThanOrEqual(1);
  });

  it("a change after a save arms a new timer", async () => {
    const user = createUser(dbOf(timer));
    const cookie = await authCookie(user);
    const projectId = createProject(timer, dbOf(timer), user, { "main.typ": "0" });
    const { conn, doc } = await openSynced(timer, projectId, "main.typ", { cookie });
    insert(conn, doc, 1, "a");
    await waitForFile(timer, projectId, "0a");
    insert(conn, doc, 2, "b");
    await sleep(300);
    expect(diskOf(timer, projectId)).toBe("0a");
    await waitForFile(timer, projectId, "0ab");
  });
});

describe("L3: guest caps on saves", () => {
  it("a guest's document at the cap is saved", async () => {
    const guest = createGuest(db);
    const initial = AT_CAP_ASCII.slice(1);
    const projectId = createProject(fast, db, guest, { "main.typ": initial });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
    insert(conn, doc, 0, "y");
    await waitForFile(fast, projectId, "y" + initial);
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);

  it("a guest's document over the cap is not written and all its sockets close with 1009", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest, { "main.typ": AT_CAP_MULTIBYTE });
    const cookie = await authCookie(guest);
    const editor = await openSynced(fast, projectId, "main.typ", { cookie });
    const viewer = open(fast, projectId, "main.typ", { cookie });
    await viewer.next("sync", { ms: 15_000 });
    insert(editor.conn, editor.doc, 0, "y");
    const closes = await Promise.all([editor.conn.closed, viewer.closed]);
    for (const close of closes) expect(close).toEqual({ code: 1009, reason: TOO_LARGE_REASON });
    expect(diskOf(fast, projectId)).toBe(AT_CAP_MULTIBYTE);
  }, 40_000);

  it("the same oversized content in a real user's project is saved", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": AT_CAP_MULTIBYTE });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(user) });
    insert(conn, doc, 0, "y");
    await waitForFile(fast, projectId, "y" + AT_CAP_MULTIBYTE);
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);

  it("a guest project claimed by a real user while open is no longer capped", async () => {
    const guest = createGuest(db);
    const user = createUser(db);
    const projectId = createProject(fast, db, guest, { "main.typ": AT_CAP_MULTIBYTE });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
    // As claimGuestProjects does on sign-in.
    db.prepare("UPDATE projects SET owner_id=? WHERE id=?").run(user, projectId);
    insert(conn, doc, 0, "y");
    await waitForFile(fast, projectId, "y" + AT_CAP_MULTIBYTE);
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);

  it("a guest's save that brings the project to exactly the cap is saved", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest, projectOfSize(GUEST_MAX_PROJECT_BYTES - 1));
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
    insert(conn, doc, 0, "y");
    await waitForFile(fast, projectId, "y= Hello");
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);

  it("a guest's save that would take the project over the cap is not written and closes with 1009", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest, projectOfSize(GUEST_MAX_PROJECT_BYTES));
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
    insert(conn, doc, 0, "y");
    expect(await conn.closed).toEqual({ code: 1009, reason: TOO_LARGE_REASON });
    expect(diskOf(fast, projectId)).toBe("= Hello");
  }, 40_000);

  it("the same save in a real user's project is written", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, projectOfSize(GUEST_MAX_PROJECT_BYTES));
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(user) });
    insert(conn, doc, 0, "y");
    await waitForFile(fast, projectId, "y= Hello");
    expect(conn.ws.readyState).toBe(conn.ws.OPEN);
  }, 40_000);

  it("the file's old size is counted out of the project total (a guest shrinking a file near the cap saves)", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest, projectOfSize(GUEST_MAX_PROJECT_BYTES));
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
    // "= Hello" -> "= Hell": one byte fewer, and the project total (20 MiB) is not over the cap after the swap.
    const before = Y.encodeStateVector(doc);
    doc.getText("content").delete(6, 1);
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
    await waitForFile(fast, projectId, "= Hell");
  }, 40_000);
});

describe("L3: a save or an open that the disk refuses", () => {
  it("a guest's file swapped for a folder: the save closes the socket with 1011 and the server stays up", async () => {
    const guest = createGuest(db);
    const projectId = createProject(fast, db, guest);
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
    // On disk, not over HTTP: a Rust DELETE closes the tab first (D-054).
    const file = join(projectDir(fast, projectId), "main.typ");
    rmSync(file);
    mkdirSync(file);
    insert(conn, doc, 0, "x");
    expect(await conn.closed).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
    expect(statSync(file).isDirectory()).toBe(true);
    expect(fast.output()).toContain(projectId);
    await expectServerAnswers(fast);
  });

  it.skipIf(TARGET === "node")(
    "D-203: a failed save is retried by the server and lands on disk without another edit (Rust only)",
    async () => {
      const guest = createGuest(db);
      const projectId = createProject(fast, db, guest);
      const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(guest) });
      const file = join(projectDir(fast, projectId), "main.typ");
      const original = diskOf(fast, projectId) ?? "";
      rmSync(file);
      mkdirSync(file);
      insert(conn, doc, 0, "x");
      expect(await conn.closed).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
      // The obstacle goes; the document is still dirty in the server, which writes it on its own.
      rmSync(file, { recursive: true });
      await waitForFile(fast, projectId, "x" + original);
    },
    40_000,
  );

  it("a real user's x/y.typ with a file x created: the save closes the socket with 1011, and the log does not hold the text", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user);
    const { conn, doc } = await openSynced(fast, projectId, "x/y.typ", { cookie: await authCookie(user) });
    writeFileSync(join(projectDir(fast, projectId), "x"), "");
    insert(conn, doc, 0, "Unsaved draft parity-marker");
    expect(await conn.closed).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
    await expectServerAnswers(fast);
    expect(fast.output()).not.toContain("Unsaved draft parity-marker");
  });

  it("a real user's open file swapped for a folder: after the 1011, a reconnect is refused with 1008", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user);
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie });
    const file = join(projectDir(fast, projectId), "main.typ");
    rmSync(file);
    mkdirSync(file);
    insert(conn, doc, 0, "x");
    expect(await conn.closed).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
    // The document may still be in memory; the reconnect must not be handed it.
    const again = open(fast, projectId, "main.typ", { cookie });
    expect(await again.closed).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
  });

  it("a failed save closes every socket of the document with 1011", async () => {
    const user = createUser(db);
    const cookie = await authCookie(user);
    const projectId = createProject(fast, db, user, { "main.typ": "= Hello" });
    const first = await openSynced(fast, projectId, "main.typ", { cookie });
    const second = await openSynced(fast, projectId, "main.typ", { cookie });
    const file = join(projectDir(fast, projectId), "main.typ");
    rmSync(file);
    mkdirSync(file);
    insert(first.conn, first.doc, 0, "x");
    expect(await first.conn.closed).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
    expect(await second.conn.closed).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
  });
});

describe("history on save", () => {
  interface HistoryRow {
    id: string;
    user_id: string | null;
    source: string;
    summary: string | null;
    group_id: string;
    file_path: string | null;
    diff_type: string | null;
    unified_diff: string | null;
  }
  function historyOf(projectId: string): HistoryRow[] {
    return db
      .prepare(
        `SELECT h.id, h.user_id, h.source, h.summary, h.group_id, f.file_path, f.diff_type, f.unified_diff
           FROM edit_history h LEFT JOIN edit_history_files f ON f.history_id = h.id
          WHERE h.project_id = ? ORDER BY h.created_at, h.rowid`,
      )
      .all(projectId) as HistoryRow[];
  }

  it("a save that changed the text records one 'edit' entry by the editor", async () => {
    const user = createUser(db, "Editor");
    const projectId = createProject(fast, db, user, { "main.typ": "Hello world" });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(user) });
    insert(conn, doc, 11, "!");
    await waitForFile(fast, projectId, "Hello world!");
    // Node writes the files row in a second statement: wait for it, not just the entry (LEFT JOIN).
    await until(() => historyOf(projectId).some((r) => r.file_path === "main.typ"), "one history entry with its file", 5000);
    const [entry] = historyOf(projectId);
    expect(entry).toMatchObject({ user_id: user, source: "edit", file_path: "main.typ", diff_type: "modify" });
    expect(entry!.unified_diff).toContain("-Hello world");
    expect(entry!.unified_diff).toContain("+Hello world!");
  });

  it("two editors before one save: the entry is the first editor's", async () => {
    const first = createUser(db, "First");
    const second = createUser(db, "Second");
    const projectId = createProject(fast, db, first, { "main.typ": "Hello world" });
    addCollaborator(db, projectId, second, "write");
    const x = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(first) });
    const y = await openSynced(fast, projectId, "main.typ", { cookie: await authCookie(second) });
    insert(x.conn, x.doc, 0, "A");
    await y.conn.next("update");
    const before = Y.encodeStateVector(y.doc);
    Y.applyUpdate(y.doc, new Uint8Array(y.conn.messages.find((m) => m.type === "update")!.data!));
    y.doc.getText("content").insert(y.doc.getText("content").length, "B");
    y.conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(y.doc, before)));
    await waitForFile(fast, projectId, "AHello worldB");
    await until(() => historyOf(projectId).length >= 1, "history entry", 5000);
    await settle(() => historyOf(projectId).length > 1, 500);
    const rows = historyOf(projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_id).toBe(first);
  });

  it("an edit that changed nothing (typed and deleted again) records no entry", async () => {
    const user = createUser(dbOf(timer));
    const projectId = createProject(timer, dbOf(timer), user, { "main.typ": "same" });
    const cookie = await authCookie(user);
    const { conn, doc } = await openSynced(timer, projectId, "main.typ", { cookie });
    const before = Y.encodeStateVector(doc);
    doc.getText("content").insert(4, "!");
    doc.getText("content").delete(4, 1);
    conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before)));
    await conn.next("saved", { ms: 5000 });
    await sleep(500);
    expect(
      dbOf(timer).prepare("SELECT COUNT(*) AS n FROM edit_history WHERE project_id=?").get(projectId),
    ).toEqual({ n: 0 });
    expect(diskOf(timer, projectId)).toBe("same");
  });

  it("the first save of a file that was not on disk records an 'edit' entry typed 'modify' (Node does not use 'create' here)", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "main.typ": "x" });
    const { conn, doc } = await openSynced(fast, projectId, "new.typ", { cookie: await authCookie(user) });
    insert(conn, doc, 0, "brand new");
    await waitForFile(fast, projectId, "brand new", "new.typ");
    await sleep(500);
    const rows = historyOf(projectId);
    expect(rows.map((r) => [r.user_id, r.source, r.file_path, r.diff_type])).toEqual([
      [user, "edit", "new.typ", "modify"],
    ]);
  });

  it("an anonymous write-link editor's save writes the file and records no history", async () => {
    const owner = createUser(db);
    const projectId = createProject(fast, db, owner, { "main.typ": "anon" });
    const link = createShareLink(db, projectId, owner, { permission: "write" });
    const { conn, doc } = await openSynced(fast, projectId, "main.typ", { shareToken: link });
    insert(conn, doc, 4, "!");
    await waitForFile(fast, projectId, "anon!");
    await sleep(500);
    expect(historyOf(projectId)).toEqual([]);
  });

  it("the save is also written when the file's folder is nested", async () => {
    const user = createUser(db);
    const projectId = createProject(fast, db, user, { "a/b/c.typ": "deep" });
    const { conn, doc } = await openSynced(fast, projectId, "a/b/c.typ", { cookie: await authCookie(user) });
    insert(conn, doc, 4, "!");
    await waitForFile(fast, projectId, "deep!", "a/b/c.typ");
    expect(existsSync(dirname(join(projectDir(fast, projectId), "a/b/c.typ")))).toBe(true);
  });
});
