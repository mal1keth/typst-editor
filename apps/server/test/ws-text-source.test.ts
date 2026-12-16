// textSource and the local-change counting of the web client's yjs-setup.ts
// (D-003, D-006): what the editor binding reads, and that every write into the
// Y.Text (not only applyLocalChange) reaches the server while the server's own
// updates do not count as this tab's. Same harness as ws-reconnect.test.ts.
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import WsWebSocket, { type WebSocketServer } from "ws";
import * as Y from "yjs";
import { decodeClientFrame, decodeServerFrame, encodeServerSync, flattenServerFrame, type DecodedFrame } from "./ws-frames.js";
import { readProjectFile, writeProjectFile } from "../src/lib/storage.js";
import { authCookie, createProject, createUser } from "./helpers.js";

type YjsServer = typeof import("../src/ws/yjs-server.js");

const FILE = "main.typ";
const INITIAL = "Hello world";
const FAST = { saveMs: 200, gcMs: 200 };
const SLOW = { saveMs: 60_000, gcMs: 60_000 };
const RECONNECT_WAIT_MS = 5000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` passes; throws after `ms`. */
async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

interface TextSource {
  text(): Y.Text;
  synced(): boolean;
  onSync(listener: () => void): () => void;
}
interface ClientCollab {
  ytext: Y.Text;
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
    onPresenceChange?: undefined,
    shareToken?: undefined,
    onTooLarge?: undefined,
    onReplaced?: undefined,
    onRestoredOver?: () => void,
  ): ClientCollab;
  applyLocalChange(state: ClientCollab, changes: unknown): void;
  whenSaved(state: ClientCollab, timeoutMs: number): Promise<boolean>;
  hasUnsavedChanges(state: ClientCollab): boolean;
  anyUnsavedChanges(): boolean;
  textSource(state: ClientCollab): TextSource;
  collaborationSaves(state: ClientCollab | null): boolean;
}

// A computed path, so that the server's type-check (rootDir apps/server, no
// DOM types) does not try to compile the web app's file.
const CLIENT_MODULE = fileURLToPath(new URL("../../web/src/lib/collaboration/yjs-setup.ts", import.meta.url));
let client: ClientModule;

const browserWindow = { location: { protocol: "http:", host: "" } };
let ownerId: string;
let ownerCookie: string;

interface ClientMessage {
  type: string;
  replaced?: boolean;
  data?: number[];
  seq?: number;
  base?: number[];
}

/** When set, the next sync message arrives with malformed data. */
let corruptNextSync = false;

/** The browser's WebSocket: sends the owner's cookie and records what the client sent. */
class TestSocket extends WsWebSocket {
  readonly sent: ClientMessage[] = [];
  /** "handled:<type>", in the order the client handled them. */
  readonly log: string[] = [];
  /** The server's messages, as the client received them. */
  readonly received: ClientMessage[] = [];

  constructor(url: string) {
    super(url, { headers: { Cookie: ownerCookie } });
    const descriptor = Object.getOwnPropertyDescriptor(WsWebSocket.prototype, "onmessage")!;
    Object.defineProperty(this, "onmessage", {
      get: () => descriptor.get!.call(this),
      set: (handler: ((event: { data: unknown }) => void) | null) => {
        descriptor.set!.call(
          this,
          handler &&
            ((event: { data: unknown }) => {
              const decoded = decodeServerFrame(event.data);
              const msg = flattenServerFrame(decoded);
              this.received.push(msg);
              this.log.push(`handled:${msg.type}`);
              if (corruptNextSync && msg.type === "sync") {
                corruptNextSync = false;
                const d = decoded as DecodedFrame;
                handler.call(this, {
                  data: encodeServerSync(d.header, new Uint8Array([255, 255, 255]), d.stateVector!),
                });
              } else {
                handler.call(this, event);
              }
            }),
        );
      },
    });
  }

  override send(data: Parameters<WsWebSocket["send"]>[0], ...rest: unknown[]): void {
    const frame = decodeClientFrame(data);
    this.sent.push({
      type: "update",
      data: Array.from(frame.update),
      seq: frame.header.seq as number,
      base: frame.base ? Array.from(frame.base) : undefined,
    });
    (super.send as (...args: unknown[]) => void)(data, ...rest);
  }
}

const clients: ClientCollab[] = [];

function openClient(projectId: string, onRemoteUpdate: (content: string) => void = () => {}): ClientCollab {
  const collab = client.setupCollaboration(projectId, FILE, "", onRemoteUpdate, () => {});
  clients.push(collab);
  return collab;
}

/** Types `text` at `at`, as the editor would report it: a CodeMirror ChangeSet. */
function type(collab: ClientCollab, at: number, text: string): void {
  const changes = {
    iterChanges(
      cb: (fromA: number, toA: number, fromB: number, toB: number, inserted: { toString(): string }) => void,
    ) {
      cb(at, at, at, at + text.length, { toString: () => text });
    },
  };
  client.applyLocalChange(collab, changes);
}

/** The client has handled the sync on its current socket. */
function synced(collab: ClientCollab): boolean {
  return !!collab.ws && collab.ws.log.includes("handled:sync");
}

const disk = (projectId: string) => readProjectFile(projectId, FILE);
const updatesSent = (socket: TestSocket) => socket.sent.filter((m) => m.type === "update");

interface Running {
  server: ServerType;
  wss: WebSocketServer;
  yjs: YjsServer;
  port: number;
}
let running: Running | null = null;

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

/** A crash: every socket drops and the documents in memory go with the process. */
async function crash(r: Running): Promise<void> {
  const closed = new Promise<void>((resolve) => r.server.close(() => resolve()));
  for (const ws of r.wss.clients) ws.terminate();
  await sleep(50);
  r.yjs._dropAllDocsForTests();
  await Promise.race([closed, sleep(1000)]);
  vi.resetModules();
  running = null;
}

beforeAll(async () => {
  ownerId = await createUser("Owner");
  ownerCookie = await authCookie(ownerId);
  (globalThis as Record<string, unknown>).window = browserWindow;
  (globalThis as Record<string, unknown>).WebSocket = TestSocket;
  client = (await import(/* @vite-ignore */ CLIENT_MODULE)) as ClientModule;
});

afterEach(async () => {
  corruptNextSync = false;
  vi.restoreAllMocks();
  for (const c of clients.splice(0)) c.destroy();
  if (running) await crash(running);
});

describe("textSource and local changes counted from the doc", () => {
  it("a. synced() flips at the first sync; the listener runs once, with the final text", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    const source = client.textSource(a);
    expect(source.synced()).toBe(false);
    const seen: Array<{ same: boolean; text: string }> = [];
    source.onSync(() => {
      seen.push({ same: source.text() === a.ytext, text: source.text().toString() });
    });
    await until(() => synced(a), "first sync");
    expect(source.synced()).toBe(true);
    await sleep(300);
    expect(seen).toEqual([{ same: true, text: INITIAL }]);
  });

  it("b. after a crash with unsaved edits the listener runs again with a new Y.Text", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, SLOW);
    const a = openClient(projectId);
    const source = client.textSource(a);
    let calls = 0;
    source.onSync(() => calls++);
    await until(() => synced(a), "first sync");
    expect(calls).toBe(1);
    const first = source.text();
    type(a, 11, "!");
    await until(() => a.ws!.sent.some((m) => m.type === "update"), "edit sent");
    await sleep(100);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = a.ws;
    await crash(r);
    await startServer(r.port, FAST);
    await until(() => calls === 2 && a.ws !== before, "second sync", RECONNECT_WAIT_MS);
    expect(source.text()).not.toBe(first);
    expect(source.text()).toBe(a.ytext);
    expect(source.text().toString()).toBe("Hello world!");
    // The restore is answered and saved; the rebuild's own write was not counted.
    await until(
      () => a.ws!.log.includes("handled:restored") && a.ws!.log.includes("handled:saved"),
      "restore answered and saved",
      RECONNECT_WAIT_MS,
    );
    expect(client.hasUnsavedChanges(a)).toBe(false);
    // Besides its restore, the rebuilt tab sent no update of its own.
    expect(updatesSent(a.ws!)).toHaveLength(1);
  });

  it("c. a write into the Y.Text with a custom origin reaches the disk", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a), "first sync");
    const origin = { custom: true };
    a.ytext.doc!.transact(() => a.ytext.insert(11, "!"), origin);
    expect(await client.whenSaved(a, 5000)).toBe(true);
    expect(disk(projectId)).toBe("Hello world!");
  });

  it("d. undoing that write also reaches the disk", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a), "first sync");
    const origin = { custom: true };
    const um = new Y.UndoManager(a.ytext, { trackedOrigins: new Set([origin]) });
    a.ytext.doc!.transact(() => a.ytext.insert(11, "!"), origin);
    expect(await client.whenSaved(a, 5000)).toBe(true);
    expect(disk(projectId)).toBe("Hello world!");
    um.undo();
    expect(a.ytext.toString()).toBe(INITIAL);
    expect(await client.whenSaved(a, 5000)).toBe(true);
    expect(disk(projectId)).toBe(INITIAL);
  });

  it("e. a second client's edit does not count as the first client's", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a), "A sync");
    const b = openClient(projectId);
    await until(() => synced(b), "B sync");
    type(b, 11, "!");
    await until(() => a.ytext.toString() === "Hello world!", "A shows B's edit");
    await sleep(500);
    expect(client.hasUnsavedChanges(a)).toBe(false);
    expect(updatesSent(a.ws!)).toEqual([]);
  });

  it("f. a throwing listener does not stop the sync", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = openClient(projectId);
    const source = client.textSource(a);
    const second = vi.fn();
    source.onSync(() => {
      throw new Error("listener failed");
    });
    source.onSync(second);
    await until(() => synced(a), "first sync");
    expect(second).toHaveBeenCalledTimes(1);
    expect(a.ytext.toString()).toBe(INITIAL);
    expect(error).toHaveBeenCalled();
  });

  it("i. a rebuild where the server's text wins counts nothing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const r = await startServer(0, FAST);
    const c = openClient(projectId);
    await until(() => synced(c), "first sync");
    const before = c.ws;
    await crash(r);
    await writeProjectFile(projectId, FILE, "Changed elsewhere");
    await startServer(r.port, FAST);
    await until(() => c.ws !== before && synced(c), "resync", RECONNECT_WAIT_MS);
    expect(c.ytext.toString()).toBe("Changed elsewhere");
    await sleep(500);
    expect(client.hasUnsavedChanges(c)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);
    expect(updatesSent(c.ws!)).toEqual([]);
  });

  it("g. the unsubscribe function stops the callbacks", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    const listener = vi.fn();
    const unsubscribe = client.textSource(a).onSync(listener);
    await until(() => synced(a), "first sync");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    const before = a.ws!;
    before.terminate();
    await until(() => a.ws !== before && synced(a), "resync", RECONNECT_WAIT_MS);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("h. one applyLocalChange raises the seq of the next update by exactly 1", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a), "first sync");
    type(a, 11, "!");
    await until(() => updatesSent(a.ws!).length === 1, "first update");
    type(a, 12, "?");
    await until(() => updatesSent(a.ws!).length === 2, "second update");
    const [first, second] = updatesSent(a.ws!);
    expect(second.seq! - first.seq!).toBe(1);
  });

  it("j. an observer that throws does not stop a sync", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = openClient(projectId);
    a.ytext.observe(() => {
      throw new Error("boom");
    });
    const listener = vi.fn();
    client.textSource(a).onSync(listener);
    await until(() => synced(a), "first sync");
    expect(client.collaborationSaves(a)).toBe(true);
    expect(client.textSource(a).synced()).toBe(true);
    expect(listener).toHaveBeenCalled();
    const b = openClient(projectId);
    await until(() => synced(b), "B sync");
    type(b, 11, "!");
    await until(() => a.ytext.toString() === "Hello world!", "A shows B's edit");
  });

  it("k. the same observer during an update message", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const remote: string[] = [];
    const a = openClient(projectId, (content) => remote.push(content));
    await until(() => synced(a), "A sync");
    a.ytext.observe(() => {
      throw new Error("boom");
    });
    const b = openClient(projectId);
    await until(() => synced(b), "B sync");
    type(b, 11, "!");
    await until(() => a.ytext.toString() === "Hello world!", "A shows B's edit");
    await until(() => remote.includes("Hello world!"), "onRemoteUpdate called");
  });

  it("l. a CRLF file is normalised to \\n and saved without \\r", async () => {
    const projectId = await createProject(ownerId, { [FILE]: "l1\r\nl2\r\n" });
    await startServer(0, FAST);
    const a = openClient(projectId);
    await until(() => synced(a), "first sync");
    expect(a.ytext.toString()).toBe("l1\nl2\n");
    type(a, 6, "l3\n");
    expect(await client.whenSaved(a, 5000)).toBe(true);
    expect(disk(projectId)).toBe("l1\nl2\nl3\n");
  });

  it("m. a CRLF file with an unsaved edit restores without 'replaced' after a crash", async () => {
    const projectId = await createProject(ownerId, { [FILE]: "a\r\nb\r\n" });
    const r = await startServer(0, SLOW);
    const restoredOver = vi.fn();
    const a = client.setupCollaboration(
      projectId, FILE, "", () => {}, () => {}, undefined, undefined, undefined, undefined, restoredOver,
    );
    clients.push(a);
    await until(() => synced(a), "first sync");
    expect(a.ytext.toString()).toBe("a\nb\n");
    type(a, 4, "c");
    await until(() => a.ws!.sent.some((m) => m.type === "update"), "edit sent");
    await sleep(100);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = a.ws;
    await crash(r);
    await startServer(r.port, FAST);
    await until(() => a.ws !== before && !!a.ws && a.ws.log.includes("handled:restored"), "restored", RECONNECT_WAIT_MS);
    const restored = a.ws!.received.find((m) => m.type === "restored");
    expect(restored?.replaced ?? false).toBe(false);
    expect(restoredOver).not.toHaveBeenCalled();
    expect(await client.whenSaved(a, 5000)).toBe(true);
    expect(disk(projectId)).toBe("a\nb\nc");
  });

  it("l. a first sync with malformed data is not handled; the next good sync is", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    vi.spyOn(console, "error").mockImplementation(() => {});
    corruptNextSync = true;
    const a = openClient(projectId);
    const listener = vi.fn();
    client.textSource(a).onSync(listener);
    const first = a.ws!;
    await until(() => first.received.some((m) => m.type === "sync"), "corrupted sync received");
    await sleep(200);
    expect(client.textSource(a).synced()).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(first.sent).toEqual([]);
    first.terminate();
    await until(() => a.ws !== first && synced(a), "good sync", RECONNECT_WAIT_MS);
    expect(client.textSource(a).synced()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(a.ytext.toString()).toBe(INITIAL);
  });
});
