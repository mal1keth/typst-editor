// Reconnecting a collaborative editor must never double the document's text
// (docs/reconnect-duplication-2026-12-04.md). These tests drive the real web
// client (apps/web/src/lib/collaboration/yjs-setup.ts) against the real
// websocket server. A server restart is simulated by dropping every socket and
// every in-memory document, then loading the server's modules afresh.
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import WsWebSocket, { type WebSocketServer } from "ws";
import * as Y from "yjs";
import { GUEST_MAX_FILE_BYTES } from "../src/lib/guest.js";
import { deleteProjectFile, readProjectFile, writeProjectFile } from "../src/lib/storage.js";
import {
  addCollaborator,
  authCookie,
  createGuest,
  createProject,
  createShareLink,
  createUser,
} from "./helpers.js";

type YjsServer = typeof import("../src/ws/yjs-server.js");

const FILE = "main.typ";
const INITIAL = "Hello world";
/** Short save and GC delays, so a test need not wait 5 s or 60 s. */
const FAST = { saveMs: 200, gcMs: 200 };
/** Long enough that nothing is saved or dropped during a test. */
const SLOW = { saveMs: 60_000, gcMs: 60_000 };
/** The web client reconnects 2 s after a socket closes; allow for that. */
const RECONNECT_WAIT_MS = 5000;
const OUT_OF_DATE_REASON = "This page is out of date. Reload it to keep editing.";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` passes; throws after `ms`. */
async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

/** Waits until `check` passes or `ms` runs out, so the assertion after it reports what it saw. */
async function settle(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
}

// ── The browser side ──────────────────────────────────────────────────

/** The parts of yjs-setup.ts these tests use. */
interface ClientCollab {
  ytext: { toString(): string };
  ws: TestSocket | null;
  connected: boolean;
  destroy(): void;
}
interface ClientModule {
  setupCollaboration(
    projectId: string,
    filePath: string,
    initialContent: string,
    onRemoteUpdate: (content: string) => void,
    onConnectionChange: (connected: boolean, peerCount: number) => void,
    onPresenceChange?: (users: unknown[]) => void,
    shareToken?: string,
    onTooLarge?: (reason: string) => void,
    onReplaced?: (content: string) => void,
  ): ClientCollab;
  applyLocalChange(state: ClientCollab, changes: unknown): void;
}

// A computed path, so that the server's type-check (rootDir apps/server, no
// DOM types) does not try to compile the web app's file.
const CLIENT_MODULE = fileURLToPath(new URL("../../web/src/lib/collaboration/yjs-setup.ts", import.meta.url));
let client: ClientModule;

/** The page's location, read by the client to build its socket URL. */
const browserWindow = { location: { protocol: "http:", host: "" } };
let ownerId: string;
let ownerCookie: string;

/** Delay before the client handles each message from the server (network latency). */
let messageDelayMs = 0;
/** New sockets start held: the client handles nothing from the server until release(). */
let holdNewSockets = false;
/** A socket that sends a based update (a restore) is held right after, so its answer waits. */
let holdAfterRestore = false;
/** Based updates (restores) are recorded but never reach the server, as if lost. */
let loseRestores = false;
const onmessageAttribute = Object.getOwnPropertyDescriptor(WsWebSocket.prototype, "onmessage")!;

/**
 * A JSON message from the server. `sync` and `update` carry an encoded Y
 * update; `sync` also the document's lineage, savedSeq and missing; `saved`
 * the lineage and seq.
 */
interface ServerMessage {
  type: string;
  data: number[];
  lineage?: string;
  savedSeq?: number;
  missing?: boolean;
  seq?: number;
}

/** A JSON message from the client: an `update` with its seq, and `base` if it is a restore. */
interface ClientMessage {
  type: string;
  data?: number[];
  seq?: number;
  base?: number[];
}

/**
 * The browser's WebSocket, as the client sees it: sends the owner's session
 * cookie (none on a share link), and records what the client sent and when it
 * handled each message from the server.
 */
class TestSocket extends WsWebSocket {
  /** Messages from the server, in order of arrival. */
  readonly received: ServerMessage[] = [];
  /** Messages the client sent. */
  readonly sent: ClientMessage[] = [];
  /** "sent:<type>" and "handled:<type>", in the order the client did them. */
  readonly log: string[] = [];
  /** While held, messages from the server wait here for release(). */
  private held = holdNewSockets;
  private readonly queued: Array<() => void> = [];

  /** Lets the client handle the messages held so far, and later ones as they come. */
  release(): void {
    this.held = false;
    for (const deliver of this.queued.splice(0)) deliver();
  }

  constructor(url: string) {
    super(url, { headers: url.includes("shareToken=") ? {} : { Cookie: ownerCookie } });
    this.on("message", (data) => this.received.push(JSON.parse(String(data))));
    // The client sets onmessage once; wrap its handler to delay and log it.
    Object.defineProperty(this, "onmessage", {
      get: () => onmessageAttribute.get!.call(this),
      set: (handler: ((event: { data: unknown }) => void) | null) => {
        const wrapped =
          handler &&
          ((event: { data: unknown }) => {
            const run = () => {
              this.log.push(`handled:${JSON.parse(String(event.data)).type}`);
              handler.call(this, event);
            };
            const deliver = () => {
              if (messageDelayMs > 0) setTimeout(run, messageDelayMs);
              else run();
            };
            if (this.held) this.queued.push(deliver);
            else deliver();
          });
        onmessageAttribute.set!.call(this, wrapped);
      },
    });
  }

  override send(data: Parameters<WsWebSocket["send"]>[0], ...rest: unknown[]): void {
    const msg: ClientMessage = JSON.parse(String(data));
    const restore = msg.type === "update" && msg.base !== undefined;
    this.sent.push(msg);
    this.log.push(restore ? "sent:restore" : `sent:${msg.type}`);
    if (restore && holdAfterRestore) this.held = true;
    if (restore && loseRestores) return;
    (super.send as (...args: unknown[]) => void)(data, ...rest);
  }
}

const clients: ClientCollab[] = [];

interface Client {
  collab: ClientCollab;
  /** Texts the client passed to onReplaced. */
  replaced: string[];
}

function openClient(
  projectId: string,
  opts: { shareToken?: string; onOpen?: () => void } = {},
): Client {
  const replaced: string[] = [];
  let wasConnected = false;
  const collab = client.setupCollaboration(
    projectId,
    FILE,
    "",
    () => {},
    (connected) => {
      if (connected && !wasConnected) opts.onOpen?.();
      wasConnected = connected;
    },
    undefined,
    opts.shareToken,
    undefined,
    (text) => replaced.push(text),
  );
  clients.push(collab);
  return { collab, replaced };
}

/** Replaces [from, to) with `text`, as the editor would report it: a CodeMirror ChangeSet. */
function edit(collab: ClientCollab, from: number, to: number, text: string): void {
  const changes = {
    iterChanges(
      cb: (fromA: number, toA: number, fromB: number, toB: number, inserted: { toString(): string }) => void,
    ) {
      cb(from, to, from, from + text.length, { toString: () => text });
    },
  };
  client.applyLocalChange(collab, changes);
}

/** Types `text` at `at`. */
function type(collab: ClientCollab, at: number, text: string): void {
  edit(collab, at, at, text);
}

/** The client has handled the sync on its current socket. */
function synced(collab: ClientCollab): boolean {
  return !!collab.ws && collab.ws.log.includes("handled:sync");
}

/** The client has handled the sync on a socket newer than `before`. */
function resynced(collab: ClientCollab, before: TestSocket | null): boolean {
  return collab.ws !== before && synced(collab);
}

/** A socket newer than `before` has received its sync (handled or not). */
function syncArrived(collab: ClientCollab, before: TestSocket | null): boolean {
  return !!collab.ws && collab.ws !== before && collab.ws.received.some((m) => m.type === "sync");
}

/** The server has acknowledged a save on the client's current socket. */
function savedAck(collab: ClientCollab): boolean {
  return !!collab.ws && collab.ws.received.some((m) => m.type === "saved");
}

function lineageOf(socket: TestSocket | null): unknown {
  return socket?.received.find((m) => m.type === "sync")?.lineage;
}

const disk = (projectId: string) => readProjectFile(projectId, FILE);
const updatesSent = (socket: TestSocket) => socket.sent.filter((m) => m.type === "update");

// ── The server side ───────────────────────────────────────────────────

interface Running {
  server: ServerType;
  wss: WebSocketServer;
  yjs: YjsServer;
  port: number;
}
let running: Running | null = null;

/** Starts the websocket server on `port` (0: any), from freshly loaded modules after a crash. */
async function startServer(port: number, delays: { saveMs: number; gcMs: number }): Promise<Running> {
  const { createYjsWebSocket } = await import("../src/ws/yjs-route.js");
  const yjs: YjsServer = await import("../src/ws/yjs-server.js");
  yjs._setYjsTimersForTests(delays);
  const app = new Hono();
  const { injectWebSocket, wss } = createYjsWebSocket(app);
  let server!: ServerType;
  const actual = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  });
  injectWebSocket(server);
  browserWindow.location.host = `127.0.0.1:${actual}`;
  running = { server, wss, yjs, port: actual };
  return running;
}

/**
 * A crash: every socket drops, and the documents in memory go with the
 * process, unsaved changes included. The next startServer loads the server's
 * modules afresh, as a new process would.
 */
async function crash(r: Running): Promise<void> {
  const closed = new Promise<void>((resolve) => r.server.close(() => resolve()));
  for (const ws of r.wss.clients) ws.terminate();
  await sleep(50); // the server's close handlers run first; the drop clears what they schedule
  r.yjs._dropAllDocsForTests();
  await Promise.race([closed, sleep(1000)]);
  vi.resetModules();
  running = null;
}

interface RawSocket {
  ws: WsWebSocket;
  /** Resolves with the first message of `type`, already received or yet to come within `ms`. */
  next(type: string, ms?: number): Promise<ServerMessage>;
}

interface RawOptions {
  /** Sent as `session=` if given. */
  session?: string;
  /** The owner's by default. */
  cookie?: string;
  /** FILE by default. */
  file?: string;
}

/** A bare socket with the current protocol version. */
function openRaw(r: Running, projectId: string, opts: RawOptions = {}): RawSocket {
  const { session, cookie = ownerCookie, file = FILE } = opts;
  const query = session === undefined ? "v=2" : `v=2&session=${encodeURIComponent(session)}`;
  const ws = new WsWebSocket(`ws://127.0.0.1:${r.port}/ws/yjs/${projectId}/${file}?${query}`, {
    headers: { Cookie: cookie },
  });
  const messages: ServerMessage[] = [];
  const waiting: Array<{ type: string; resolve: (msg: ServerMessage) => void }> = [];
  ws.on("message", (data) => {
    const msg: ServerMessage = JSON.parse(String(data));
    messages.push(msg);
    for (const w of waiting.filter((w) => w.type === msg.type)) {
      waiting.splice(waiting.indexOf(w), 1);
      w.resolve(msg);
    }
  });
  const closed = new Promise<never>((_, reject) =>
    ws.on("close", (code) => reject(new Error(`closed with ${code}`))),
  );
  closed.catch(() => {});
  return {
    ws,
    next(type, ms = 3000) {
      const seen = messages.find((m) => m.type === type);
      if (seen) return Promise.resolve(seen);
      return Promise.race([
        new Promise<ServerMessage>((resolve) => waiting.push({ type, resolve })),
        closed,
        sleep(ms).then(() => Promise.reject(new Error(`timeout: no ${type} message`))),
      ]);
    },
  };
}

/** The server's current text, as a new socket's sync shows it. */
async function serverText(r: Running, projectId: string): Promise<string> {
  const raw = openRaw(r, projectId);
  try {
    const sync = await raw.next("sync");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(sync.data));
    return doc.getText("content").toString();
  } finally {
    raw.ws.terminate();
  }
}

beforeAll(async () => {
  ownerId = await createUser("Owner");
  ownerCookie = await authCookie(ownerId);
  (globalThis as Record<string, unknown>).window = browserWindow;
  (globalThis as Record<string, unknown>).WebSocket = TestSocket;
  client = (await import(/* @vite-ignore */ CLIENT_MODULE)) as ClientModule;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.destroy();
  messageDelayMs = 0;
  holdNewSockets = false;
  holdAfterRestore = false;
  loseRestores = false;
  if (running) await crash(running);
});

// ── Tests ─────────────────────────────────────────────────────────────

describe("the server lost its copy of the document while the tab was away", () => {
  it("restart after the tab's edits were saved: no doubling", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab: a, replaced } = openClient(projectId);
    await until(() => synced(a), "first sync");
    expect(a.ytext.toString()).toBe(INITIAL);

    type(a, 11, "!");
    await until(() => savedAck(a), "saved");
    expect(disk(projectId)).toBe("Hello world!");

    const before = a.ws;
    await crash(r);
    await startServer(r.port, FAST);
    await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);

    type(a, 12, "?");
    await settle(() => disk(projectId) === "Hello world!?");
    expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({
      ytext: "Hello world!?",
      disk: "Hello world!?",
    });
    expect(replaced).toEqual([]); // same text: the editor is left alone
  });

  it("the server dropped the document (GC) after the tab's socket closed: no doubling", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab: a, replaced } = openClient(projectId);
    await until(() => synced(a), "first sync");

    type(a, 11, "!");
    await until(() => savedAck(a), "saved");
    expect(disk(projectId)).toBe("Hello world!");

    const before = a.ws!;
    before.terminate();
    await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
    await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);

    type(a, 12, "?");
    await settle(() => disk(projectId) === "Hello world!?");
    expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({
      ytext: "Hello world!?",
      disk: "Hello world!?",
    });
    expect(replaced).toEqual([]); // same text: the editor is left alone
  });

  it("a crash before the server saved the tab's edits: the tab's text is restored, not doubled", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");

    type(a, 11, "!");
    await until(() => a.ws!.log.includes("sent:update"), "edit sent");
    await sleep(100); // the server applies it, but does not save it yet
    expect(disk(projectId)).toBe(INITIAL);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.ws;
      await crash(r);
      await startServer(r.port, FAST);
      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);

      // No keystroke needed: the tab sends its text right after the sync.
      await settle(() => disk(projectId) === "Hello world!");
      expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!",
        disk: "Hello world!",
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("restoring the tab's text into a rebuilt document", () => {
  it("keeps an emoji whole where the two texts part inside it", async () => {
    // 😀 and 😃 share their first UTF-16 unit. A replace that kept it as
    // common prefix would split both pairs, and Yjs would store U+FFFD.
    const projectId = await createProject(ownerId, { [FILE]: "a😀b" });
    const r = await startServer(0, SLOW);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");

    edit(a, 1, 3, "😃");
    await until(() => a.ws!.log.includes("sent:update"), "edit sent");
    await sleep(100);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.ws;
      await crash(r);
      await startServer(r.port, FAST);
      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
      await settle(() => disk(projectId) === "a😃b");
      expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({ ytext: "a😃b", disk: "a😃b" });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("edits made while disconnected", () => {
  it("reach the server on reconnect to the same document, with no keystroke after", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const { collab: a, replaced } = openClient(projectId);
    await until(() => synced(a), "first sync");

    const before = a.ws!;
    before.terminate();
    await until(() => a.ws === null, "disconnected");
    type(a, 11, "!");

    await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
    expect(lineageOf(a.ws)).toBe(lineageOf(before)); // the server kept its document
    expect(replaced).toEqual([]); // the merge changed nothing the tab did not have
    await settle(() => disk(projectId) === "Hello world!");
    expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({
      ytext: "Hello world!",
      disk: "Hello world!",
    });
    expect(await serverText(r, projectId)).toBe("Hello world!");
  });

  it("reach the server on reconnect after a restart, with no keystroke after", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");
    type(a, 11, "!");
    await until(() => savedAck(a), "saved");
    expect(disk(projectId)).toBe("Hello world!");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.ws;
      await crash(r);
      await until(() => a.ws === null, "disconnected");
      type(a, 12, "?");

      const r2 = await startServer(r.port, FAST);
      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
      expect(lineageOf(a.ws)).not.toBe(lineageOf(before));
      await settle(() => disk(projectId) === "Hello world!?");
      expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!?",
        disk: "Hello world!?",
      });
      expect(await serverText(r2, projectId)).toBe("Hello world!?");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the document changed elsewhere while the tab was away", () => {
  it("a tab with nothing unsaved takes the server's text and asks the editor to show it", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "A's first sync");
    type(a.collab, 11, " A");
    await until(() => savedAck(a.collab), "A's edit saved");
    expect(disk(projectId)).toBe("Hello world A");

    // A goes away; the server forgets the document; B edits it.
    const before = a.collab.ws!;
    before.terminate();
    await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
    const b = openClient(projectId);
    await until(() => synced(b.collab), "B's sync");
    type(b.collab, 0, "B ");
    await until(() => savedAck(b.collab), "B's edit saved");
    expect(disk(projectId)).toBe("B Hello world A");
    expect(a.collab.connected).toBe(false); // still away: the test is about a new document

    await until(() => resynced(a.collab, before), "A reconnects", RECONNECT_WAIT_MS);
    expect(a.collab.ytext.toString()).toBe("B Hello world A");
    expect(a.replaced).toEqual(["B Hello world A"]);
    expect(a.collab.ws!.sent.filter((m) => m.type === "update")).toHaveLength(0);

    await sleep(FAST.saveMs * 3);
    expect(disk(projectId)).toBe("B Hello world A");
    expect(b.collab.ytext.toString()).toBe("B Hello world A");
    expect(b.replaced).toEqual([]);
  });

  it("a read-only share-link viewer takes the server's text after a restart and sends nothing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    const r = await startServer(0, FAST);
    const v = openClient(projectId, { shareToken: readLink });
    await until(() => synced(v.collab), "first sync");
    expect(v.collab.ytext.toString()).toBe(INITIAL);

    const before = v.collab.ws!;
    await crash(r);
    writeProjectFile(projectId, FILE, "Hello there"); // changed on disk while the server was down
    const r2 = await startServer(r.port, FAST);
    await until(() => resynced(v.collab, before), "reconnect", RECONNECT_WAIT_MS);

    expect(v.collab.ytext.toString()).toBe("Hello there");
    expect(v.replaced).toEqual(["Hello there"]);
    for (const socket of [before, v.collab.ws!]) {
      expect(socket.sent.filter((m) => m.type === "update")).toHaveLength(0);
    }
    expect(await serverText(r2, projectId)).toBe("Hello there");
    expect(disk(projectId)).toBe("Hello there");
  });
});

describe("the server saved the tab's edits, but the acknowledgement was lost", () => {
  /**
   * Types " A" and drops the socket once the server has the edit but before
   * it saves it, so the save's acknowledgement has no socket to go to.
   */
  async function editThenDropBeforeSave(projectId: string, a: ClientCollab): Promise<TestSocket> {
    type(a, 11, " A");
    await until(() => a.ws!.log.includes("sent:update"), "edit sent");
    await sleep(50); // the server applies it
    const socket = a.ws!;
    expect(savedAck(a)).toBe(false);
    expect(disk(projectId)).toBe(INITIAL);
    socket.terminate();
    return socket;
  }

  /** The server forgets the document, the file changes on disk, and the tab comes back. */
  async function changedElsewhereWhileAway(r: Running, projectId: string, a: Client): Promise<void> {
    r.yjs._setYjsTimersForTests({ gcMs: 100 });
    const before = a.collab.ws!;
    before.terminate();
    await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
    writeProjectFile(projectId, FILE, "Changed elsewhere");
    await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
  }

  it("the GC's final save wrote them, then the file changed elsewhere: the tab takes the server's text", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    // The document is dropped 100 ms after the socket closes, before its
    // 1 s save timer: the GC's final save writes the edit, with no socket open.
    const r = await startServer(0, { saveMs: 1000, gcMs: 100 });
    const a = openClient(projectId);
    await until(() => synced(a.collab), "A's first sync");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = await editThenDropBeforeSave(projectId, a.collab);
      await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
      expect(disk(projectId)).toBe("Hello world A");

      r.yjs._setYjsTimersForTests(FAST);
      const b = openClient(projectId);
      await until(() => synced(b.collab), "B's sync");
      type(b.collab, 0, "B ");
      await until(() => savedAck(b.collab), "B's edit saved");
      expect(disk(projectId)).toBe("B Hello world A");
      expect(a.collab.connected).toBe(false); // still away

      await until(() => resynced(a.collab, before), "A reconnects", RECONNECT_WAIT_MS);
      await sleep(FAST.saveMs * 3);
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "B Hello world A",
        disk: "B Hello world A",
      });
      expect(a.replaced).toEqual(["B Hello world A"]);
      expect(a.collab.ws!.sent.filter((m) => m.type === "update")).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("the save ran while the tab was away from the same document: later, it takes the server's text", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: 300, gcMs: SLOW.gcMs });
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await editThenDropBeforeSave(projectId, a.collab);
      await until(() => disk(projectId) === "Hello world A", "saved while away");
      await until(() => resynced(a.collab, first), "A reconnects", RECONNECT_WAIT_MS);
      expect(lineageOf(a.collab.ws)).toBe(lineageOf(first)); // the server kept its document
      const back = a.collab.ws!;

      await changedElsewhereWhileAway(r, projectId, a);
      await sleep(FAST.saveMs * 3);
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Changed elsewhere",
        disk: "Changed elsewhere",
      });
      expect(a.replaced).toEqual(["Changed elsewhere"]);
      expect(warn).not.toHaveBeenCalled();
      // The sync said the edit was saved, so there was nothing to resend.
      expect(back.sent.filter((m) => m.type === "update")).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("the tab came back before the save: the save is acknowledged on its new socket", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    // Saved 3 s after the edit: after the client's 2 s reconnect.
    const r = await startServer(0, { saveMs: 3000, gcMs: SLOW.gcMs });
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await editThenDropBeforeSave(projectId, a.collab);
      await until(() => resynced(a.collab, first), "A reconnects", RECONNECT_WAIT_MS);
      expect(disk(projectId)).toBe(INITIAL); // not saved yet
      await until(() => savedAck(a.collab), "saved");
      expect(disk(projectId)).toBe("Hello world A");

      r.yjs._setYjsTimersForTests({ saveMs: FAST.saveMs });
      await changedElsewhereWhileAway(r, projectId, a);
      await sleep(FAST.saveMs * 3);
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Changed elsewhere",
        disk: "Changed elsewhere",
      });
      expect(a.replaced).toEqual(["Changed elsewhere"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("after a restart the file already had the tab's text (an HTTP save): the resend is acknowledged at once", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      type(a.collab, 11, " A");
      await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");
      await sleep(50);
      // The owner's HTTP save writes the editor's text; the Yjs save never runs.
      writeProjectFile(projectId, FILE, "Hello world A");
      const before = a.collab.ws;
      await crash(r);
      const r2 = await startServer(r.port, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      const back = a.collab.ws!;
      await settle(() => back.received.some((m) => m.type === "saved"), 1000);

      await changedElsewhereWhileAway(r2, projectId, a);
      await sleep(FAST.saveMs * 3);
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Changed elsewhere",
        disk: "Changed elsewhere",
      });
      expect(a.replaced).toEqual(["Changed elsewhere"]);
      expect(warn).not.toHaveBeenCalled();
      // The resend changed nothing on the server, so no save ran: the ack came at once.
      expect(back.received.filter((m) => m.type === "saved")).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("sessions", () => {
  /** Sends `session`'s change `seq` (a no-op update) and waits for its acknowledgement. */
  async function ack(
    r: Running,
    projectId: string,
    session: string,
    seq: number,
    opts: RawOptions = {},
  ): Promise<void> {
    const raw = openRaw(r, projectId, { ...opts, session });
    try {
      await raw.next("sync");
      const empty = Y.encodeStateAsUpdate(new Y.Doc());
      raw.ws.send(JSON.stringify({ type: "update", data: Array.from(empty), seq }));
      expect((await raw.next("saved")).seq).toBe(seq);
    } finally {
      raw.ws.terminate();
    }
  }

  /** The savedSeq a new socket for `session` is told in its sync. */
  async function savedSeqFor(
    r: Running,
    projectId: string,
    session: string,
    opts: RawOptions = {},
  ): Promise<unknown> {
    const raw = openRaw(r, projectId, { ...opts, session });
    try {
      return (await raw.next("sync")).savedSeq;
    } finally {
      raw.ws.terminate();
    }
  }

  it("a socket's acknowledged changes are told to the next socket of the same session", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    await ack(r, projectId, "tab-one-0123456789", 7);
    expect(await savedSeqFor(r, projectId, "tab-one-0123456789")).toBe(7);
    expect(await savedSeqFor(r, projectId, "tab-two-0123456789")).toBeUndefined();

    // Kept after the server drops the document; lost on a restart.
    await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
    expect(await savedSeqFor(r, projectId, "tab-one-0123456789")).toBe(7);
    await crash(r);
    const r2 = await startServer(r.port, FAST);
    expect(await savedSeqFor(r2, projectId, "tab-one-0123456789")).toBeUndefined();
  });

  it.each([
    ["too short", "abc"],
    ["not an id", "bad session!"],
    ["too long", "x".repeat(65)],
  ])("a session that is %s is replaced by one the server makes up", async (_label, session) => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    await ack(r, projectId, session, 3);
    expect(await savedSeqFor(r, projectId, session)).toBeUndefined();
  });

  it("a save skipped over a guest cap is not acknowledged later as on disk", async () => {
    const guest = await createGuest();
    const cookie = await authCookie(guest);
    const atCap = "é".repeat(GUEST_MAX_FILE_BYTES / 2);
    const projectId = await createProject(guest, { [FILE]: atCap });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // One more character: the save is skipped and the socket closed (1009).
      const first = openRaw(r, projectId, { session: "guest-tab-one", cookie });
      const sync = await first.next("sync");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(sync.data));
      const before = Y.encodeStateVector(doc);
      doc.getText("content").insert(0, "y");
      const update = Y.encodeStateAsUpdate(doc, before);
      first.ws.send(JSON.stringify({ type: "update", data: Array.from(update), seq: 1 }));
      const code = await new Promise<number>((resolve) => first.ws.on("close", resolve));
      expect(code).toBe(1009);

      // The document is still in memory, clean but not on disk: a resend of
      // the same change must not be acknowledged.
      const second = openRaw(r, projectId, { session: "guest-tab-two", cookie });
      expect((await second.next("sync")).savedSeq).toBeUndefined();
      second.ws.send(JSON.stringify({ type: "update", data: Array.from(update), seq: 1 }));
      await expect(second.next("saved", 500)).rejects.toThrow("timeout");
      second.ws.terminate();
      expect(await savedSeqFor(r, projectId, "guest-tab-one", { cookie })).toBeUndefined();
      expect(readProjectFile(projectId, FILE)).toBe(atCap);
    } finally {
      warn.mockRestore();
    }
  });

  it("a session id is per user: another user sending it does not change what the first is told", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const writer = await createUser("Writer");
    await addCollaborator(projectId, writer, "write");
    const writerCookie = await authCookie(writer);
    const r = await startServer(0, FAST);
    await ack(r, projectId, "same-session-id", 7);
    await ack(r, projectId, "same-session-id", 100, { cookie: writerCookie });

    expect(await savedSeqFor(r, projectId, "same-session-id")).toBe(7);
    expect(await savedSeqFor(r, projectId, "same-session-id", { cookie: writerCookie })).toBe(100);
  });

  it("a file that is not on disk is not acknowledged as saved until it is written", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const raw = openRaw(r, projectId, { session: "new-file-tab", file: "new.typ" });
    try {
      const sync = await raw.next("sync");
      expect(sync.missing).toBe(true);
      const empty = Y.encodeStateAsUpdate(new Y.Doc());
      raw.ws.send(JSON.stringify({ type: "update", data: Array.from(empty), seq: 1 }));
      await expect(raw.next("saved", 500)).rejects.toThrow("timeout");

      const doc = new Y.Doc();
      doc.getText("content").insert(0, "new");
      raw.ws.send(JSON.stringify({ type: "update", data: Array.from(Y.encodeStateAsUpdate(doc)), seq: 2 }));
      expect((await raw.next("saved")).seq).toBe(2);
      expect(readProjectFile(projectId, "new.typ")).toBe("new");
    } finally {
      raw.ws.terminate();
    }
  });

  it("remembers sessions for a bounded number of files, forgetting the one saved longest ago", async () => {
    const files = ["f0.typ", "f1.typ", "f2.typ", "f3.typ"];
    const projectId = await createProject(ownerId, Object.fromEntries(files.map((f) => [f, "x"])));
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    r.yjs._setSavedSeqsDocLimitForTests(3);
    await ack(r, projectId, "tab-0123456789", 1, { file: "f0.typ" });
    await ack(r, projectId, "tab-0123456789", 1, { file: "f1.typ" });
    await ack(r, projectId, "tab-0123456789", 1, { file: "f2.typ" });
    await ack(r, projectId, "tab-0123456789", 2, { file: "f0.typ" }); // saved again: now the most recent
    await ack(r, projectId, "tab-0123456789", 1, { file: "f3.typ" });

    const told = async (file: string) => savedSeqFor(r, projectId, "tab-0123456789", { file });
    expect([await told("f0.typ"), await told("f1.typ"), await told("f2.typ"), await told("f3.typ")]).toEqual([
      2,
      undefined,
      1,
      1,
    ]);
  });

  it("remembers at most 100 sessions per file, forgetting the one saved longest ago", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const session = (i: number) => `session-${String(i).padStart(3, "0")}`;
    for (let i = 0; i < 100; i++) await ack(r, projectId, session(i), 1);
    await ack(r, projectId, session(0), 2); // saved again: now the most recent
    await ack(r, projectId, session(100), 1);

    expect(await savedSeqFor(r, projectId, session(0))).toBe(2);
    expect(await savedSeqFor(r, projectId, session(1))).toBeUndefined();
    expect(await savedSeqFor(r, projectId, session(2))).toBe(1);
    expect(await savedSeqFor(r, projectId, session(100))).toBe(1);
  });
});

describe("two tabs with unsaved edits at a restart", () => {
  // A types at the start and B at the end; each sees the other's edit, and
  // the server restarts before saving either. Both reconnect, and both syncs
  // (built from the same new document) arrive before either is handled.
  // `first` then handles its sync, and restores its text, before the other.
  for (const latency of [0, 20]) {
    for (const first of ["A", "B"] as const) {
      it(`one copy of the text when ${first} restores first (latency ${latency} ms)`, async () => {
        const projectId = await createProject(ownerId, { [FILE]: INITIAL });
        const r = await startServer(0, SLOW);
        const a = openClient(projectId);
        const b = openClient(projectId);
        await until(() => synced(a.collab) && synced(b.collab), "both synced");
        type(a.collab, 0, "A");
        await until(() => b.collab.ytext.toString() === "AHello world", "B sees A's edit");
        type(b.collab, 12, "B");
        await until(() => a.collab.ytext.toString() === "AHello worldB", "A sees B's edit");
        await sleep(100);
        expect(disk(projectId)).toBe(INITIAL);

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const beforeA = a.collab.ws;
          const beforeB = b.collab.ws;
          messageDelayMs = latency;
          holdNewSockets = true;
          await crash(r);
          const r2 = await startServer(r.port, FAST);
          await until(
            () => syncArrived(a.collab, beforeA) && syncArrived(b.collab, beforeB),
            "both syncs arrive",
            RECONNECT_WAIT_MS,
          );
          holdNewSockets = false;
          const [one, other] = first === "A" ? [a, b] : [b, a];
          one.collab.ws!.release();
          await settle(() => one.collab.ws!.log.includes("handled:restored"), 1000);
          other.collab.ws!.release();
          await settle(() => other.collab.ws!.log.includes("handled:restored"), 1000);

          await settle(() => disk(projectId) === "AHello worldB");
          expect({
            a: a.collab.ytext.toString(),
            b: b.collab.ytext.toString(),
            server: await serverText(r2, projectId),
            disk: disk(projectId),
          }).toEqual({ a: "AHello worldB", b: "AHello worldB", server: "AHello worldB", disk: "AHello worldB" });
          // The second restore was built on the sync from before the first,
          // so the server refused it and sent a new sync.
          expect(other.collab.ws!.log.filter((e) => e === "handled:sync")).toHaveLength(2);
        } finally {
          warn.mockRestore();
        }
      });
    }
  }

  it("a restore refused because another tab's edit came after its sync: one copy, the tab's text", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      holdNewSockets = true;
      await crash(r);
      const r2 = await startServer(r.port, FAST);
      await until(() => syncArrived(a.collab, before), "A's sync arrives", RECONNECT_WAIT_MS);
      holdNewSockets = false;

      // C opens the rebuilt document and types before A handles its sync.
      const c = openClient(projectId);
      await until(() => synced(c.collab), "C's sync");
      type(c.collab, 0, "X");
      await until(() => c.collab.ws!.log.includes("sent:update"), "C's edit sent");
      await sleep(50);
      a.collab.ws!.release();

      await settle(() => a.collab.ws!.log.includes("handled:restored"));
      await settle(() => disk(projectId) === "Hello world!");
      expect({
        a: a.collab.ytext.toString(),
        c: c.collab.ytext.toString(),
        server: await serverText(r2, projectId),
        disk: disk(projectId),
      }).toEqual({ a: "Hello world!", c: "Hello world!", server: "Hello world!", disk: "Hello world!" });
      expect(a.collab.ws!.log.filter((e) => e === "handled:sync")).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("a deletion made elsewhere between the sync and the restore is kept on both sides", async () => {
    // Deleting adds nothing to a state vector, so the restore is still
    // applied; the tab must then apply the deletion it held back.
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      holdNewSockets = true;
      await crash(r);
      const r2 = await startServer(r.port, FAST);
      await until(() => syncArrived(a.collab, before), "A's sync arrives", RECONNECT_WAIT_MS);
      holdNewSockets = false;

      const c = openClient(projectId);
      await until(() => synced(c.collab), "C's sync");
      edit(c.collab, 0, 1, ""); // deletes the "H"
      await until(() => c.collab.ws!.log.includes("sent:update"), "C's edit sent");
      await sleep(50);
      a.collab.ws!.release();

      await settle(() => a.collab.ws!.log.includes("handled:restored"));
      await settle(() => disk(projectId) === "ello world!");
      expect({
        a: a.collab.ytext.toString(),
        c: c.collab.ytext.toString(),
        server: await serverText(r2, projectId),
        disk: disk(projectId),
      }).toEqual({ a: "ello world!", c: "ello world!", server: "ello world!", disk: "ello world!" });
      expect(a.collab.ws!.log.filter((e) => e === "handled:sync")).toHaveLength(1); // not refused
    } finally {
      warn.mockRestore();
    }
  });

  it("edits typed while a restore awaits its answer are sent after it", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      holdAfterRestore = true;
      await startServer(r.port, FAST);
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      const socket = a.collab.ws!;
      await until(() => socket.log.includes("sent:restore"), "restore sent");
      holdAfterRestore = false;

      type(a.collab, 12, "?");
      await sleep(200); // well past the send debounce
      expect(updatesSent(socket)).toHaveLength(1); // the restore only
      socket.release();

      await settle(() => disk(projectId) === "Hello world!?");
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!?",
        disk: "Hello world!?",
      });
      const log = socket.log;
      expect(log.lastIndexOf("sent:update")).toBeGreaterThan(log.indexOf("handled:restored"));
    } finally {
      warn.mockRestore();
    }
  });

  for (const [label, applied] of [
    ["after the server applied it", true],
    ["before the server got it", false],
  ] as const) {
    it(`a reconnect while a restore awaits its answer (${label}): one copy`, async () => {
      const projectId = await createProject(ownerId, { [FILE]: INITIAL });
      const r = await startServer(0, SLOW);
      const a = openClient(projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        await crash(r);
        if (applied) holdAfterRestore = true;
        else loseRestores = true;
        const r2 = await startServer(r.port, FAST);
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const pending = a.collab.ws!;
        await until(() => pending.log.includes("sent:restore"), "restore sent");
        holdAfterRestore = false;
        loseRestores = false;
        if (applied) await until(() => disk(projectId) === "Hello world!", "restore applied and saved");
        else expect(await serverText(r2, projectId)).toBe(INITIAL);
        expect(pending.log).not.toContain("handled:restored");

        pending.terminate();
        await until(() => resynced(a.collab, pending), "reconnect again", RECONNECT_WAIT_MS);
        await settle(() => a.collab.ws!.log.includes("handled:restored"));
        await settle(() => disk(projectId) === "Hello world!");
        expect({
          a: a.collab.ytext.toString(),
          server: await serverText(r2, projectId),
          disk: disk(projectId),
        }).toEqual({ a: "Hello world!", server: "Hello world!", disk: "Hello world!" });
      } finally {
        warn.mockRestore();
      }
    });
  }
});

describe("the file is gone from disk when the tab comes back", () => {
  it("a tab with nothing unsaved keeps its text, and the file comes back", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => savedAck(a.collab), "saved");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      deleteProjectFile(projectId, FILE);
      await startServer(r.port, FAST);
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      await settle(() => disk(projectId) === "Hello world!");
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!",
        disk: "Hello world!",
      });
      expect(a.replaced).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a read-only viewer shows it empty and sends nothing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    const r = await startServer(0, FAST);
    const v = openClient(projectId, { shareToken: readLink });
    await until(() => synced(v.collab), "first sync");

    const before = v.collab.ws!;
    await crash(r);
    deleteProjectFile(projectId, FILE);
    await startServer(r.port, FAST);
    await until(() => resynced(v.collab, before), "reconnect", RECONNECT_WAIT_MS);
    await sleep(FAST.saveMs * 2);
    expect(v.collab.ytext.toString()).toBe("");
    expect(v.replaced).toEqual([""]);
    expect(updatesSent(v.collab.ws!)).toHaveLength(0);
    expect(disk(projectId)).toBeNull();
  });
});

describe("the same document changed while the tab was away", () => {
  it("the merged text is handed to the editor", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const a = openClient(projectId);
    const b = openClient(projectId);
    await until(() => synced(a.collab) && synced(b.collab), "both synced");

    // B stays connected, so the server keeps the document while A is away.
    const before = a.collab.ws!;
    before.terminate();
    await until(() => a.collab.ws === null, "A disconnected");
    type(b.collab, 0, "B ");
    await until(() => savedAck(b.collab), "B's edit saved");

    await until(() => resynced(a.collab, before), "A reconnects", RECONNECT_WAIT_MS);
    expect(lineageOf(a.collab.ws)).toBe(lineageOf(before));
    expect(r.yjs._openDocKeysForTests()).toContain(`${projectId}:${FILE}`);
    expect(a.collab.ytext.toString()).toBe("B Hello world");
    expect(a.replaced).toEqual(["B Hello world"]);
    expect(b.replaced).toEqual([]); // a first sync never asks for a remount
  });
});

describe("the socket's sync arrives late", () => {
  it("an edit made after the socket opens but before its sync is not sent into the new document", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    let typeOnOpen = false;
    const { collab: a } = openClient(projectId, {
      onOpen: () => {
        if (!typeOnOpen) return;
        typeOnOpen = false;
        type(a, 12, "?");
      },
    });
    await until(() => synced(a), "first sync");
    type(a, 11, "!");
    await until(() => savedAck(a), "saved");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.ws;
      await crash(r);
      // The sync lands well after the client's 50 ms send debounce.
      messageDelayMs = 300;
      typeOnOpen = true;
      await startServer(r.port, FAST);
      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
      messageDelayMs = 0;
      expect(typeOnOpen).toBe(false); // typed between open and sync

      await settle(() => disk(projectId) === "Hello world!?");
      expect({ ytext: a.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!?",
        disk: "Hello world!?",
      });
      const log = a.ws!.log;
      const firstSend = log.findIndex((e) => e === "sent:update" || e === "sent:restore");
      expect(firstSend).toBeGreaterThan(log.indexOf("handled:sync"));
    } finally {
      warn.mockRestore();
    }
  });
});

describe("protocol version", () => {
  it.each([
    ["no version", ""],
    ["an older version", "?v=1"],
  ])("a socket with %s is closed with 1008 before anything is sent", async (_label, query) => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const ws = new WsWebSocket(`ws://127.0.0.1:${r.port}/ws/yjs/${projectId}/${FILE}${query}`, {
      headers: { Cookie: ownerCookie },
    });
    const messages: unknown[] = [];
    ws.on("message", (data) => messages.push(String(data)));
    const close = await new Promise<{ code: number; reason: string }>((resolve) =>
      ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );

    expect(close).toEqual({ code: 1008, reason: OUT_OF_DATE_REASON });
    expect(messages).toHaveLength(0);
    expect(r.yjs._openDocKeysForTests()).not.toContain(`${projectId}:${FILE}`);
  });

  it("the web client's socket is accepted", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "sync");
    expect(a.ytext.toString()).toBe(INITIAL);
    expect(typeof lineageOf(a.ws)).toBe("string");
  });
});
