// Server-side behaviour added in answer to the review of the reconnect fix
// (docs/reconnect-duplication-2026-12-04.md), over bare sockets: what each
// socket is told of the text on disk (`diskHash`), history for a restore that
// replaces text, limits on full syncs, malformed or incomplete updates, and
// the save timer. ws-reconnect.test.ts drives the real web client.
import { createHash } from "node:crypto";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import WsWebSocket, { type WebSocketServer } from "ws";
import * as Y from "yjs";
import { applyPatch } from "diff";
import { eq } from "drizzle-orm";
import { db, schema } from "../src/db/index.js";
import { statSync } from "node:fs";
import { readProjectFile, resolveProjectPath } from "../src/lib/storage.js";
import { decodeServerFrame, encodeClientUpdate, flattenServerFrame, buildFrame } from "./ws-frames.js";
import { addCollaborator, authCookie, createProject, createShareLink, createUser } from "./helpers.js";

// notifyProjectChanged is the last thing a save does; making it throw once
// stands in for any throw inside persistDoc.
const thumbnails = vi.hoisted(() => ({ throwNext: false }));
vi.mock("../src/lib/thumbnails.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/thumbnails.js")>();
  return {
    ...actual,
    notifyProjectChanged(projectId: string): void {
      if (thumbnails.throwNext) {
        thumbnails.throwNext = false;
        throw new Error("thumbnail scheduling failed");
      }
      actual.notifyProjectChanged(projectId);
    },
  };
});

type YjsServer = typeof import("../src/ws/yjs-server.js");

const FILE = "main.typ";
const INITIAL = "Hello world";
/** Short save and GC delays, so a test need not wait 5 s or 60 s. */
const FAST = { saveMs: 200, gcMs: 200 };
/** Long enough that nothing is saved or dropped during a test. */
const SLOW = { saveMs: 60_000, gcMs: 60_000 };
const RESTORE_SUMMARY = "Offline edits restored over newer text";
const TOO_MANY_RESTORES_REASON = "Too many restores; reconnect";
const INCOMPLETE_UPDATE_REASON = "Update refers to changes the server does not have";
const SEND_BUFFER_FULL_REASON = "Too much data waiting to be sent; reconnect";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` passes; throws after `ms`. */
async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

/** What `diskHash` and a restore's `ref` hold: SHA-1 of the UTF-8 text, base64url. */
const hash = (text: string) => createHash("sha1").update(text, "utf8").digest("base64url");

const disk = (projectId: string, file = FILE) => readProjectFile(projectId, file);

// ── The server ────────────────────────────────────────────────────────

interface Running {
  server: ServerType;
  wss: WebSocketServer;
  yjs: YjsServer;
  port: number;
}
let running: Running | null = null;

/** Starts the websocket server, from freshly loaded modules (see crash). */
async function startServer(delays: { saveMs: number; gcMs: number }): Promise<Running> {
  const { createYjsWebSocket } = await import("../src/ws/yjs-route.js");
  const yjs: YjsServer = await import("../src/ws/yjs-server.js");
  yjs._setYjsTimersForTests(delays);
  const app = new Hono();
  const { injectWebSocket, wss } = createYjsWebSocket(app);
  let server!: ServerType;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  });
  injectWebSocket(server);
  running = { server, wss, yjs, port };
  return running;
}

/**
 * Stops the server as a crash would: every socket drops and every document
 * in memory is forgotten. The next startServer loads the server's modules
 * afresh, so each test starts with the default limits and no documents.
 */
async function crash(r: Running): Promise<void> {
  const closed = new Promise<void>((resolve) => r.server.close(() => resolve()));
  for (const ws of r.wss.clients) ws.terminate();
  await sleep(50);
  r.yjs._dropAllDocsForTests();
  await Promise.race([closed, sleep(1000)]);
  vi.resetModules();
  running = null;
}

// ── Bare sockets ──────────────────────────────────────────────────────

/** A JSON message from the server. */
interface ServerMessage {
  type: string;
  data?: number[];
  lineage?: string;
  diskHash?: string;
  savedSeq?: number;
  missing?: boolean;
  seq?: number;
  replaced?: boolean;
  full?: boolean;
  stateVector?: Uint8Array;
}

interface Raw {
  ws: WsWebSocket;
  /** Messages from the server, in order of arrival. */
  messages: ServerMessage[];
  closed: Promise<{ code: number; reason: string }>;
}

interface RawOptions {
  /** Sent as `session=` if given. */
  session?: string;
  /** The owner's by default; none with a share link. */
  cookie?: string;
  /** Opens the socket as an anonymous visitor with this share link. */
  shareToken?: string;
  /** FILE by default. */
  file?: string;
}

let ownerId: string;
let ownerCookie: string;

/** A bare socket with the current protocol version. */
function openRaw(r: Running, projectId: string, opts: RawOptions = {}): Raw {
  const { session, shareToken, file = FILE } = opts;
  const query = new URLSearchParams({ v: "3" });
  if (session !== undefined) query.set("session", session);
  if (shareToken !== undefined) query.set("shareToken", shareToken);
  const ws = new WsWebSocket(`ws://127.0.0.1:${r.port}/ws/yjs/${projectId}/${file}?${query}`, {
    headers: shareToken === undefined ? { Cookie: opts.cookie ?? ownerCookie } : {},
  });
  const messages: ServerMessage[] = [];
  ws.on("message", (data, isBinary) =>
    messages.push(flattenServerFrame(decodeServerFrame(data, isBinary)) as ServerMessage),
  );
  ws.on("error", () => {});
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  return { ws, messages, closed };
}

const ofType = (raw: Raw, type: string) => raw.messages.filter((m) => m.type === type);

/** The socket's `n`th message of `type` (1: its first), received or yet to come. */
async function nth(raw: Raw, type: string, n = 1, ms = 5000): Promise<ServerMessage> {
  await until(() => ofType(raw, type).length >= n, `${type} #${n}`, ms);
  return ofType(raw, type)[n - 1];
}

/** Sends a message: an `update` as a binary frame, anything else as JSON text. */
function send(raw: Raw, msg: unknown): void {
  const m = msg as { type: string; data?: number[]; base?: number[]; seq?: number; ref?: string };
  if (m.type === "update") {
    raw.ws.send(
      encodeClientUpdate(
        { seq: m.seq, ...(m.ref !== undefined ? { ref: m.ref } : {}) },
        new Uint8Array(m.data!),
        m.base ? new Uint8Array(m.base) : undefined,
      ),
    );
    return;
  }
  raw.ws.send(JSON.stringify(msg));
}

/** A client's copy of the document, built from a sync. */
function docOf(sync: ServerMessage): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(sync.data!));
  return doc;
}

const textOf = (doc: Y.Doc) => doc.getText("content").toString();

/** An `update` message for what `change` does to `doc` (which keeps the change). */
function edit(doc: Y.Doc, change: (text: Y.Text) => void, seq?: number) {
  const before = Y.encodeStateVector(doc);
  change(doc.getText("content"));
  return { type: "update", data: Array.from(Y.encodeStateAsUpdate(doc, before)), seq };
}

/**
 * A restore, as the web client sends it: `text` written over the sync's
 * document with one minimal replace (common prefix and suffix kept), based on
 * that sync's state.
 */
function restore(sync: ServerMessage, text: string, extra: { seq?: number; ref?: string } = {}) {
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

/**
 * Two changes by one client, the second after the first, and only the second
 * sent: it refers to a struct the server never had.
 */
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

function historyOf(projectId: string): Entry[] {
  return db
    .select()
    .from(schema.editHistory)
    .where(eq(schema.editHistory.projectId, projectId))
    .all()
    .map((e) => ({
      userId: e.userId,
      source: e.source,
      summary: e.summary,
      groupId: e.groupId,
      diff:
        db.select().from(schema.editHistoryFiles).where(eq(schema.editHistoryFiles.historyId, e.id)).get()
          ?.unifiedDiff ?? null,
    }));
}

/** The text an entry's diff makes of `from`. */
const patched = (from: string, entry: Entry) => applyPatch(from, entry.diff ?? "");

beforeAll(async () => {
  ownerId = await createUser("Owner");
  ownerCookie = await authCookie(ownerId);
});

afterEach(async () => {
  thumbnails.throwNext = false;
  if (running) await crash(running);
});

// ── I2: what each socket is told of the disk ──────────────────────────

describe("diskHash", () => {
  it("a sync carries the hash of the file's text, and none for a file not on disk", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const onDisk = openRaw(r, projectId);
    expect((await nth(onDisk, "sync")).diskHash).toBe(hash(INITIAL));

    const missing = openRaw(r, projectId, { file: "new.typ" });
    const sync = await nth(missing, "sync");
    expect(sync.missing).toBe(true);
    expect(sync).not.toHaveProperty("diskHash");
  });

  it("after a save, every open socket gets `saved` with the new hash; the seq only for its own session", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const writer = openRaw(r, projectId, { session: "tab-writer-0123" });
    const idle = openRaw(r, projectId, { session: "tab-idle-012345" });
    const noSession = openRaw(r, projectId);
    const viewer = openRaw(r, projectId, { shareToken: readLink });
    const sync = await nth(writer, "sync");
    await Promise.all([idle, noSession, viewer].map((s) => nth(s, "sync")));

    send(writer, edit(docOf(sync), (t) => t.insert(11, "!"), 1));
    await until(() => disk(projectId) === "Hello world!", "saved");
    const saved = { type: "saved", lineage: sync.lineage, diskHash: hash("Hello world!") };
    expect(await nth(writer, "saved")).toEqual({ ...saved, seq: 1 });
    for (const socket of [idle, noSession, viewer]) expect(await nth(socket, "saved")).toEqual(saved);

    // A later socket's sync carries the new hash.
    expect((await nth(openRaw(r, projectId), "sync")).diskHash).toBe(hash("Hello world!"));
  });

  it("a file not on disk gets its hash with its first save", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const raw = openRaw(r, projectId, { file: "new.typ", session: "tab-new-0123456" });
    const sync = await nth(raw, "sync");
    send(raw, edit(docOf(sync), (t) => t.insert(0, "new"), 1));
    expect(await nth(raw, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash("new"), seq: 1 });
    expect(disk(projectId, "new.typ")).toBe("new");
  });

  it("an acknowledgement at once (an update that changes nothing) carries the hash", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const raw = openRaw(r, projectId, { session: "tab-noop-012345" });
    const sync = await nth(raw, "sync");
    send(raw, noop(4));
    expect(await nth(raw, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash(INITIAL), seq: 4 });
  });
});

// ── I2: a restore that replaces text ──────────────────────────────────

describe("a restore that replaces text", () => {
  type Who = "owner" | "writer" | "anonymous";

  it.each<[string, Who, Who]>([
    ["the owner typed, the owner restores", "owner", "owner"],
    ["a write collaborator typed, an anonymous write-link visitor restores", "writer", "anonymous"],
    ["anonymous visitors typed and restore", "anonymous", "anonymous"],
    ["an anonymous visitor typed, the owner restores", "anonymous", "owner"],
  ])("is in history at once, after the typing it replaced (%s)", async (_label, typist, restorer) => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const writerId = await createUser("Writer");
    await addCollaborator(projectId, writerId, "write");
    const writeLink = await createShareLink(projectId, ownerId, { permission: "write" });
    const as = async (who: Who): Promise<RawOptions> =>
      who === "owner" ? {} : who === "writer" ? { cookie: await authCookie(writerId) } : { shareToken: writeLink };
    const userId = (who: Who) => (who === "owner" ? ownerId : who === "writer" ? writerId : null);
    const r = await startServer(SLOW);

    // Someone types into the document; its save has not run.
    const t = openRaw(r, projectId, await as(typist));
    send(t, edit(docOf(await nth(t, "sync")), (text) => text.insert(0, "X"), 1));
    // A tab whose last known disk text was INITIAL restores its own text over it.
    const back = openRaw(r, projectId, { ...(await as(restorer)), session: "tab-back-012345" });
    const sync = await nth(back, "sync");
    expect(textOf(docOf(sync))).toBe("XHello world");
    send(back, restore(sync, "Hello world!", { seq: 1, ref: hash(INITIAL) }));
    expect((await nth(back, "restored")).replaced).toBe(true);

    await until(() => historyOf(projectId).length === 2, "two history entries");
    const entries = historyOf(projectId);
    const typed = entries.find((e) => e.summary === null)!;
    const restored = entries.find((e) => e.summary === RESTORE_SUMMARY)!;
    expect(typed).toMatchObject({ userId: userId(typist), source: "edit" });
    expect(patched(INITIAL, typed)).toBe("XHello world");
    expect(restored).toMatchObject({ userId: userId(restorer), source: "edit" });
    expect(patched("XHello world", restored)).toBe("Hello world!");
    expect(restored.groupId).not.toBe(typed.groupId);

    // The save (here the GC's final one) writes the restored text and records
    // nothing more: its diff starts from the restored text.
    r.yjs._setYjsTimersForTests({ gcMs: 50 });
    t.ws.terminate();
    back.ws.terminate();
    await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
    expect(disk(projectId)).toBe("Hello world!");
    await sleep(200);
    expect(historyOf(projectId)).toHaveLength(2);
  });

  it("with no edits since the last save, only the restore is recorded", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const back = openRaw(r, projectId, { session: "tab-back-012345" });
    send(back, restore(await nth(back, "sync"), "Hello world!", { seq: 1 }));
    await nth(back, "restored");
    await until(() => historyOf(projectId).length === 1, "one history entry");
    const [entry] = historyOf(projectId);
    expect(entry).toMatchObject({ userId: ownerId, summary: RESTORE_SUMMARY });
    expect(patched(INITIAL, entry)).toBe("Hello world!");
  });

  it("a restore that changes nothing records nothing, replaces nothing, and is acknowledged at once", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const back = openRaw(r, projectId, { session: "tab-back-012345" });
    const sync = await nth(back, "sync");
    send(back, restore(sync, INITIAL, { seq: 3 }));
    expect((await nth(back, "restored")).replaced).toBe(false);
    expect(await nth(back, "saved")).toEqual({ type: "saved", lineage: sync.lineage, diskHash: hash(INITIAL), seq: 3 });
    await sleep(200);
    expect(historyOf(projectId)).toEqual([]);
  });

  it.each<[string, string, (sync: ServerMessage) => string | undefined, boolean]>([
    ["no ref", INITIAL, () => undefined, true],
    ["a ref to other text", INITIAL, () => hash("Older text"), true],
    ["a ref that is not a string", INITIAL, () => 7 as unknown as string, true],
    ["a ref to the server's text, from the sync", INITIAL, (sync) => sync.diskHash, false],
    ["a ref to the server's text, hashed here", INITIAL, () => hash(INITIAL), false],
    ["no ref, over empty text", "", () => undefined, false],
  ])("`replaced` with %s", async (_label, content, ref, replaced) => {
    const projectId = await createProject(ownerId, { [FILE]: content });
    const r = await startServer(SLOW);
    const back = openRaw(r, projectId, { session: "tab-back-012345" });
    const sync = await nth(back, "sync");
    send(back, restore(sync, "Hello world!", { seq: 1, ref: ref(sync) }));
    expect(await nth(back, "restored")).toEqual({ type: "restored", replaced });
  });
});

// ── I3: limits on full syncs ──────────────────────────────────────────

describe("refused restores", () => {
  /** A restore on an empty base: refused by any document with text. */
  const refused = { type: "update", base: [0], data: [], seq: 1 };

  it("a loop of refused restores is cut off with 1013 after 5 refused syncs", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const raw = openRaw(r, projectId);
    await nth(raw, "sync");
    for (let i = 0; i < 20; i++) send(raw, refused);

    expect(await raw.closed).toEqual({ code: 1013, reason: TOO_MANY_RESTORES_REASON });
    expect(ofType(raw, "sync")).toHaveLength(1 + 5);
    expect(r.yjs.WS_CLOSE_TRY_AGAIN_LATER).toBe(1013);
  });

  it("counts refusals in a sliding window", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    r.yjs._setYjsLimitsForTests({ refusalWindowMs: 300 });
    const raw = openRaw(r, projectId);
    await nth(raw, "sync");

    for (let i = 0; i < 5; i++) send(raw, refused);
    await nth(raw, "sync", 6);
    await sleep(400); // the first five leave the window
    for (let i = 0; i < 5; i++) send(raw, refused);
    await nth(raw, "sync", 11);
    expect(raw.ws.readyState).toBe(WsWebSocket.OPEN);

    send(raw, refused); // a sixth within the window
    expect(await raw.closed).toEqual({ code: 1013, reason: TOO_MANY_RESTORES_REASON });
    expect(ofType(raw, "sync")).toHaveLength(11);
  });

  it("a socket that does not read its syncs is closed with 1013 instead of queuing more", async () => {
    const projectId = await createProject(ownerId, { [FILE]: "x".repeat(512 * 1024) });
    const r = await startServer(SLOW);
    r.yjs._setYjsLimitsForTests({ refusedRestores: 1000, syncBufferedBytes: 64 * 1024 });
    const raw = openRaw(r, projectId);
    await nth(raw, "sync");

    // Each refused sync is about 2 MB of JSON; a client that stops reading
    // fills the kernel's buffers, then the server's.
    raw.ws.pause();
    const sent = 30;
    for (let i = 0; i < sent; i++) send(raw, refused);
    await sleep(500);
    raw.ws.resume();

    expect(await raw.closed).toEqual({ code: 1013, reason: SEND_BUFFER_FULL_REASON });
    expect(ofType(raw, "sync").length).toBeLessThan(1 + sent);
  }, 30_000);
});

// ── v=3 binary frames ─────────────────────────────────────────────────

describe("binary frames", () => {
  it("the sync's stateVector is the server document's, and its size is the update's plus a small frame", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const raw = openRaw(r, projectId, { session: "tab-sv-012345678" });
    let frame: Buffer | undefined;
    raw.ws.on("message", (data, isBinary) => {
      if (isBinary && !frame) frame = data as Buffer;
    });
    const sync = await nth(raw, "sync");
    const serverDoc = r.yjs._docForTests(projectId, FILE)!;
    expect(serverDoc).toBeDefined();
    expect(Buffer.from(sync.stateVector!)).toEqual(Buffer.from(Y.encodeStateVector(serverDoc)));
    expect(sync.full).toBe(true);
    // tag + 3 section length prefixes + the header's actual bytes (the first section)
    const headerBytes = frame!.readUInt32BE(1);
    expect(frame!.length).toBeLessThanOrEqual(
      sync.data!.length + sync.stateVector!.length + headerBytes + 1 + 3 * 4,
    );
  });

  it("a writer's update header without an integer seq is unreadable: 1008", async () => {
    for (const header of ["{}", '{"seq":"7"}']) {
      const projectId = await createProject(ownerId, { [FILE]: INITIAL });
      const r = await startServer(SLOW);
      const raw = openRaw(r, projectId, { session: "tab-hdr-0123456" });
      const doc = docOf(await nth(raw, "sync"));
      const before = Y.encodeStateVector(doc);
      doc.getText("content").insert(0, "X");
      raw.ws.send(buildFrame(2, [Buffer.from(header), Y.encodeStateAsUpdate(doc, before)]));
      expect(await raw.closed, header).toMatchObject({ code: 1008, reason: "Update could not be read" });
      await crash(r);
    }
  });

  it("a read-only socket's binary update is ignored: no ack, no relay, socket kept", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    const r = await startServer(SLOW);
    const viewer = openRaw(r, projectId, { shareToken: readLink });
    const writer = openRaw(r, projectId, { session: "tab-writer-0123" });
    const sync = await nth(viewer, "sync");
    await nth(writer, "sync");
    send(viewer, edit(docOf(sync), (t) => t.insert(0, "HACK"), 1));
    viewer.ws.send(Buffer.from([9, 9, 9]));
    await sleep(300);
    expect(ofType(writer, "update")).toHaveLength(0);
    expect(ofType(viewer, "saved")).toHaveLength(0);
    expect(viewer.ws.readyState).toBe(WsWebSocket.OPEN);
  });

  it("a v=2 or versionless socket is refused before anything is sent", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    for (const query of ["v=2&session=tab-old-0123456", "session=tab-old-0123456"]) {
      const ws = new WsWebSocket(`ws://127.0.0.1:${r.port}/ws/yjs/${projectId}/${FILE}?${query}`, {
        headers: { Cookie: ownerCookie },
      });
      let received = 0;
      ws.on("message", () => received++);
      const close = await new Promise<{ code: number; reason: string }>((resolve) =>
        ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
      );
      expect(close).toEqual({ code: 1008, reason: "This page is out of date. Reload it to keep editing." });
      expect(received).toBe(0);
    }
  });
});

// ── M3: malformed and incomplete updates ──────────────────────────────

describe("updates the server cannot use", () => {
  it("an unreadable update or base closes the sender with 1008", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const header = Buffer.from(JSON.stringify({ seq: 1 }));
    const good = Y.encodeStateAsUpdate(new Y.Doc());
    const frames: Array<[string, Buffer | string]> = [
      ["unknown tag", buildFrame(9, [header, good])],
      ["one section", buildFrame(2, [header])],
      ["four sections", buildFrame(2, [header, good, good, good])],
      ["header not JSON", buildFrame(2, [Buffer.from("nope"), good])],
      ["header not an object", buildFrame(2, [Buffer.from("[1]"), good])],
      ["trailing bytes", Buffer.concat([buildFrame(2, [header, good]), Buffer.from([7])])],
      ["truncated section", buildFrame(2, [header, good]).subarray(0, -1)],
      ["unreadable base", buildFrame(2, [header, good, Buffer.from([255, 255, 255, 255])])],
      ["empty frame", Buffer.alloc(0)],
      ["update as a text frame", JSON.stringify({ type: "update", data: Array.from(good), seq: 1 })],
    ];
    for (const [label, frame] of frames) {
      const raw = openRaw(r, projectId, { session: "tab-bad-0123456" });
      await nth(raw, "sync");
      raw.ws.send(frame);
      expect(await raw.closed, label).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });
      expect(ofType(raw, "saved"), label).toHaveLength(0);
    }
  });

  it("an update with missing dependencies closes the socket with 1008 and is never acknowledged", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    await nth(a, "sync");
    send(a, { ...sameClientGap(), seq: 2 });
    expect(await a.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(a, "saved")).toHaveLength(0);

    // Another tab's save is unaffected: it is acknowledged with its seq.
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    send(b, edit(docOf(await nth(b, "sync")), (t) => t.insert(11, "!"), 1));
    await until(() => disk(projectId) === "Hello world!", "B's edit saved");
    expect((await nth(b, "saved")).seq).toBe(1);
  });
});

// ── M4: sessions with no open socket ──────────────────────────────────

describe("applied seqs", () => {
  it("a session whose socket closed is dropped by the next save, and its saved seq still reported", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: 1000, gcMs: SLOW.gcMs });
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const doc = docOf(await nth(a, "sync"));
    await nth(b, "sync");
    send(b, noop(1));
    await nth(b, "saved"); // acknowledged at once: the document is clean
    send(a, edit(doc, (t) => t.insert(0, "A"), 1));
    await nth(b, "update"); // the server has applied A's edit
    a.ws.terminate();
    await sleep(100);

    // Closed, but its edit is not saved yet: kept.
    const sessions = () => r.yjs._appliedSessionsForTests(projectId, FILE).sort();
    expect(disk(projectId)).toBe(INITIAL);
    expect(sessions()).toEqual([`${ownerId}:tab-a-012345678`, `${ownerId}:tab-b-012345678`]);

    await until(() => disk(projectId) === "AHello world", "saved");
    expect(sessions()).toEqual([`${ownerId}:tab-b-012345678`]);
    const again = openRaw(r, projectId, { session: "tab-a-012345678" });
    expect((await nth(again, "sync")).savedSeq).toBe(1);
  });
});

// ── M2: the save timer ────────────────────────────────────────────────

describe("the save timer", () => {
  it("a throw during a save is logged on one line, and the next edit is saved", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const raw = openRaw(r, projectId, { session: "tab-a-012345678" });
      const doc = docOf(await nth(raw, "sync"));
      thumbnails.throwNext = true;
      send(raw, edit(doc, (t) => t.insert(0, "A"), 1));
      await until(() => error.mock.calls.length > 0, "error logged");
      expect(disk(projectId)).toBe("AHello world");
      expect(error).toHaveBeenCalledTimes(1);
      const line = String(error.mock.calls[0][0]);
      expect(error.mock.calls[0]).toHaveLength(1);
      expect(line).not.toContain("\n");
      expect(line).toContain(JSON.stringify(FILE));
      expect(line).toContain(projectId);

      send(raw, edit(doc, (t) => t.insert(0, "B"), 2));
      await until(() => disk(projectId) === "BAHello world", "next edit saved");
      expect((await nth(raw, "saved", 2)).seq).toBe(2);
    } finally {
      error.mockRestore();
    }
  });
});

// ── incomplete updates are refused at the door ─────────────────

describe("incomplete updates", () => {
  it("a same-client gap (only the second of two changes) closes the socket with 1008, unacknowledged", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const raw = openRaw(r, projectId, { session: "tab-gap-0123456" });
    await nth(raw, "sync");
    send(raw, { ...sameClientGap(), seq: 1 });
    expect(await raw.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(raw, "saved")).toHaveLength(0);
  });

  it("a struct whose origin from another client is missing closes the socket with 1008", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const raw = openRaw(r, projectId, { session: "tab-orig-012345" });
    await nth(raw, "sync");
    send(raw, { ...missingOrigin(), seq: 1 });
    expect(await raw.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(raw, "saved")).toHaveLength(0);
  });

  it.each<[string, () => { type: "update"; data: number[] }]>([
    ["a same-client gap", sameClientGap],
    ["a missing cross-client origin", missingOrigin],
  ])("after %s, other sockets are unaffected and restores still work", async (_label, poison) => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const bad = openRaw(r, projectId, { session: "tab-bad-0123456" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(bad, "sync"), nth(b, "sync")]);

    send(bad, { ...poison(), seq: 1 });
    expect((await bad.closed).code).toBe(1008);
    await sleep(300);
    expect(ofType(b, "update")).toHaveLength(0);

    // An honest update is acknowledged with its seq.
    send(b, edit(docOf(ofType(b, "sync")[0]), (t) => t.insert(11, "!"), 1));
    await until(() => disk(projectId) === "Hello world!", "B's edit saved");
    expect((await nth(b, "saved")).seq).toBe(1);

    // A restore on a fresh sync is accepted, not answered with another sync.
    const c = openRaw(r, projectId, { session: "tab-c-012345678" });
    const sync = await nth(c, "sync");
    const doc = docOf(sync);
    const base = Y.encodeStateVectorFromUpdate(new Uint8Array(sync.data!));
    const ytext = doc.getText("content");
    ytext.delete(0, ytext.length);
    ytext.insert(0, "Restored");
    send(c, { type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)), seq: 1 });
    expect((await nth(c, "restored")).replaced).toBeDefined();
    expect(ofType(c, "sync")).toHaveLength(1);
  });

  it("a partly integrable update: the sender is closed, and others get only what integrated", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const bad = openRaw(r, projectId, { session: "tab-bad-0123456" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    await Promise.all([nth(bad, "sync"), nth(b, "sync")]);
    const bDoc = docOf(ofType(b, "sync")[0]);

    const merged = Y.mergeUpdates([new Uint8Array(integrableInsert("z")), new Uint8Array(sameClientGap().data)]);
    send(bad, { type: "update", data: Array.from(merged), seq: 1 });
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

const MALFORMED_UPDATE_REASON = "Update could not be read";

describe("updates that cannot be read", () => {
  it("an update with a missing dependency leaves nothing pending; nobody else is blamed", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [, bSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    // Structs of the sender's own client starting above the server's state for it.
    const gap = new Uint8Array(sameClientGap().data);
    expect(Y.decodeUpdate(gap).structs[0].id.clock).toBeGreaterThan(0);

    send(a, { type: "update", data: Array.from(gap), seq: 1 });
    expect(await a.closed).toEqual({ code: 1008, reason: INCOMPLETE_UPDATE_REASON });
    expect(ofType(a, "saved")).toHaveLength(0);
    expect(r.yjs._docForTests(projectId, FILE)!.store.pendingStructs).toBeNull();

    // An honest update from a socket opened before it is acknowledged, not refused.
    send(b, edit(docOf(bSync), (t) => t.insert(11, "!"), 7));
    expect((await nth(b, "saved")).seq).toBe(7);
    expect(b.ws.readyState).toBe(WsWebSocket.OPEN);

    // A restore from a new socket is accepted.
    const c = openRaw(r, projectId, { session: "tab-c-012345678" });
    const cSync = await nth(c, "sync");
    const base = Y.encodeStateVectorFromUpdate(new Uint8Array(cSync.data!));
    expect(base.length).toBeGreaterThan(0);
    send(c, restore(cSync, "Hello again", { seq: 1 }));
    await nth(c, "restored");
    expect(c.ws.readyState).toBe(WsWebSocket.OPEN);

    // A socket that syncs afterwards and sends its own edit is not poisoned.
    // (Not its "full state": that holds the server's own structs, which D-028 refuses.)
    const d = openRaw(r, projectId, { session: "tab-d-012345678" });
    const dDoc = docOf(await nth(d, "sync"));
    send(d, edit(dDoc, (t) => t.insert(0, "d"), 3));
    expect((await nth(d, "saved")).seq).toBe(3);
    expect(d.ws.readyState).toBe(WsWebSocket.OPEN);
  });

  it("garbage bytes close the sender with 1008; the server keeps serving others", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [, bSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);

    const garbage = [255, 255, 255, 255];
    expect(() => Y.applyUpdate(new Y.Doc(), new Uint8Array(garbage))).toThrow();
    send(a, { type: "update", data: garbage, seq: 1 });
    expect(await a.closed).toEqual({ code: 1008, reason: MALFORMED_UPDATE_REASON });

    send(b, edit(docOf(bSync), (t) => t.insert(11, "!"), 2));
    expect((await nth(b, "saved")).seq).toBe(2);
    expect(b.ws.readyState).toBe(WsWebSocket.OPEN);
  });
});

// ── awareness has the update relay's limits ────────────────────

describe("awareness relay", () => {
  const aware = { type: "awareness", data: [1, 2, 3] };

  it("a read-only socket's awareness is not relayed; a writer's is", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    const r = await startServer(SLOW);
    const viewer = openRaw(r, projectId, { shareToken: readLink });
    const writer = openRaw(r, projectId, { session: "tab-writer-0123" });
    const other = openRaw(r, projectId, { session: "tab-other-01234" });
    await Promise.all([viewer, writer, other].map((s) => nth(s, "sync")));

    send(viewer, aware);
    await sleep(300);
    expect(ofType(writer, "awareness")).toHaveLength(0);
    expect(ofType(other, "awareness")).toHaveLength(0);

    send(writer, aware);
    await nth(other, "awareness");
    expect(ofType(writer, "awareness")).toHaveLength(0);
  });

  it("a recipient that does not read is closed with 1013; the sender is not", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    try {
      r.yjs._setYjsLimitsForTests({ syncBufferedBytes: 64 * 1024 });
      const a = openRaw(r, projectId, { session: "tab-a-012345678" });
      const b = openRaw(r, projectId, { session: "tab-b-012345678" });
      await Promise.all([nth(a, "sync"), nth(b, "sync")]);

      b.ws.pause();
      const big = Array.from({ length: 40 * 1024 }, () => 7);
      for (let i = 0; i < 60; i++) send(a, { type: "awareness", data: big });
      await sleep(500);
      b.ws.resume();

      expect(await b.closed).toEqual({ code: 1013, reason: SEND_BUFFER_FULL_REASON });
      expect(a.ws.readyState).toBe(WsWebSocket.OPEN);
    } finally {
      r.yjs._setYjsLimitsForTests({ syncBufferedBytes: 8 * 1024 * 1024 });
    }
  }, 30_000);
});

// ── the broadcast is what integrated ───────────────────────────

describe("broadcasts", () => {
  it("relay what integrated, not the raw message; a repeated full state relays nothing", async () => {
    const big = "Hello world\n".repeat(850); // about 10 KB
    const projectId = await createProject(ownerId, { [FILE]: big });
    const r = await startServer(SLOW);
    const a = openRaw(r, projectId, { session: "tab-a-012345678" });
    const b = openRaw(r, projectId, { session: "tab-b-012345678" });
    const [aSync, bSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);
    const aDoc = docOf(aSync);
    const bDoc = docOf(bSync);

    // X is sent and integrated; then A sends ONE update merging X and Y (all
    // under A's own clientID, as D-028 requires). Only Y integrates, so only
    // Y is relayed, not the raw message.
    const aText = aDoc.getText("content");
    const svStart = Y.encodeStateVector(aDoc);
    aText.insert(5, "Q");
    const updateX = Y.encodeStateAsUpdate(aDoc, svStart);
    send(a, { type: "update", data: Array.from(updateX), seq: 1 });
    Y.applyUpdate(bDoc, new Uint8Array((await nth(b, "update")).data!));
    const svX = Y.encodeStateVector(aDoc);
    aText.insert(0, "R".repeat(200));
    const updateY = Y.encodeStateAsUpdate(aDoc, svX);
    const full = Array.from(Y.mergeUpdates([updateX, updateY]));
    send(a, { type: "update", data: full, seq: 2 });
    const relayed = await nth(b, "update", 2);
    expect(relayed.data!.length).toBeLessThan(full.length);
    Y.applyUpdate(bDoc, new Uint8Array(relayed.data!));
    expect(textOf(bDoc)).toBe(textOf(aDoc));

    send(a, { type: "update", data: full, seq: 3 });
    await sleep(300);
    expect(ofType(b, "update")).toHaveLength(2);
  });

  it("a socket that does not read its broadcasts is closed with 1013; the sender is not", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    try {
      r.yjs._setYjsLimitsForTests({ syncBufferedBytes: 64 * 1024 });
      const a = openRaw(r, projectId, { session: "tab-a-012345678" });
      const b = openRaw(r, projectId, { session: "tab-b-012345678" });
      const [aSync] = await Promise.all([nth(a, "sync"), nth(b, "sync")]);
      const aDoc = docOf(aSync);

      b.ws.pause();
      // Each broadcast is about 160 KB of JSON; the kernel's buffers fill, then the server's.
      for (let i = 0; i < 60; i++) {
        const text = String.fromCharCode(97 + (i % 26)).repeat(40 * 1024);
        send(a, edit(aDoc, (t) => t.insert(0, text), i + 1));
      }
      await sleep(500);
      b.ws.resume();

      expect(await b.closed).toEqual({ code: 1013, reason: SEND_BUFFER_FULL_REASON });
      expect(a.ws.readyState).toBe(WsWebSocket.OPEN);
    } finally {
      r.yjs._setYjsLimitsForTests({ syncBufferedBytes: 8 * 1024 * 1024 });
    }
  }, 30_000);
});

// ── every restore counts ───────────────────────────────────────

describe("the restore budget", () => {
  it("5 accepted restores are served; the 6th closes the socket with 1013", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const raw = openRaw(r, projectId, { session: "tab-many-012345" });
    const doc = docOf(await nth(raw, "sync"));
    const restoreOnce = (i: number) => {
      const base = Y.encodeStateVector(doc);
      doc.getText("content").insert(0, String(i));
      send(raw, { type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)), seq: i });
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
    const seen = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW);
    const a = openRaw(r, seen, { session: "tab-seen-012345" });
    const aSync = await nth(a, "sync");
    send(a, restore(aSync, "Hello world!", { seq: 1, ref: aSync.diskHash }));
    expect((await nth(a, "restored")).replaced).toBe(false);
    await until(() => historyOf(seen).length === 1, "one history entry");
    const [plain] = historyOf(seen);
    expect(plain).toMatchObject({ userId: ownerId, source: "edit", summary: null });
    expect(patched(INITIAL, plain)).toBe("Hello world!");

    // The same restore with no ref, after someone else's unsaved typing.
    const unseen = await createProject(ownerId, { [FILE]: INITIAL });
    const t = openRaw(r, unseen);
    send(t, edit(docOf(await nth(t, "sync")), (text) => text.insert(0, "X"), 1));
    const b = openRaw(r, unseen, { session: "tab-unseen-01234" });
    const bSync = await nth(b, "sync");
    send(b, restore(bSync, "Hello world!", { seq: 1 }));
    expect((await nth(b, "restored")).replaced).toBe(true);
    await until(() => historyOf(unseen).length === 2, "two history entries");
    const entries = historyOf(unseen);
    const typed = entries.find((e) => e.summary === null)!;
    const restored = entries.find((e) => e.summary === RESTORE_SUMMARY)!;
    expect(restored).toBeDefined();
    expect(restored.groupId).not.toBe(typed.groupId);
  });
});

// ── flush a project's documents ────────────────────────────────

describe("flushProjectDocs", () => {
  it("saves the project's dirty documents at once, and only those", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const other = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(SLOW); // no save timer runs during the test
    r.yjs._setYjsTimersForTests({ saveMs: 60_000 });

    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    const watcher = openRaw(r, projectId, { session: "tab-watch-01234" });
    const o = openRaw(r, other, { session: "tab-o-012345678" });
    const oWatcher = openRaw(r, other, { session: "tab-ow-01234567" });
    const [wSync] = await Promise.all([nth(w, "sync"), nth(watcher, "sync"), nth(o, "sync"), nth(oWatcher, "sync")]);
    send(w, edit(docOf(wSync), (t) => t.insert(11, "!"), 1));
    send(o, edit(docOf(await nth(o, "sync")), (t) => t.insert(11, "?"), 1));
    await Promise.all([nth(watcher, "update"), nth(oWatcher, "update")]); // both applied
    expect(disk(projectId)).toBe(INITIAL);

    r.yjs.flushProjectDocs(projectId);
    expect(disk(projectId)).toBe("Hello world!");
    expect(disk(other)).toBe(INITIAL);
    const saved = await nth(w, "saved");
    expect(saved.seq).toBe(1);
    expect(saved.diskHash).toBe(hash("Hello world!"));

    // Nothing dirty: nothing written.
    const path = resolveProjectPath(projectId, FILE);
    const before = statSync(path).mtimeMs;
    await sleep(50);
    r.yjs.flushProjectDocs(projectId);
    expect(disk(projectId)).toBe("Hello world!");
    expect(statSync(path).mtimeMs).toBe(before);
    expect(disk(other)).toBe(INITIAL);
  });
});

// ── C-sec (D-028): a tab's own changes only, and only text ────────────

const FOREIGN_CLIENT_REASON = "Update contains another tab's changes";
const NON_TEXT_REASON = "Update changes something other than the file's text";

function varUint(n: number): number[] {
  const out: number[] = [];
  while (n > 127) {
    out.push(128 | (n & 127));
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

/** A v1 update holding one GC struct: `len` clocks of `client`, from `clock`; no deletes. */
function gcUpdate(client: number, clock: number, len: number): number[] {
  return [...varUint(1), ...varUint(1), ...varUint(client), ...varUint(clock), 0, ...varUint(len), 0];
}

describe("client-ID ownership and text-only updates", () => {
  /** Server text of the file, from the in-memory document. */
  const serverText = (r: Running, projectId: string) => r.yjs._docForTests(projectId, FILE)!.getText("content").toString();

  it("a tab cannot occupy another tab's clock range: W is closed 1008 and V's keystroke still lands", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const v = openRaw(r, projectId, { session: "tab-v-012345678" });
    const vdoc = docOf(await nth(v, "sync"));
    send(v, edit(vdoc, (t) => t.insert(11, "1"), 1));
    await nth(v, "saved");
    const w = openRaw(r, projectId, { session: "tab-w-012345678" });
    await nth(w, "sync");
    const vClock = Y.decodeStateVector(Y.encodeStateVector(vdoc)).get(vdoc.clientID)!;
    send(w, { type: "update", data: gcUpdate(vdoc.clientID, vClock, 1000), seq: 1 });
    expect(await w.closed).toEqual({ code: 1008, reason: FOREIGN_CLIENT_REASON });
    expect(ofType(w, "saved")).toHaveLength(0);

    // Before the fix: V's next keystroke was acknowledged but missing from the
    // server's text (its clock was already "known" through W's GC).
    send(v, edit(vdoc, (t) => t.insert(12, "2"), 2));
    await until(() => disk(projectId) === "Hello world12", "V's keystroke saved");
    expect(serverText(r, projectId)).toBe("Hello world12");
    expect((await nth(v, "saved", 2)).seq).toBe(2);
  });

  it("non-text updates are refused: 1008, no relay, no new roots, no growth, and V keeps editing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const v = openRaw(r, projectId, { session: "tab-v-012345678" });
    const vdoc = docOf(await nth(v, "sync"));
    const serverDoc = r.yjs._docForTests(projectId, FILE)!;
    const sizeBefore = Y.encodeStateAsUpdate(serverDoc).length;
    const relaysBefore = ofType(v, "update").length;

    const attacks: Array<[string, (d: Y.Doc) => void]> = [
      ["root map", (d) => d.getMap("x").set("a", 1)],
      ["format", (d) => d.getText("content").insert(0, "a", { bold: true })],
      ["embed", (d) => d.getText("content").insertEmbed(0, { a: 1 })],
    ];
    for (let i = 0; i < 21; i++) {
      const [label, make] = attacks[i % 3];
      const d = docOf(await nth(v, "sync"));
      make(d);
      const w = openRaw(r, projectId, { session: `tab-w-${String(i).padStart(10, "0")}` });
      await nth(w, "sync");
      send(w, { type: "update", data: Array.from(Y.encodeStateAsUpdate(d, Y.encodeStateVector(docOf(await nth(w, "sync"))))), seq: 1 });
      expect(await w.closed, label).toEqual({ code: 1008, reason: NON_TEXT_REASON });
    }
    expect(ofType(v, "update")).toHaveLength(relaysBefore);
    expect([...serverDoc.share.keys()]).toEqual(["content"]);
    expect(Y.encodeStateAsUpdate(serverDoc).length).toBe(sizeBefore);

    send(v, edit(vdoc, (t) => t.insert(11, "!"), 1));
    await until(() => disk(projectId) === "Hello world!", "V's edit saved");
    expect((await nth(v, "saved")).seq).toBe(1);
  });
});
