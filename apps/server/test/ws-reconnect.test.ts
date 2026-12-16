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
import {
  type DecodedFrame,
  decodeClientFrame,
  decodeServerFrame,
  encodeClientUpdate,
  encodeServerSync,
  flattenServerFrame,
} from "./ws-frames.js";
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
/** The web client reconnects 2 s (± 20 %) after a socket closes; allow for that. */
const RECONNECT_WAIT_MS = 5000;
/**
 * The delay doubles after a close that did not get back to a healthy state
 * (a sync with nothing to restore, or a restore accepted): 4 s (± 20 %) after
 * a close while a restore awaited its answer.
 */
const BACKOFF_RECONNECT_WAIT_MS = 7000;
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
  doc: { transact(fn: () => void, origin?: unknown): void };
  ytext: { toString(): string; insert(index: number, text: string): void };
  ws: TestSocket | null;
  connected: boolean;
  destroy(): void;
}
interface ClientModule {
  LOCAL_ORIGIN: unknown;
  REMOTE_ORIGIN: unknown;
  RESTORE_ORIGIN: unknown;
  textSource(state: ClientCollab): {
    text(): unknown;
    synced(): boolean;
    onSync(listener: () => void): () => void;
  };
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
    onRestoredOver?: () => void,
  ): ClientCollab;
  applyLocalChange(state: ClientCollab, changes: unknown): void;
  collaborationSaves(state: ClientCollab | null): boolean;
  flushCollaboration(state: ClientCollab): void;
  whenSaved(state: ClientCollab, timeoutMs: number): Promise<boolean>;
  hasUnsavedChanges(state: ClientCollab): boolean;
  anyUnsavedChanges(): boolean;
  releaseCollaboration(state: ClientCollab): void;
  whenProjectSaved(projectId: string, timeoutMs: number): Promise<boolean>;
  discardCollaborations(projectId?: string, path?: string): void;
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
/** Based updates (restores) reach the server with a base no document has, so it refuses them. */
let spoilRestores = false;
/** Every sync reaches the client marked `full: false`, as if a diff. */
let forceDiffSyncs = false;
/** The next sync reaches the client with an undecodable state vector, then this clears itself. */
let corruptNextSyncStateVector = false;
/** `lineage` is removed from every server message that has one (a sync's header, `saved`) before the client sees it, as from a server that sends none. */
let stripLineage = false;
/**
 * The cookie of the client being opened (see openClient); each of its sockets,
 * reconnects included, sends it. Clients are told apart by their session id.
 */
let cookieForNewClient = "";
const cookieBySession = new Map<string, string>();

/** The cookie a client socket sends: none on a share link, else its client's. */
function cookieFor(url: string): string | null {
  if (url.includes("shareToken=")) return null;
  const session = new URL(url).searchParams.get("session") ?? "";
  let cookie = cookieBySession.get(session);
  if (cookie === undefined) {
    cookie = cookieForNewClient || ownerCookie;
    cookieBySession.set(session, cookie);
  }
  return cookie;
}
const onmessageAttribute = Object.getOwnPropertyDescriptor(WsWebSocket.prototype, "onmessage")!;

/**
 * A JSON message from the server. `sync` and `update` carry an encoded Y
 * update; `sync` also the document's lineage, savedSeq, missing and
 * diskHash; `saved` the lineage, diskHash and seq; `restored` whether it
 * replaced text the tab had not seen.
 */
interface ServerMessage {
  type: string;
  data: number[];
  lineage?: string;
  savedSeq?: number;
  missing?: boolean;
  diskHash?: string;
  seq?: number;
  replaced?: boolean;
  full?: boolean;
}

/**
 * A JSON message from the client: an `update` with its seq, and `base` if it
 * is a restore, with `ref` (the disk text it last knew) if it knows one.
 */
interface ClientMessage {
  type: string;
  data?: number[];
  seq?: number;
  base?: number[];
  ref?: string;
  /** The frame's size on the wire. */
  bytes?: number;
}

/**
 * The browser's WebSocket, as the client sees it: sends the owner's session
 * cookie (none on a share link), and records what the client sent and when it
 * handled each message from the server.
 */
class TestSocket extends WsWebSocket {
  /** Every socket the client opened, in order. */
  static readonly all: TestSocket[] = [];
  /** Messages from the server, in order of arrival. */
  readonly received: ServerMessage[] = [];
  /** Messages the client sent. */
  readonly sent: ClientMessage[] = [];
  /** "sent:<type>" and "handled:<type>", in the order the client did them. */
  readonly log: string[] = [];
  /** The close code, once closed. */
  closeCode: number | null = null;
  /** While held, messages from the server wait here for release(). */
  private held = holdNewSockets;
  /** This socket sent a restore and was held right after, so its answer waited. */
  restoreHeld = false;
  private readonly queued: Array<() => void> = [];

  /** Lets the client handle the messages held so far, and later ones as they come. */
  release(): void {
    this.held = false;
    for (const deliver of this.queued.splice(0)) deliver();
  }

  constructor(url: string) {
    const cookie = cookieFor(url);
    super(url, { headers: cookie === null ? {} : { Cookie: cookie } });
    TestSocket.all.push(this);
    this.on("message", (data, isBinary) =>
      this.received.push(flattenServerFrame(decodeServerFrame(data, isBinary)) as ServerMessage),
    );
    this.on("close", (code) => {
      this.closeCode = code;
    });
    // The client sets onmessage once; wrap its handler to delay and log it.
    Object.defineProperty(this, "onmessage", {
      get: () => onmessageAttribute.get!.call(this),
      set: (handler: ((event: { data: unknown }) => void) | null) => {
        const wrapped =
          handler &&
          ((event: { data: unknown }) => {
            const run = () => {
              const decoded = decodeServerFrame(event.data);
              const msg = flattenServerFrame(decoded);
              this.log.push(`handled:${msg.type}`);
              if (
                (stripLineage || forceDiffSyncs || corruptNextSyncStateVector) &&
                msg.type === "sync"
              ) {
                const d = decoded as DecodedFrame;
                const header = { ...d.header };
                if (stripLineage) delete header.lineage;
                if (forceDiffSyncs) header.full = false;
                let stateVector: Uint8Array = d.stateVector!;
                if (corruptNextSyncStateVector) {
                  corruptNextSyncStateVector = false;
                  stateVector = new Uint8Array([255, 255, 255]);
                }
                handler.call(this, {
                  data: encodeServerSync(header, d.update, stateVector),
                });
              } else if (stripLineage && typeof event.data === "string" && "lineage" in msg) {
                const rest = JSON.parse(event.data) as Record<string, unknown>;
                delete rest.lineage;
                handler.call(this, { data: JSON.stringify(rest) });
              } else {
                handler.call(this, event);
              }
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
    const frame = decodeClientFrame(data);
    const msg: ClientMessage = {
      type: "update",
      data: Array.from(frame.update),
      seq: frame.header.seq as number,
      base: frame.base ? Array.from(frame.base) : undefined,
      ref: frame.header.ref as string | undefined,
      bytes: (data as { byteLength?: number }).byteLength,
    };
    const restore = msg.type === "update" && msg.base !== undefined;
    this.sent.push(msg);
    this.log.push(restore ? "sent:restore" : `sent:${msg.type}`);
    if (restore && holdAfterRestore) {
      this.held = true;
      this.restoreHeld = true;
    }
    if (restore && loseRestores) return;
    if (restore && spoilRestores) {
      const noSuchState = Y.encodeStateVector(new Map([[1, 1]]));
      data = encodeClientUpdate(
        { seq: msg.seq!, ref: msg.ref },
        frame.update,
        noSuchState,
      );
    }
    (super.send as (...args: unknown[]) => void)(data, ...rest);
  }
}

const clients: ClientCollab[] = [];

interface Client {
  collab: ClientCollab;
  /** Texts the client passed to onReplaced. */
  replaced: string[];
  /** Reasons the client passed to onTooLarge. */
  tooLarge: string[];
  /** How many times the client called onRestoredOver. */
  readonly restoredOver: number;
}

function openClient(
  projectId: string,
  /** `cookie`: the owner's by default. */
  opts: { shareToken?: string; cookie?: string; onOpen?: () => void } = {},
): Client {
  const replaced: string[] = [];
  const tooLarge: string[] = [];
  let restoredOver = 0;
  let wasConnected = false;
  cookieForNewClient = opts.cookie ?? ownerCookie;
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
    (reason) => tooLarge.push(reason),
    (text) => replaced.push(text),
    () => restoredOver++,
  );
  cookieForNewClient = "";
  clients.push(collab);
  return {
    collab,
    replaced,
    tooLarge,
    get restoredOver() {
      return restoredOver;
    },
  };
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
  /** Extra query parameters, such as `lineage=..&sv=..`. */
  extra?: string;
}

/** A bare socket with the current protocol version. */
function openRaw(r: Running, projectId: string, opts: RawOptions = {}): RawSocket {
  const { session, cookie = ownerCookie, file = FILE } = opts;
  const base = session === undefined ? "v=3" : `v=3&session=${encodeURIComponent(session)}`;
  const query = opts.extra ? `${base}&${opts.extra}` : base;
  const ws = new WsWebSocket(`ws://127.0.0.1:${r.port}/ws/yjs/${projectId}/${file}?${query}`, {
    headers: { Cookie: cookie },
  });
  const messages: ServerMessage[] = [];
  const waiting: Array<{ type: string; resolve: (msg: ServerMessage) => void }> = [];
  ws.on("message", (data, isBinary) => {
    const msg = flattenServerFrame(decodeServerFrame(data, isBinary)) as ServerMessage;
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
  spoilRestores = false;
  stripLineage = false;
  forceDiffSyncs = false;
  corruptNextSyncStateVector = false;
  cookieBySession.clear();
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

describe("writes made straight to the Y.Text", () => {
  it("any origin but REMOTE_ORIGIN is sent and saved; REMOTE_ORIGIN is not echoed", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");

    const sock = a.ws!;
    a.doc.transact(() => a.ytext.insert(11, "!"), "other");
    client.flushCollaboration(a);
    await until(() => savedAck(a), "saved");
    expect(updatesSent(sock).length).toBeGreaterThan(0);
    expect(sock.received.find((m) => m.type === "saved")?.seq).toEqual(expect.any(Number));
    await settle(() => disk(projectId) === "Hello world!");
    expect(await serverText(r, projectId)).toBe("Hello world!");

    // An apply from the server is never sent back.
    const sentBefore = updatesSent(sock).length;
    a.doc.transact(() => a.ytext.insert(12, "?"), client.REMOTE_ORIGIN);
    client.flushCollaboration(a);
    await sleep(500);
    expect(updatesSent(sock).length).toBe(sentBefore);
    expect(await serverText(r, projectId)).toBe("Hello world!");
  });

  it("an undo by a Y.UndoManager is sent, and the server's text reflects it", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");

    const um = new Y.UndoManager(a.ytext as unknown as Y.Text, { trackedOrigins: new Set(["tracked"]) });
    a.doc.transact(() => a.ytext.insert(11, "!"), "tracked");
    client.flushCollaboration(a);
    await settle(() => disk(projectId) === "Hello world!");
    expect(await serverText(r, projectId)).toBe("Hello world!");

    um.undo();
    expect(a.ytext.toString()).toBe(INITIAL);
    client.flushCollaboration(a);
    await settle(() => disk(projectId) === INITIAL);
    expect(await serverText(r, projectId)).toBe(INITIAL);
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
    // Saved 4 s after the edit: after the client's reconnect (2 s ± 20 %).
    const r = await startServer(0, { saveMs: 4000, gcMs: SLOW.gcMs });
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
      raw.ws.send(encodeClientUpdate({ seq }, empty));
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
      first.ws.send(encodeClientUpdate({ seq: 1 }, update));
      const code = await new Promise<number>((resolve) => first.ws.on("close", resolve));
      expect(code).toBe(1009);

      // The document is still in memory, clean but not on disk: a resend of
      // the same change must not be acknowledged.
      const second = openRaw(r, projectId, { session: "guest-tab-two", cookie });
      expect((await second.next("sync")).savedSeq).toBeUndefined();
      const secondClosed = new Promise<{ code: number; reason: string }>((resolve) =>
        second.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
      );
      second.ws.send(encodeClientUpdate({ seq: 1 }, update));
      // The resent change is under tab one's clientID: D-028 closes this socket, and nothing is acknowledged.
      expect(await secondClosed).toEqual({ code: 1008, reason: "Update contains another tab's changes" });
      expect(await savedSeqFor(r, projectId, "guest-tab-one", { cookie })).toBeUndefined();

      // The session that owns the client ID resends the same change on a new
      // socket: nothing new, so it is skipped as known, and the diskBehind
      // guard keeps it from being acknowledged as saved.
      const third = openRaw(r, projectId, { session: "guest-tab-one", cookie });
      expect((await third.next("sync")).savedSeq).toBeUndefined();
      third.ws.send(encodeClientUpdate({ seq: 1 }, update));
      await expect(third.next("saved", 700)).rejects.toThrow("timeout");
      expect(third.ws.readyState).toBe(WsWebSocket.OPEN);
      third.ws.terminate();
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
      raw.ws.send(encodeClientUpdate({ seq: 1 }, empty));
      await expect(raw.next("saved", 500)).rejects.toThrow("timeout");

      const doc = new Y.Doc();
      doc.getText("content").insert(0, "new");
      raw.ws.send(encodeClientUpdate({ seq: 2 }, Y.encodeStateAsUpdate(doc)));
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
        await until(() => resynced(a.collab, pending), "reconnect again", BACKOFF_RECONNECT_WAIT_MS);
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
      expect(a.restoredOver).toBe(0); // there was no text to replace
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
    ["the previous version (2)", "?v=2&session=tab-old-0123456"],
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

// ── Review fixes ──────────────────────────────────────────────────────

/** Closes every socket of the server with `code`, as the server would. */
function closeFromServer(r: Running, code: number, reason: string): void {
  for (const ws of r.wss.clients) ws.close(code, reason);
}

/** How many of the typist's "x"s (see below) are in `text`. */
const xCount = (text: string) => (text.match(/x/g) ?? []).length;

describe("one writer while collaborating: the HTTP autosave defers to the Yjs save", () => {
  /**
   * The HTTP autosave of a tab, as EditorLayout runs it when its timer fires:
   * the editor's text (which lacks other writers' edits: the editor is not
   * bound to the Y.Text) written over HTTP, unless the collaboration saves the
   * file. Returns whether it wrote.
   */
  function httpAutosave(projectId: string, c: ClientCollab, editorText: string): boolean {
    if (client.collaborationSaves(c)) return false;
    writeProjectFile(projectId, FILE, editorText);
    return true;
  }

  for (const rebuild of ["restart", "GC"] as const) {
    it(`two writers both type, then a ${rebuild}: neither writer's edits are lost`, async () => {
      const projectId = await createProject(ownerId, { [FILE]: INITIAL });
      const writer = await createUser("Writer");
      await addCollaborator(projectId, writer, "write");
      const writerCookie = await authCookie(writer);
      const r = await startServer(0, rebuild === "GC" ? FAST : { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
      const a = openClient(projectId);
      const b = openClient(projectId, { cookie: writerCookie });
      await until(() => synced(a.collab) && synced(b.collab), "both synced");

      type(a.collab, 0, "A ");
      await until(() => b.collab.ytext.toString() === "A Hello world", "B has A's edit");
      type(b.collab, 13, " B");
      // B's editor shows only B's own edit.
      const bEditor = "Hello world B";
      expect(await client.whenSaved(a.collab, 3000)).toBe(true);
      expect(await client.whenSaved(b.collab, 3000)).toBe(true);
      expect(disk(projectId)).toBe("A Hello world B");

      expect(httpAutosave(projectId, b.collab, bEditor)).toBe(false);
      expect(disk(projectId)).toBe("A Hello world B");

      const beforeA = a.collab.ws!;
      const beforeB = b.collab.ws!;
      let r2 = r;
      if (rebuild === "restart") {
        await crash(r);
        r2 = await startServer(r.port, FAST);
      } else {
        beforeA.terminate();
        beforeB.terminate();
        await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
      }
      await until(
        () => resynced(a.collab, beforeA) && resynced(b.collab, beforeB),
        "both reconnect",
        RECONNECT_WAIT_MS,
      );
      expect(lineageOf(a.collab.ws)).not.toBe(lineageOf(beforeA)); // a rebuilt document

      await sleep(FAST.saveMs * 3);
      expect({
        a: a.collab.ytext.toString(),
        b: b.collab.ytext.toString(),
        server: await serverText(r2, projectId),
        disk: disk(projectId),
      }).toEqual({
        a: "A Hello world B",
        b: "A Hello world B",
        server: "A Hello world B",
        disk: "A Hello world B",
      });
      expect(a.replaced).toEqual([]);
      expect(b.replaced).toEqual([]);
    });
  }

  it("collaborationSaves is false before the first sync, true after it and across drops, false after destroy", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    expect(client.collaborationSaves(null)).toBe(false);

    holdNewSockets = true;
    const a = openClient(projectId);
    await until(() => syncArrived(a.collab, null), "sync arrives");
    expect(client.collaborationSaves(a.collab)).toBe(false); // arrived, not handled
    holdNewSockets = false;
    a.collab.ws!.release();
    await until(() => synced(a.collab), "sync handled");
    expect(client.collaborationSaves(a.collab)).toBe(true);

    // A drop, and a 1013 ("try again later"): both reconnect, and the
    // collaboration keeps writing throughout.
    for (const drop of ["terminate", "1013"] as const) {
      const before = a.collab.ws!;
      if (drop === "terminate") before.terminate();
      else closeFromServer(r, 1013, "Try again later");
      await until(() => a.collab.ws === null, `dropped (${drop})`);
      expect(client.collaborationSaves(a.collab)).toBe(true);
      await until(() => resynced(a.collab, before), `reconnect (${drop})`, RECONNECT_WAIT_MS);
      expect(before.closeCode).toBe(drop === "terminate" ? 1006 : 1013);
      expect(client.collaborationSaves(a.collab)).toBe(true);
    }

    a.collab.destroy();
    expect(client.collaborationSaves(a.collab)).toBe(false);
  });

  it.each([
    [1008, "Unauthorized"],
    [1009, "Too large"],
  ])("collaborationSaves is false after a %i close, and a whenSaved waiting is told false", async (code, reason) => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    const saved = client.whenSaved(a.collab, 10_000); // the save is a minute away

    closeFromServer(r, code, reason);
    expect(await saved).toBe(false);
    expect(a.collab.ws).toBeNull();
    expect(client.collaborationSaves(a.collab)).toBe(false);
    expect(a.tooLarge).toEqual(code === 1009 ? [reason] : []);
  });

  it("whenSaved sends the pending change, resolves true once it is on disk, at once if nothing is unsaved, false on timeout", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, { saveMs: 1000, gcMs: SLOW.gcMs });
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    expect(await client.whenSaved(a.collab, 50)).toBe(true); // nothing unsaved

    type(a.collab, 11, "!");
    const early = client.whenSaved(a.collab, 300);
    expect(updatesSent(a.collab.ws!)).toHaveLength(1); // sent at once, not after the debounce
    expect(await early).toBe(false); // the save is 1 s away

    expect(await client.whenSaved(a.collab, 5000)).toBe(true);
    expect(disk(projectId)).toBe("Hello world!");
  });

  it("flushCollaboration sends a change still in the send debounce, and destroy does too", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");

    type(a.collab, 11, "!");
    expect(updatesSent(a.collab.ws!)).toHaveLength(0);
    client.flushCollaboration(a.collab);
    expect(updatesSent(a.collab.ws!)).toHaveLength(1);
    await until(() => savedAck(a.collab), "saved");

    // A file switch right after a keystroke destroys the collaboration.
    type(a.collab, 12, "?");
    const socket = a.collab.ws!;
    a.collab.destroy();
    expect(updatesSent(socket)).toHaveLength(2);
    await until(() => disk(projectId) === "Hello world!?", "saved after destroy");
  });
});

describe("a restore that replaces newer text is reported", () => {
  /** Types "!", lets the server apply it without saving, and returns the socket. */
  async function unsavedEdit(a: Client): Promise<TestSocket> {
    type(a.collab, a.collab.ytext.toString().length, "!");
    await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
    await sleep(100);
    return a.collab.ws!;
  }

  it("the file changed on disk while the tab was away with unsaved edits: onRestoredOver", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    expect(typeof a.collab.ws!.received[0].diskHash).toBe("string");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = await unsavedEdit(a);
      await crash(r);
      writeProjectFile(projectId, FILE, "Changed elsewhere");
      await startServer(r.port, FAST);
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      const socket = a.collab.ws!;
      await until(() => socket.log.includes("handled:restored"), "restored");
      await settle(() => disk(projectId) === "Hello world!");

      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!",
        disk: "Hello world!",
      });
      // The restore named the disk text the tab knew, which was not the server's.
      expect(socket.sent.find((m) => m.base !== undefined)?.ref).toBe(before.received[0].diskHash);
      expect(socket.received.find((m) => m.type === "restored")?.replaced).toBe(true);
      expect(a.restoredOver).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a restart within 5 s of typing (the server lost only the tab's keystrokes): no notice", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = await unsavedEdit(a);
      await crash(r);
      await startServer(r.port, FAST);
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      const socket = a.collab.ws!;
      await until(() => socket.log.includes("handled:restored"), "restored");
      await settle(() => disk(projectId) === "Hello world!");

      expect(disk(projectId)).toBe("Hello world!");
      expect(socket.received.find((m) => m.type === "restored")?.replaced).toBe(false);
      expect(a.restoredOver).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("the same after an earlier save: the restore is judged against the text that save wrote", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "?");
    await until(() => savedAck(a.collab), "saved");
    expect(disk(projectId)).toBe("Hello world?");
    r.yjs._setYjsTimersForTests({ saveMs: SLOW.saveMs }); // the next edit is not saved

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = await unsavedEdit(a);
      await crash(r);
      await startServer(r.port, FAST);
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      const socket = a.collab.ws!;
      await until(() => socket.log.includes("handled:restored"), "restored");
      await settle(() => disk(projectId) === "Hello world?!");

      expect(disk(projectId)).toBe("Hello world?!");
      const saved = before.received.find((m) => m.type === "saved");
      expect(socket.sent.find((m) => m.base !== undefined)?.ref).toBe(saved?.diskHash);
      expect(socket.received.find((m) => m.type === "restored")?.replaced).toBe(false);
      expect(a.restoredOver).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("refused and unanswered restores are bounded", () => {
  it(
    "a tab restoring while another socket types every 20 ms gets its restore in: one copy, the typist's later edits kept",
    async () => {
      const projectId = await createProject(ownerId, { [FILE]: INITIAL });
      const r = await startServer(0, SLOW);
      const a = openClient(projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
      await sleep(100);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        holdNewSockets = true;
        await crash(r);
        const r2 = await startServer(r.port, FAST);
        await until(() => syncArrived(a.collab, before), "A's sync arrives", RECONNECT_WAIT_MS);
        holdNewSockets = false;
        const firstSocket = a.collab.ws!;

        // The typist: an "x" at the start every 20 ms, sent at once.
        const t = openClient(projectId);
        await until(() => synced(t.collab), "typist's sync");
        const restoredNow = () => !!a.collab.ws && a.collab.ws.log.includes("handled:restored");
        let typedAfterRestore = 0;
        let typing = true;
        const typist = (async () => {
          while (typing) {
            const after = restoredNow();
            type(t.collab, 0, "x");
            client.flushCollaboration(t.collab);
            if (after) typedAfterRestore++;
            await sleep(20);
          }
        })();

        // A's sync was built before the typist's edits, so its first restore is refused.
        await sleep(100);
        firstSocket.release();
        try {
          await until(restoredNow, "A's restore applied", 20_000);
          await until(() => typedAfterRestore >= 10, "typist keeps typing");
        } finally {
          typing = false;
          await typist;
        }

        await settle(() => {
          const text = t.collab.ytext.toString();
          return a.collab.ytext.toString() === text && disk(projectId) === text;
        });
        const text = t.collab.ytext.toString();
        expect(text).toMatch(/^x*Hello world!x*$/); // one copy of the tab's text
        expect(xCount(text)).toBeGreaterThanOrEqual(typedAfterRestore);
        expect({ a: a.collab.ytext.toString(), server: await serverText(r2, projectId), disk: disk(projectId) }).toEqual({
          a: text,
          server: text,
          disk: text,
        });
        expect(firstSocket.log.filter((e) => e === "handled:sync").length).toBeGreaterThanOrEqual(2);
        expect(firstSocket.closeCode).not.toBe(1013); // the server's limit was never reached
      } finally {
        warn.mockRestore();
      }
    },
    40_000,
  );

  it("after 3 refused restores the tab closes its socket (4001) and retries on a new one later", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
    await sleep(100);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      spoilRestores = true;
      // Held, so the refusals (milliseconds apart) start once the test has the socket.
      holdNewSockets = true;
      const r2 = await startServer(r.port, FAST);
      await until(() => syncArrived(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      holdNewSockets = false;
      const refused = a.collab.ws!;
      refused.release();
      await until(() => refused.closeCode !== null, "closed by the tab");
      spoilRestores = false;
      expect(refused.closeCode).toBe(4001);
      expect(refused.sent.filter((m) => m.base !== undefined)).toHaveLength(3);
      expect(refused.log.filter((e) => e === "handled:sync")).toHaveLength(4);

      await until(() => resynced(a.collab, refused), "reconnect again", BACKOFF_RECONNECT_WAIT_MS);
      await until(() => a.collab.ws!.log.includes("handled:restored"), "restored");
      await settle(() => disk(projectId) === "Hello world!");
      expect({
        a: a.collab.ytext.toString(),
        server: await serverText(r2, projectId),
        disk: disk(projectId),
      }).toEqual({ a: "Hello world!", server: "Hello world!", disk: "Hello world!" });
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  it("a restore that gets no answer is given up after 5 s (4000): the tab reconnects and restores again", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
    await sleep(100);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      loseRestores = true;
      const r2 = await startServer(r.port, FAST);
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      const unanswered = a.collab.ws!;
      await until(() => unanswered.log.includes("sent:restore"), "restore sent");
      loseRestores = false;
      const sentAt = Date.now();

      await until(() => unanswered.closeCode !== null, "given up", 8000);
      expect(Date.now() - sentAt).toBeGreaterThanOrEqual(4500);
      expect(unanswered.closeCode).toBe(4000);
      expect(await serverText(r2, projectId)).toBe(INITIAL); // the restore never arrived

      await until(() => resynced(a.collab, unanswered), "reconnect again", BACKOFF_RECONNECT_WAIT_MS);
      await until(() => a.collab.ws!.log.includes("handled:restored"), "restored");
      await settle(() => disk(projectId) === "Hello world!");
      expect({ ytext: a.collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!",
        disk: "Hello world!",
      });
    } finally {
      warn.mockRestore();
    }
  }, 30_000);
});

describe("a server that sends no lineage", () => {
  it("neither a drop nor a restart doubles the text", async () => {
    stripLineage = true;
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    type(a.collab, 11, "!");
    await until(() => savedAck(a.collab), "saved"); // seen by the test; the tab cannot match it
    expect(disk(projectId)).toBe("Hello world!");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The server keeps its document.
      const first = a.collab.ws!;
      first.terminate();
      await until(() => resynced(a.collab, first), "reconnect after a drop", RECONNECT_WAIT_MS);
      await settle(() => a.collab.ws!.log.includes("handled:restored"), 1000);
      expect({ ytext: a.collab.ytext.toString(), server: await serverText(r, projectId) }).toEqual({
        ytext: "Hello world!",
        server: "Hello world!",
      });

      // The server rebuilds it from disk.
      const second = a.collab.ws!;
      await crash(r);
      const r2 = await startServer(r.port, FAST);
      await until(() => resynced(a.collab, second), "reconnect after a restart", RECONNECT_WAIT_MS);
      await settle(() => a.collab.ws!.log.includes("handled:restored"), 1000);
      type(a.collab, 12, "?");
      await settle(() => disk(projectId) === "Hello world!?");
      expect({
        ytext: a.collab.ytext.toString(),
        server: await serverText(r2, projectId),
        disk: disk(projectId),
      }).toEqual({ ytext: "Hello world!?", server: "Hello world!?", disk: "Hello world!?" });
      expect(warn).not.toHaveBeenCalled(); // the texts always matched
    } finally {
      warn.mockRestore();
    }
  });
});

describe("state-vector sync on reconnect", () => {
  const BIG = "lorem ipsum dolor sit amet ".repeat(10_000); // 270 KB
  const queryOf = (socket: TestSocket) => new URL(socket.url).searchParams;
  const svOf = (doc: Y.Doc) => Buffer.from(Y.encodeStateVector(doc)).toString("base64url");
  const firstSync = (socket: TestSocket) => socket.received.find((m) => m.type === "sync")!;

  it("a tab a few edits behind gets a small diff, and merges it", async () => {
    const projectId = await createProject(ownerId, { [FILE]: BIG });
    await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    const full = firstSync(a.collab.ws!);
    expect(full.full).toBe(true);
    expect(full.data.length).toBeGreaterThan(200_000);
    const b = openClient(projectId);
    await until(() => synced(b.collab), "b synced");

    const first = a.collab.ws!;
    first.terminate();
    type(b.collab, 0, "AB");
    type(b.collab, 5, "CD");
    await until(() => resynced(a.collab, first), "reconnect", RECONNECT_WAIT_MS);

    const url = queryOf(a.collab.ws!);
    expect(url.get("lineage")).toBe(full.lineage);
    expect(url.get("sv")).toBeTruthy();
    const diff = firstSync(a.collab.ws!);
    expect(diff.full).toBe(false);
    expect(diff.data.length).toBeLessThan(full.data.length * 0.25);
    expect(a.collab.ytext.toString()).toBe(b.collab.ytext.toString());
    expect(a.collab.ytext.toString().startsWith("AB")).toBe(true);
    expect(a.replaced).toHaveLength(1);
  });

  it("a new lineage, a null lineage or a pending restore: the next socket asks for no diff", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");

    // The server's document is rebuilt: the tab's sv names a lineage the server does not have.
    const s1 = a.collab.ws!;
    await crash(r);
    await startServer(r.port, FAST);
    await until(() => resynced(a.collab, s1), "reconnect after restart", RECONNECT_WAIT_MS);
    expect(queryOf(a.collab.ws!).get("lineage")).toBe(firstSync(s1).lineage);
    expect(firstSync(a.collab.ws!).full).toBe(true);
    expect(firstSync(a.collab.ws!).lineage).not.toBe(firstSync(s1).lineage);

    // A pending restore: nothing to resume from.
    loseRestores = true;
    type(a.collab, 11, "!");
    await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");
    const r2 = running!;
    const s2 = a.collab.ws!;
    await crash(r2);
    await startServer(r2.port, SLOW);
    await until(() => resynced(a.collab, s2), "second reconnect", RECONNECT_WAIT_MS);
    await until(() => a.collab.ws!.log.includes("sent:restore"), "restore sent");
    const s3 = a.collab.ws!;
    s3.terminate();
    await until(() => a.collab.ws !== s3 && a.collab.ws !== null, "third socket", BACKOFF_RECONNECT_WAIT_MS);
    expect(queryOf(a.collab.ws!).has("sv")).toBe(false);
    expect(queryOf(a.collab.ws!).has("lineage")).toBe(false);
    await until(() => synced(a.collab), "third sync");
    expect(firstSync(a.collab.ws!).full).toBe(true);
  });

  it("a server that sends no lineage: the next socket asks for no diff", async () => {
    stripLineage = true;
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    const first = a.collab.ws!;
    first.terminate();
    await until(() => resynced(a.collab, first), "reconnect", RECONNECT_WAIT_MS);
    expect(queryOf(a.collab.ws!).has("sv")).toBe(false);
    expect(firstSync(a.collab.ws!).full).toBe(true);
  });

  it("a garbage or oversized sv, or another lineage, gets a full sync and no error", async () => {
    const projectId = await createProject(ownerId, { [FILE]: BIG });
    const r = await startServer(0, SLOW);
    const probe = openRaw(r, projectId);
    const base = await probe.next("sync");
    expect(base.full).toBe(true);
    const lineage = base.lineage!;
    const good = svOf(new Y.Doc());
    const truncated = Buffer.from([5]).toString("base64url");
    const cases: Array<[string, string]> = [
      ["garbage sv", `lineage=${lineage}&sv=${truncated}`],
      ["non-base64url sv", `lineage=${lineage}&sv=!!!!`],
      ["oversized sv", `lineage=${lineage}&sv=${"A".repeat(4097)}`],
      ["another lineage", `lineage=someotherlineage&sv=${good}`],
      ["sv without lineage", `sv=${good}`],
    ];
    for (const [label, extra] of cases) {
      const raw = openRaw(r, projectId, { extra });
      const sync = await raw.next("sync");
      expect([label, sync.full]).toEqual([label, true]);
      expect(sync.data.length).toBe(base.data.length);
      raw.ws.close();
    }
    // The valid one is a diff of an empty state vector: everything, but marked not full.
    const ok = openRaw(r, projectId, { extra: `lineage=${lineage}&sv=${good}` });
    const sync = await ok.next("sync");
    expect(sync.full).toBe(false);
    // Only the first sync of a socket can be a diff: a refused restore is answered in full.
    const syncs: boolean[] = [];
    ok.ws.on("message", (data, isBinary) => {
      const m = flattenServerFrame(decodeServerFrame(data, isBinary)) as ServerMessage;
      if (m.type === "sync") syncs.push(m.full === true);
    });
    ok.ws.send(encodeClientUpdate({ seq: 1 }, Y.encodeStateAsUpdate(new Y.Doc()), Y.encodeStateVector(new Y.Doc())));
    await until(() => syncs.length > 0, "the refused restore's sync");
    expect(syncs[0]).toBe(true);
    ok.ws.close();
    probe.ws.close();
  });

  it("a diff the tab cannot merge: closes with 4002, and the next connect has no sv", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync");
    forceDiffSyncs = true;
    const s1 = a.collab.ws!;
    const count = TestSocket.all.length;
    await crash(r); // a new lineage: the shimmed diff is not for this tab's document
    await startServer(r.port, FAST);
    await until(() => TestSocket.all.length > count && TestSocket.all[count].closeCode !== null, "closed", RECONNECT_WAIT_MS + 3000);
    const s2 = TestSocket.all[count];
    expect(s2).not.toBe(s1);
    expect(queryOf(s2).has("sv")).toBe(true);
    expect(s2.closeCode).toBe(4002);
    forceDiffSyncs = false;
    await until(() => a.collab.ws !== s2 && a.collab.ws !== null, "next socket", RECONNECT_WAIT_MS);
    const s3 = a.collab.ws!;
    expect(queryOf(s3).has("sv")).toBe(false);
    expect(queryOf(s3).has("lineage")).toBe(false);
    await until(() => synced(a.collab), "full sync");
    expect(firstSync(s3).full).toBe(true);
    expect(a.collab.ytext.toString()).toBe(INITIAL);
  });
});

describe("edits survive leaving a file", () => {
  /** A synced tab, then a server that goes down; "Hello world offline" is typed into the tab. */
  async function offlineTab(): Promise<{
    projectId: string;
    r: Running;
    a: ClientCollab;
  }> {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");
    await crash(r);
    await until(() => a.ws === null, "disconnected");
    type(a, 11, " offline");
    return { projectId, r, a };
  }

  const EXPECTED = "Hello world offline";

  it("socket down, typed, file left: the edits are saved once the server is back, then the tab closes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { projectId, r, a } = await offlineTab();
      expect(client.hasUnsavedChanges(a)).toBe(true);
      expect(client.anyUnsavedChanges()).toBe(true);
      client.releaseCollaboration(a);
      expect(client.anyUnsavedChanges()).toBe(true); // draining, not destroyed

      await startServer(r.port, FAST);
      await until(() => disk(projectId) === EXPECTED, "edits on disk", 20_000);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 5000);
      const last = TestSocket.all.at(-1)!;
      await until(() => last.readyState === WsWebSocket.CLOSED, "socket closed", 5000);
      const opened = TestSocket.all.length;
      await sleep(3000);
      expect(TestSocket.all.length).toBe(opened); // no reconnect
      expect(a.ws === null || a.ws.readyState === WsWebSocket.CLOSED).toBe(true);
      expect(disk(projectId)).toBe(EXPECTED);
    } finally {
      warn.mockRestore();
    }
  }, 40_000);

  it("reopened while draining: the same tab is taken over, with the edits, and only one socket is open", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { projectId, r, a } = await offlineTab();
      client.releaseCollaboration(a);

      const replaced: string[] = [];
      const remote: string[] = [];
      const connection: boolean[] = [];
      const b = client.setupCollaboration(
        projectId,
        FILE,
        INITIAL, // the old disk text
        (text) => remote.push(text),
        (connected) => connection.push(connected),
        undefined,
        undefined,
        undefined,
        (text) => replaced.push(text),
      );
      expect(b).toBe(a);
      await sleep(50);
      expect(replaced).toEqual([EXPECTED]);
      expect(remote).toEqual([EXPECTED]);
      expect(connection).toEqual([false]);

      const r2 = await startServer(r.port, FAST);
      await until(() => disk(projectId) === EXPECTED, "edits on disk", 20_000);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 5000);
      expect(r2.wss.clients.size).toBe(1);
      expect(r2.yjs._openDocKeysForTests()).toEqual([`${projectId}:${FILE}`]);
      expect(disk(projectId)).toBe(EXPECTED);
      expect(b.ytext.toString()).toBe(EXPECTED);
    } finally {
      warn.mockRestore();
    }
  }, 40_000);

  it("nothing unsaved: the tab is destroyed at once and a later setup makes a new one", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");
    const socket = a.ws!;
    expect(client.hasUnsavedChanges(a)).toBe(false);

    client.releaseCollaboration(a);
    expect([WsWebSocket.CLOSING, WsWebSocket.CLOSED]).toContain(socket.readyState);
    expect(client.anyUnsavedChanges()).toBe(false);
    await until(() => socket.readyState === WsWebSocket.CLOSED, "socket closed", 1000);

    const b = client.setupCollaboration(projectId, FILE, INITIAL, () => {}, () => {});
    clients.push(b);
    expect(b).not.toBe(a);
  });

  it("never synced: nothing to drain, the tab is destroyed at once and never connects again", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    await crash(r); // the server is down before the tab opens
    const { collab: a } = openClient(projectId);
    type(a, 11, " offline");
    expect(client.hasUnsavedChanges(a)).toBe(false); // the HTTP save covers this
    client.releaseCollaboration(a);
    expect(client.anyUnsavedChanges()).toBe(false);
    const opened = TestSocket.all.length;

    const r2 = await startServer(r.port, FAST);
    await sleep(3000);
    expect(TestSocket.all.length).toBe(opened);
    expect(r2.wss.clients.size).toBe(0);
  }, 20_000);

  it("beforeunload: asks to stay while a released tab has unsaved edits, not after they are saved", async () => {
    const listeners: Array<(event: unknown) => void> = [];
    const shim = browserWindow as Record<string, unknown>;
    shim.addEventListener = (type: string, listener: (event: unknown) => void) => {
      if (type === "beforeunload") listeners.push(listener);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fire = () => {
      const event = { preventDefault: vi.fn(), returnValue: undefined as unknown };
      for (const l of listeners) l(event);
      return event;
    };
    try {
      const { projectId, r, a } = await offlineTab();
      // Installed by the first setupCollaboration after addEventListener appeared (offlineTab's).
      expect(listeners.length).toBeGreaterThan(0);
      client.releaseCollaboration(a);

      const during = fire();
      expect(during.preventDefault).toHaveBeenCalled();
      expect(during.returnValue).toBe("");

      await startServer(r.port, FAST);
      await until(() => disk(projectId) === EXPECTED, "edits on disk", 20_000);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 5000);
      const after = fire();
      expect(after.preventDefault).not.toHaveBeenCalled();
      expect(after.returnValue).toBeUndefined();
    } finally {
      warn.mockRestore();
      delete shim.addEventListener;
    }
  }, 40_000);
});

describe("unsaved means the server might not have it", () => {
  const warnQuiet = () => vi.spyOn(console, "warn").mockImplementation(() => {});

  /** A synced tab, then a server that goes down; " offline" is typed into the tab. */
  async function offlineTab(): Promise<{ projectId: string; r: Running; a: ClientCollab }> {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");
    await crash(r);
    await until(() => a.ws === null, "disconnected");
    type(a, 11, " offline");
    return { projectId, r, a };
  }

  it("typing the server already holds is not unsaved; release destroys at once and the server still writes it", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, { saveMs: 60_000, gcMs: 200 });
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");
    const socket = a.ws!;
    type(a, 11, "!");
    await until(() => updatesSent(socket).length > 0, "update sent", 3000);
    await sleep(200);
    expect(socket.readyState).toBe(WsWebSocket.OPEN);
    expect(disk(projectId)).toBe(INITIAL); // the server has not saved
    expect(client.hasUnsavedChanges(a)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);

    client.releaseCollaboration(a);
    expect([WsWebSocket.CLOSING, WsWebSocket.CLOSED]).toContain(socket.readyState);
    await until(() => socket.readyState === WsWebSocket.CLOSED, "socket closed", 1000);
    const b = client.setupCollaboration(projectId, FILE, INITIAL, () => {}, () => {});
    clients.push(b);
    expect(b).not.toBe(a);
    b.destroy(); // so the server's document has no tab and its GC runs
    await until(() => disk(projectId) === "Hello world!", "server wrote the text", 10_000);
  }, 30_000);

  it("a read-only tab with local typing has nothing unsaved", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    await startServer(0, FAST);
    const v = openClient(projectId, { shareToken: readLink });
    await until(() => synced(v.collab), "first sync");
    type(v.collab, 11, "!");
    expect(client.hasUnsavedChanges(v.collab)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);
  });

  it("released, taken over, typed again and released again: both edits reach the disk before the tab is destroyed", async () => {
    const warn = warnQuiet();
    try {
      const { projectId, r, a } = await offlineTab(); // edit 1
      client.releaseCollaboration(a);
      const b = client.setupCollaboration(projectId, FILE, INITIAL, () => {}, () => {});
      expect(b).toBe(a);
      type(b, 19, " again"); // edit 2
      client.releaseCollaboration(b);
      expect(client.anyUnsavedChanges()).toBe(true);

      const FINAL = "Hello world offline again";
      const before = TestSocket.all.length;
      await startServer(r.port, FAST);
      const deadline = Date.now() + 20_000;
      while (disk(projectId) !== FINAL && Date.now() < deadline) {
        // Until the disk has edit 2, no socket of the collaboration is closed.
        for (const s of TestSocket.all.slice(before)) expect(s.readyState).not.toBe(WsWebSocket.CLOSED);
        await sleep(10);
      }
      expect(disk(projectId)).toBe(FINAL);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 10_000);
      expect(disk(projectId)).toBe(FINAL);
      expect(b.ytext.toString()).toBe(FINAL);
      const last = TestSocket.all.at(-1)!;
      await until(() => last.readyState === WsWebSocket.CLOSED, "socket closed after the save", 10_000);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("whenProjectSaved waits for a draining collaboration", async () => {
    const warn = warnQuiet();
    try {
      const { projectId, r, a } = await offlineTab();
      expect(await client.whenProjectSaved("a-project-with-nothing", 500)).toBe(true);
      client.releaseCollaboration(a);
      expect(await client.whenProjectSaved(projectId, 500)).toBe(false);

      await startServer(r.port, FAST);
      await until(() => disk(projectId) === "Hello world offline", "edits on disk", 20_000);
      expect(await client.whenProjectSaved(projectId, 10_000)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  }, 40_000);

  it("discarding a draining collaboration drops its edits and it never reconnects", async () => {
    const warn = warnQuiet();
    try {
      const { projectId, r, a } = await offlineTab();
      client.releaseCollaboration(a);
      expect(client.anyUnsavedChanges()).toBe(true);
      client.discardCollaborations(projectId, FILE);
      expect(client.anyUnsavedChanges()).toBe(false);
      expect(client.hasUnsavedChanges(a)).toBe(false);
      const opened = TestSocket.all.length;

      const r2 = await startServer(r.port, FAST);
      await sleep(3000);
      expect(TestSocket.all.length).toBe(opened);
      expect(r2.wss.clients.size).toBe(0);
      expect(disk(projectId)).toBe(INITIAL);
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  it("discardCollaborations() with no arguments destroys a live attached tab", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const { collab: a } = openClient(projectId);
    await until(() => synced(a), "first sync");
    const socket = a.ws!;
    client.discardCollaborations();
    await until(() => socket.readyState === WsWebSocket.CLOSED, "socket closed", 2000);
    expect(client.collaborationSaves(a)).toBe(false);
    const b = client.setupCollaboration(projectId, FILE, INITIAL, () => {}, () => {});
    clients.push(b);
    expect(b).not.toBe(a);
  });
});

describe("each local change is sent on its own", () => {
  it("on a 2 MB document, a keystroke's frame is under 1 KB", async () => {
    const line = "The quick brown fox jumps over the lazy dog, again and again.\n";
    const big = line.repeat(Math.ceil((2 * 1024 * 1024) / line.length));
    const projectId = await createProject(ownerId, { [FILE]: big });
    await startServer(0, SLOW);
    const a = openClient(projectId);
    await until(() => synced(a.collab), "first sync", 15000);
    const socket = a.collab.ws!;
    for (let i = 0; i < 5; i++) {
      type(a.collab, 1000 + i, "k");
      await until(() => updatesSent(socket).length === i + 1, "keystroke sent");
    }
    const sizes = updatesSent(socket).map((m) => m.bytes!);
    expect(sizes.every((b) => b < 1024), `frame sizes ${sizes}`).toBe(true);
    expect(a.collab.ytext.toString().length).toBe(big.length + 5);
  }, 60_000);
});

/** A small seeded generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * What each seed did, for the summary test: whether a restore was held, and how long it took.
 * Odd seeds restart the server (every tab's unsent or unsaved edits are lost with it, so the tabs
 * restore). Even seeds drop the server's documents by GC after every socket closed. In both, tabs
 * may restore and overwrite one another, so a token may be lost (at most once); the original text
 * is kept exactly once.
 */
const fuzzSeeds = [1, 2, 3, 4, 5];
const fuzzReport = new Map<number, { kind: string; heldRestore: boolean; ms: number }>();

describe("random typing, drops, restarts and held restores", () => {
  for (const seed of fuzzSeeds) {
    it(`seed ${seed}: every tab and the server end with the same text, each edit once`, async () => {
      const startedAt = Date.now();
      const random = rng(seed);
      const stepLog: string[] = [];
      const firstSocket = TestSocket.all.length;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const projectId = await createProject(ownerId, { [FILE]: INITIAL });
        let r = await startServer(0, FAST);
        const count = 2 + Math.floor(random() * 2);
        const tabs: Client[] = [];
        for (let i = 0; i < count; i++) {
          const c = openClient(projectId);
          tabs.push(c);
          await until(() => synced(c.collab), "first sync");
        }
        const tokens: string[] = [];
        const typeToken = (tab: Client, atEnd: boolean) => {
          const text = tab.collab.ytext.toString();
          const marks = [0, text.length];
          for (let i = text.indexOf(">"); i !== -1; i = text.indexOf(">", i + 1)) marks.push(i + 1);
          const at = atEnd ? text.length : marks[Math.floor(random() * marks.length)]!;
          const token = `<c${tokens.length}>`;
          tokens.push(token);
          stepLog.push(`type ${token} at ${at}`);
          type(tab.collab, at, token);
        };
        const restart = seed % 2 === 1;
        // The server loses its documents at a step fixed by the seed (steps 10 to 22).
        const lossStep = 10 + ((seed * 3) % 13);
        for (let step = 0; step < 40; step++) {
          if (step === lossStep) {
            // Every tab holds an edit the server has not saved; one tab's socket drops.
            for (const t of tabs) typeToken(t, true);
            const dropped = tabs[seed % tabs.length]!;
            stepLog.push(`${step}: drop socket of tab ${seed % tabs.length}`);
            dropped.collab.ws?.terminate();
            if (restart) {
              stepLog.push(`${step}: restart server (restores held)`);
              holdAfterRestore = true;
              await crash(r);
              r = await startServer(r.port, FAST);
              // A tab types while its restore awaits the answer.
              await until(
                () => TestSocket.all.slice(firstSocket).some((s) => s.restoreHeld),
                "a restore held",
                RECONNECT_WAIT_MS + 2000,
              );
              const holder = tabs.find((t) => t.collab.ws?.restoreHeld) ?? tabs[0]!;
              stepLog.push(`${step}: typing while the restore of a tab awaits`);
              typeToken(holder, false);
            } else {
              stepLog.push(`${step}: GC drop (every socket closed)`);
              for (const t of tabs) t.collab.ws?.terminate();
              await until(() => !r.yjs._openDocKeysForTests().includes(`${projectId}:${FILE}`), "GC");
            }
            await sleep(5 + Math.floor(random() * 60));
            continue;
          }
          const tab = tabs[Math.floor(random() * tabs.length)]!;
          const roll = random();
          if (roll < 0.6) {
            stepLog.push(`${step}:`);
            typeToken(tab, false);
          } else if (roll < 0.7) {
            stepLog.push(`${step}: flush`);
            client.flushCollaboration(tab.collab);
          } else if (roll < 0.8) {
            stepLog.push(`${step}: drop socket`);
            tab.collab.ws?.terminate();
          } else if (roll < 0.9) {
            stepLog.push(`${step}: release held`);
            holdAfterRestore = false;
            for (const s of TestSocket.all.slice(firstSocket)) s.release();
          }
          await sleep(5 + Math.floor(random() * 60));
        }
        holdAfterRestore = false;
        for (const s of TestSocket.all.slice(firstSocket)) s.release();

        const allIn = async () => {
          const texts = tabs.map((t) => t.collab.ytext.toString());
          const server = await serverText(r, projectId);
          return texts.every((t) => t === server);
        };
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          for (const s of TestSocket.all.slice(firstSocket)) s.release();
          const ready = tabs.every(
            (t) => t.collab.ws?.readyState === 1 && synced(t.collab) && !client.hasUnsavedChanges(t.collab),
          );
          if (ready && (await allIn())) break;
          await sleep(200);
        }
        await sleep(300);
        for (const s of TestSocket.all.slice(firstSocket)) s.release();
        await settle(() => false, 300);

        const server = await serverText(r, projectId);
        const fail = `seed ${seed}\n${stepLog.join("\n")}\nserver: ${server}`;
        for (const t of tabs) expect(t.collab.ytext.toString(), fail).toBe(server);
        const copies = (needle: string) => server.split(needle).length - 1;
        // The original text is never split by a token, and a restore never deletes it.
        expect(copies("Hello world"), fail).toBe(1);
        // Every seed loses the server's document, and a tab whose edits the server never had
        // restores them (also after a GC drop: edits typed while a socket was down). Tabs that
        // restore at once overwrite one another's edits (by design: a restore replaces the
        // server's text), so a token may be lost in every seed; what must never happen is a copy.
        for (const token of tokens) expect(copies(token), `${token}\n${fail}`).toBeLessThanOrEqual(1);
        const closed1008 = TestSocket.all.slice(firstSocket).filter((s) => s.closeCode === 1008);
        expect(closed1008.length, fail).toBe(0);
        const ms = Date.now() - startedAt;
        const heldRestore = TestSocket.all.slice(firstSocket).some((s) => s.restoreHeld);
        fuzzReport.set(seed, { kind: restart ? "restart" : "GC", heldRestore, ms });
        console.log(
          `fuzz seed ${seed}: ${restart ? "restart" : "GC drop"} at step ${lossStep}, held restore ${heldRestore}, ${ms} ms`,
        );
      } finally {
        warn.mockRestore();
      }
    }, 60_000);
  }

  it("the seeds together: a loss in each, at least 3 held restores, within 60 s", () => {
    expect([...fuzzReport.keys()].sort()).toEqual(fuzzSeeds);
    const held = [...fuzzReport.values()].filter((e) => e.heldRestore).length;
    const total = [...fuzzReport.values()].reduce((sum, e) => sum + e.ms, 0);
    console.log(`fuzz: ${held} seeds held a restore, ${total} ms in all`);
    expect(held).toBeGreaterThanOrEqual(3);
    expect(total).toBeLessThanOrEqual(60_000);
    for (const e of fuzzReport.values()) expect(e.ms).toBeLessThanOrEqual(30_000);
  });
});

describe("sends around the sync handler", () => {
  it("a sync listener that writes and flushes: only the diff goes out, and the text has one X", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab } = openClient(projectId);
    let armed = true;
    client.textSource(collab).onSync(() => {
      if (!armed) return;
      armed = false;
      collab.doc.transact(() => collab.ytext.insert(0, "X"), "listener");
      client.flushCollaboration(collab);
    });
    await until(() => synced(collab), "first sync");
    await settle(() => disk(projectId) === "XHello world");
    await sleep(300);

    expect(updatesSent(collab.ws!)).toHaveLength(1);
    expect(collab.ytext.toString()).toBe("XHello world");
    expect(await serverText(r, projectId)).toBe("XHello world");
    expect(disk(projectId)).toBe("XHello world");
  });

  it("a listener that writes and flushes during a restoring sync: the restore goes first", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const { collab } = openClient(projectId);
    await until(() => synced(collab), "first sync");
    let armed = false;
    client.textSource(collab).onSync(() => {
      if (!armed) return;
      armed = false;
      collab.doc.transact(() => collab.ytext.insert(0, "X"), "listener");
      client.flushCollaboration(collab);
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = collab.ws;
      await crash(r);
      await until(() => collab.ws === null, "disconnected");
      type(collab, 11, "!");
      armed = true;

      const r2 = await startServer(r.port, FAST);
      await until(() => resynced(collab, before), "reconnect", RECONNECT_WAIT_MS);
      const socket = collab.ws!;
      await until(() => socket.log.includes("handled:restored"), "restored", RECONNECT_WAIT_MS);
      expect(socket.log).toContain("sent:restore");
      const firstSend = socket.log.findIndex((e) => e.startsWith("sent:"));
      expect(socket.log[firstSend]).toBe("sent:restore");
      expect(socket.log.indexOf("sent:update")).toBe(-1);

      const text = collab.ytext.toString();
      expect(text.split("X")).toHaveLength(2);
      expect(text).toContain("Hello world!");
      expect(await serverText(r2, projectId)).toBe(text);
    } finally {
      warn.mockRestore();
    }
  });

  it("a RESTORE_ORIGIN write and a non-local update are never sent", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, SLOW);
    const { collab } = openClient(projectId);
    await until(() => synced(collab), "first sync");
    const socket = collab.ws!;
    const doc = collab.doc as unknown as Y.Doc;

    collab.doc.transact(() => collab.ytext.insert(0, "R"), client.RESTORE_ORIGIN);
    client.flushCollaboration(collab);
    await sleep(500);
    expect(updatesSent(socket)).toHaveLength(0);
    expect(client.hasUnsavedChanges(collab)).toBe(false);

    const o = new Y.Doc();
    Y.applyUpdate(o, Y.encodeStateAsUpdate(doc));
    o.getText("content").insert(0, "Z");
    const u = Y.encodeStateAsUpdate(o, Y.encodeStateVector(doc));
    Y.applyUpdate(doc, u, "other");
    expect(collab.ytext.toString()).toContain("Z");
    client.flushCollaboration(collab);
    await sleep(500);
    expect(updatesSent(socket)).toHaveLength(0);

    // Discard the tab so its foreign structs never reach the server.
    collab.destroy();
  });
});

describe("a sync the client cannot handle", () => {
  it("closes the socket, then a full sync delivers every edit once", async () => {
    const firstSocket = TestSocket.all.length;
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
    const { collab } = openClient(projectId);
    await until(() => synced(collab), "first sync");

    const before = collab.ws!;
    before.terminate();
    await until(() => collab.ws === null, "disconnected");
    type(collab, 11, "!");
    corruptNextSyncStateVector = true;

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await until(
        () => {
          const last = TestSocket.all[TestSocket.all.length - 1]!;
          return last !== before && last.closeCode !== null;
        },
        "the client closes the socket with the bad sync",
        RECONNECT_WAIT_MS,
      );
      const bad = TestSocket.all[TestSocket.all.length - 1]!;
      expect(bad.closeCode).toBe(4002);
      expect(bad.sent).toEqual([]);
      expect(error).toHaveBeenCalled();

      await until(() => collab.ws === null, "disconnected");
      type(collab, 12, "?");

      await until(() => resynced(collab, bad), "the next sync", 12_000);
      await settle(() => disk(projectId) === "Hello world!?");
      expect({ ytext: collab.ytext.toString(), disk: disk(projectId) }).toEqual({
        ytext: "Hello world!?",
        disk: "Hello world!?",
      });
      expect(await serverText(r, projectId)).toBe("Hello world!?");
      expect(TestSocket.all.slice(firstSocket).some((s) => s.closeCode === 1008)).toBe(false);
    } finally {
      error.mockRestore();
    }
  }, 30_000);
});
