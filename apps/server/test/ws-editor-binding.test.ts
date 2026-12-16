// Real CodeMirror editors, bound with the web app's editor binding
// (apps/web/src/lib/collaboration/editor-binding.ts) to the real web client
// (yjs-setup.ts), against the real websocket server: the editors, the shared
// texts and the disk must converge. The page is a jsdom document made by hand
// (the node environment keeps `ws` and the in-process server working).
// @ts-expect-error jsdom ships no types and the types package is not installed
import { JSDOM } from "jsdom";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import WsWebSocket, { type WebSocketServer } from "ws";
import { decodeClientFrame, decodeServerFrame, flattenServerFrame } from "./ws-frames.js";
import { readProjectFile, writeProjectFile } from "../src/lib/storage.js";
import { authCookie, createProject, createShareLink, createUser } from "./helpers.js";

// ── A DOM, before CodeMirror is imported ──────────────────────────────

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://127.0.0.1/",
  pretendToBeVisual: true,
});
{
  const win = dom.window as unknown as Record<string, unknown>;
  const g = globalThis as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(dom.window)) {
    if (name in globalThis) continue;
    Object.defineProperty(globalThis, name, {
      configurable: true,
      get: () => win[name],
      set: (value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }),
    });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, get: () => win.navigator });
  for (const name of [
    "window",
    "document",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
    "MutationObserver",
    "KeyboardEvent",
  ]) {
    const value = win[name];
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: typeof value === "function" && !/^[A-Z]/.test(name) ? (value as (...a: unknown[]) => unknown).bind(dom.window) : value,
    });
  }
  g.self = dom.window;
  // Layout methods jsdom lacks and CodeMirror calls.
  const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
  const zeroRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 });
  const w = dom.window as unknown as {
    Range: { prototype: Record<string, unknown> };
    Element: { prototype: Record<string, unknown> };
  };
  w.Range.prototype.getClientRects ??= emptyRects;
  w.Range.prototype.getBoundingClientRect ??= zeroRect;
  w.Element.prototype.getClientRects ??= emptyRects;
}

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

/** Waits until `check` passes or `ms` runs out, so the assertion after it reports what it saw. */
async function settle(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);
}

// ── The web side, loaded through computed paths ───────────────────────

interface YText {
  toString(): string;
  doc: { transact(fn: () => void): void } | null;
  insert(index: number, text: string): void;
  delete(index: number, length: number): void;
}
interface ClientCollab {
  ytext: YText;
  ws: TestSocket | null;
  connected: boolean;
  destroy(): void;
}
interface TextSource {
  text(): YText;
  synced(): boolean;
  onSync(listener: () => void): () => void;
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
    onRestoredOver?: () => void,
  ): ClientCollab;
  textSource(state: ClientCollab): TextSource;
  hasUnsavedChanges(state: ClientCollab): boolean;
  anyUnsavedChanges(): boolean;
  releaseCollaboration(state: ClientCollab): void;
}
interface EditorBinding {
  destroy(): void;
}
interface BindingModule {
  collabEditorExtension(): unknown;
  bindEditor(view: CMView, source: TextSource): EditorBinding;
}
interface CMState {
  doc: { toString(): string; length: number; sliceString(from: number, to?: number): string };
  selection: { main: { anchor: number; head: number } };
  readOnly: boolean;
}
interface CMView {
  state: CMState;
  dispatch(spec: unknown): void;
  destroy(): void;
}
interface CMModules {
  EditorState: {
    create(config: unknown): CMState;
    readOnly: { of(value: boolean): unknown };
  };
  EditorView: (new (config: unknown) => CMView) & { editable: { of(value: boolean): unknown } };
  runScopeHandlers(view: CMView, event: unknown, scope: string): boolean;
  isolateHistory: { of(value: string): unknown };
}

// Computed paths, so the server's type-check does not compile web files.
const WEB = fileURLToPath(new URL("../../web/", import.meta.url));
const CLIENT_MODULE = WEB + "src/lib/collaboration/yjs-setup.ts";
const BINDING_MODULE = WEB + "src/lib/collaboration/editor-binding.ts";
const EXTENSIONS_MODULE = WEB + "src/components/Editor/editorExtensions.ts";
let client: ClientModule;
let binding: BindingModule;
let editorExtensions: (opts: { readOnly: boolean }) => unknown[];
let cm: CMModules;

let ownerId: string;
let ownerCookie: string;

// ── The browser's socket ──────────────────────────────────────────────

/** Delay before the client handles each message from the server. */
let messageDelayMs = 0;
/** New sockets start held: the client handles nothing from the server until release(). */
let holdNewSockets = false;
let cookieForNewClient = "";
const cookieBySession = new Map<string, string>();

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

interface ServerMessage {
  type: string;
  data?: number[];
}
interface ClientMessage {
  type: string;
  data?: number[];
  seq?: number;
  base?: number[];
}

class TestSocket extends WsWebSocket {
  static readonly all: TestSocket[] = [];
  readonly received: ServerMessage[] = [];
  readonly sent: ClientMessage[] = [];
  /** "sent:<type>" and "handled:<type>", in the order the client did them. */
  readonly log: string[] = [];
  private held = holdNewSockets;
  private readonly queued: Array<() => void> = [];

  release(): void {
    this.held = false;
    for (const deliver of this.queued.splice(0)) deliver();
  }

  constructor(url: string) {
    const cookie = cookieFor(url);
    super(url, { headers: cookie === null ? {} : { Cookie: cookie } });
    TestSocket.all.push(this);
    this.on("message", (data, isBinary) =>
      this.received.push(flattenServerFrame(decodeServerFrame(data, isBinary))),
    );
    Object.defineProperty(this, "onmessage", {
      get: () => onmessageAttribute.get!.call(this),
      set: (handler: ((event: { data: unknown }) => void) | null) => {
        const wrapped =
          handler &&
          ((event: { data: unknown }) => {
            const run = () => {
              this.log.push(`handled:${flattenServerFrame(decodeServerFrame(event.data)).type}`);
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
    const frame = decodeClientFrame(data);
    const msg: ClientMessage = {
      type: "update",
      data: Array.from(frame.update),
      seq: frame.header.seq as number,
      base: frame.base ? Array.from(frame.base) : undefined,
    };
    this.sent.push(msg);
    this.log.push(msg.type === "update" && msg.base !== undefined ? "sent:restore" : `sent:${msg.type}`);
    (super.send as (...args: unknown[]) => void)(data, ...rest);
  }
}

// ── The server side ───────────────────────────────────────────────────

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
  dom.reconfigure({ url: `http://127.0.0.1:${actual}/` });
  running = { server, wss, yjs, port: actual };
  return running;
}

/** A crash: every socket drops and the documents in memory (unsaved changes included) are lost. */
async function crash(r: Running): Promise<void> {
  const closed = new Promise<void>((resolve) => r.server.close(() => resolve()));
  for (const ws of r.wss.clients) ws.terminate();
  await sleep(50);
  r.yjs._dropAllDocsForTests();
  await Promise.race([closed, sleep(1000)]);
  vi.resetModules();
  running = null;
}

const disk = (projectId: string) => readProjectFile(projectId, FILE);

// ── Editors ───────────────────────────────────────────────────────────

interface Editor {
  collab: ClientCollab;
  view: CMView;
  binding: EditorBinding | null;
  replaced: string[];
  destroyed: boolean;
  text(): string;
  type(at: number, text: string): void;
  del(from: number, to: number): void;
  cursor(): number;
  select(from: number, to: number): void;
  undo(): void;
  /** The file is synced and the editor is showing the shared text. */
  synced(): boolean;
  /** Releases the file as the app does. */
  release(): void;
}

const editors: Editor[] = [];

function openEditor(
  projectId: string,
  opts: { initial?: string; shareToken?: string; cookie?: string; readOnly?: boolean } = {},
): Editor {
  const replaced: string[] = [];
  cookieForNewClient = opts.cookie ?? ownerCookie;
  const collab = client.setupCollaboration(
    projectId,
    FILE,
    "",
    () => {},
    () => {},
    undefined,
    opts.shareToken,
    undefined,
    (text) => replaced.push(text),
  );
  cookieForNewClient = "";
  const view = new cm.EditorView({
    state: cm.EditorState.create({
      doc: opts.initial ?? INITIAL,
      // The app's own extension list: the Typst language is loaded.
      extensions: editorExtensions({ readOnly: opts.readOnly ?? false }),
    }),
    parent: document.body,
  });
  const source = client.textSource(collab);
  const bound = binding.bindEditor(view, source);
  const editor: Editor = {
    collab,
    view,
    binding: bound,
    replaced,
    destroyed: false,
    text: () => view.state.doc.toString(),
    type(at, text) {
      view.dispatch({
        changes: { from: at, insert: text },
        selection: { anchor: at + text.length },
        userEvent: "input.type",
      });
    },
    del(from, to) {
      view.dispatch({ changes: { from, to }, userEvent: "delete.backward" });
    },
    cursor: () => view.state.selection.main.head,
    select(from, to) {
      view.dispatch({ selection: { anchor: from, head: to } });
    },
    undo() {
      cm.runScopeHandlers(
        view,
        new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }),
        "editor",
      );
    },
    synced: () => source.synced(),
    release() {
      bound.destroy();
      view.destroy();
      client.releaseCollaboration(collab);
      editor.destroyed = true;
    },
  };
  editors.push(editor);
  return editor;
}

/** Every editor shows the same text, and each equals its own Y.Text. */
function converged(list: Editor[]): boolean {
  const first = list[0].text();
  return list.every((e) => e.text() === first && e.collab.ytext.toString() === first);
}

const texts = (list: Editor[]) => list.map((e) => ({ editor: e.text(), ytext: e.collab.ytext.toString() }));

async function startAndSync(
  projectId: string,
  delays = FAST,
  ...opts: Array<Parameters<typeof openEditor>[1]>
): Promise<{ r: Running; list: Editor[] }> {
  const r = await startServer(0, delays);
  const list = opts.map((o) => openEditor(projectId, o));
  await until(() => list.every((e) => e.synced()), "first sync");
  return { r, list };
}

beforeAll(async () => {
  ownerId = await createUser("Owner");
  ownerCookie = await authCookie(ownerId);
  (globalThis as Record<string, unknown>).WebSocket = TestSocket;
  const state: unknown = await import(/* @vite-ignore */ WEB + "node_modules/@codemirror/state/dist/index.js");
  const view: unknown = await import(/* @vite-ignore */ WEB + "node_modules/@codemirror/view/dist/index.js");
  const commands: unknown = await import(/* @vite-ignore */ WEB + "node_modules/@codemirror/commands/dist/index.js");
  cm = {
    EditorState: (state as CMModules).EditorState,
    EditorView: (view as CMModules).EditorView,
    runScopeHandlers: (view as CMModules).runScopeHandlers,
    isolateHistory: (commands as CMModules).isolateHistory,
  };
  client = (await import(/* @vite-ignore */ CLIENT_MODULE)) as ClientModule;
  binding = (await import(/* @vite-ignore */ BINDING_MODULE)) as BindingModule;
  editorExtensions = ((await import(/* @vite-ignore */ EXTENSIONS_MODULE)) as { editorExtensions: typeof editorExtensions })
    .editorExtensions;
});

afterEach(async () => {
  for (const e of editors.splice(0)) {
    if (e.destroyed) continue;
    e.binding?.destroy();
    e.view.destroy();
    e.collab.destroy();
  }
  messageDelayMs = 0;
  holdNewSockets = false;
  cookieBySession.clear();
  if (running) await crash(running);
});

/** A small seeded generator (LCG) in [0, 1). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("the editor bound to the shared text", () => {
  it("three editors typing concurrently converge", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { list } = await startAndSync(projectId, FAST, {}, {}, {});
    messageDelayMs = 20;

    await Promise.all(
      list.map(async (e, index) => {
        const rand = lcg(1234 + index * 7919);
        for (let i = 0; i < 25; i++) {
          const length = e.text().length;
          if (length > 3 && rand() < 0.3) {
            const n = 1 + Math.floor(rand() * 2);
            const from = Math.floor(rand() * (length - n + 1));
            e.del(from, from + n);
          } else {
            const n = 1 + Math.floor(rand() * 3);
            let letters = "";
            for (let k = 0; k < n; k++) letters += String.fromCharCode(97 + Math.floor(rand() * 26));
            e.type(Math.floor(rand() * (length + 1)), letters);
          }
          await sleep(Math.floor(rand() * 16));
        }
      }),
    );

    await until(() => converged(list) && disk(projectId) === list[0].text(), "convergence and disk", 10_000);
    expect(converged(list)).toBe(true);
    expect(disk(projectId)).toBe(list[0].text());
  }, 60_000);

  it("a file with CRLF line endings reads and saves with \\n", async () => {
    const crlf = "l1\r\nl2\r\nl3\r\n";
    const lf = "l1\nl2\nl3\n";
    const projectId = await createProject(ownerId, { [FILE]: crlf });
    const { list } = await startAndSync(projectId, FAST, { initial: lf }, { initial: lf });
    const [a, b] = list;
    expect(texts(list)).toEqual(texts(list).map(() => ({ editor: lf, ytext: lf })));

    a.type(a.text().indexOf("\n"), "Y");
    a.type(a.text().indexOf("l2"), "X");
    await until(() => b.text() === "l1Y\nXl2\nl3\n", "B shows A's edits");
    b.del(b.text().indexOf("l2") + 2, b.text().indexOf("l2") + 3);

    const expected = "l1Y\nXl2l3\n";
    await until(() => converged(list) && disk(projectId) === expected, "convergence and disk", 8000);
    expect(texts(list)).toEqual(texts(list).map(() => ({ editor: expected, ytext: expected })));
    expect(disk(projectId)).toBe(expected);
    for (const t of [...texts(list).flatMap((x) => [x.editor, x.ytext]), disk(projectId)]) expect(t).not.toContain("\r");
  }, 30_000);

  it("a stream of multi-change edits converges without errors", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { list } = await startAndSync(projectId, FAST, {}, {});
    const [a, b] = list;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      messageDelayMs = 20;
      const rand = lcg(4242);
      for (let i = 0; i < 40; i++) {
        const length = b.text().length;
        const count = 2 + Math.floor(rand() * 2);
        const positions = Array.from({ length: count }, () => Math.floor(rand() * (length + 1))).sort((x, y) => x - y);
        const changes: Array<{ from: number; to?: number; insert?: string }> = [];
        let end = -1;
        for (const at of positions) {
          if (at < end) continue;
          if (at < length && rand() < 0.3) {
            changes.push({ from: at, to: at + 1 });
            end = at + 1;
          } else {
            const n = 1 + Math.floor(rand() * 3);
            let letters = "";
            for (let k = 0; k < n; k++) letters += String.fromCharCode(97 + Math.floor(rand() * 26));
            changes.push({ from: at, insert: letters });
            end = at;
          }
        }
        b.view.dispatch({ changes, userEvent: "input.type" });
        await sleep(Math.floor(rand() * 16));
      }
      await until(() => converged(list) && disk(projectId) === a.text(), "convergence and disk", 15_000);
      expect(converged(list)).toBe(true);
      expect(a.collab.ytext.toString()).toBe(a.text());
      expect(disk(projectId)).toBe(a.text());
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("a reconnect merges several separate offline edits", async () => {
    const text = "Hello world, this is a test";
    const projectId = await createProject(ownerId, { [FILE]: text });
    const { list } = await startAndSync(projectId, FAST, { initial: text }, { initial: text });
    const [a, b] = list;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      holdNewSockets = true;
      a.collab.ws!.terminate();
      // A types at three separate places while away (right to left, so the offsets hold).
      a.type(a.text().length, "<3>");
      a.type(a.text().indexOf("this"), "<2>");
      a.type(0, "<1>");
      // B types at two other places.
      b.type(b.text().indexOf("a test"), "[2]");
      b.type(b.text().indexOf(","), "[1]");
      await until(() => disk(projectId) === b.text() && b.text().includes("[1]") && b.text().includes("[2]"), "B saved");

      holdNewSockets = false;
      await sleep(100);
      for (const s of TestSocket.all) s.release();
      const expected = "<1>Hello world[1], <2>this is [2]a test<3>";
      await until(() => converged(list) && disk(projectId) === expected, "convergence and disk", 15_000);
      expect(texts(list)).toEqual(texts(list).map(() => ({ editor: expected, ytext: expected })));
      expect(disk(projectId)).toBe(expected);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("a remote edit before the cursor keeps the cursor on the same character", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { list } = await startAndSync(projectId, FAST, {}, {});
    const [a, b] = list;
    a.select(6, 6);
    b.type(0, "Hi, ");
    await until(() => a.text() === "Hi, Hello world", "A shows B's edit");
    expect(a.view.state.doc.sliceString(a.cursor(), a.cursor() + 1)).toBe("w");

    a.type(a.cursor(), "big ");
    await until(() => converged(list) && disk(projectId) === "Hi, Hello big world", "convergence", 8000);
    expect(texts(list)).toEqual(
      texts(list).map(() => ({ editor: "Hi, Hello big world", ytext: "Hi, Hello big world" })),
    );
    expect(disk(projectId)).toBe("Hi, Hello big world");
  }, 30_000);

  it("a format-bar wrap during concurrent typing stays valid", async () => {
    const projectId = await createProject(ownerId, { [FILE]: "Hello world, again" });
    const { list } = await startAndSync(projectId, FAST, { initial: "Hello world, again" }, { initial: "Hello world, again" });
    const [a, b] = list;
    messageDelayMs = 30;

    b.type(8, "X");
    b.type(b.text().length, " and again");
    a.view.dispatch({
      changes: [
        { from: 6, insert: "*" },
        { from: 11, insert: "*" },
      ],
      annotations: cm.isolateHistory.of("full"),
      userEvent: "input.format",
    });

    const expected = "Hello *woXrld*, again and again";
    await until(() => converged(list) && disk(projectId) === expected, "convergence", 10_000);
    expect(a.text()).toBe(expected);
    expect(b.text()).toBe(expected);
    expect(disk(projectId)).toBe(expected);
  }, 30_000);

  it("undo after a remote edit undoes only the local edit", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { list } = await startAndSync(projectId, FAST, {}, {});
    const [a, b] = list;
    a.type(0, "A ");
    b.type(b.text().length, " B");
    await until(() => converged(list) && a.text() === "A Hello world B", "both edits seen", 8000);

    a.undo();
    await until(() => converged(list) && disk(projectId) === "Hello world B", "undo", 8000);
    expect(a.text()).toBe("Hello world B");
    expect(b.text()).toBe("Hello world B");
    expect(disk(projectId)).toBe("Hello world B");
  }, 30_000);

  it("a server restart with unsaved edits restores the tab's text, once", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { r, list } = await startAndSync(projectId, SLOW, {});
    const [a] = list;
    a.type(11, "!");
    await until(() => !!a.collab.ws && a.collab.ws.log.includes("sent:update"), "edit sent");
    await sleep(100);
    expect(disk(projectId)).toBe(INITIAL);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      await startServer(r.port, FAST);
      await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
      await until(() => !!a.collab.ws && a.collab.ws.log.includes("handled:restored"), "restore acknowledged");
      await settle(() => disk(projectId) === "Hello world!");

      expect(a.text()).toBe("Hello world!");
      expect(a.collab.ytext.toString()).toBe("Hello world!");
      expect(disk(projectId)).toBe("Hello world!");
      // Counting: the restore is answered and saved, nothing is left unsaved.
      await settle(() => !client.hasUnsavedChanges(a.collab));
      expect(client.hasUnsavedChanges(a.collab)).toBe(false);

      a.type(12, "?");
      const b = openEditor(projectId);
      await until(() => b.synced(), "B's sync");
      const all = [a, b];
      await until(() => converged(all) && disk(projectId) === "Hello world!?", "convergence", 8000);
      expect(a.text()).toBe("Hello world!?");
      expect(b.text()).toBe("Hello world!?");
      expect(disk(projectId)).toBe("Hello world!?");
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("the server's text wins after a restart, and the rebind writes nothing", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { r, list } = await startAndSync(projectId, FAST, {});
    const [a] = list;
    const view = a.view;

    const before = a.collab.ws;
    await crash(r);
    writeProjectFile(projectId, FILE, "Changed elsewhere");
    await startServer(r.port, FAST);
    await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
    await settle(() => a.text() === "Changed elsewhere");

    expect(a.view).toBe(view);
    expect(a.text()).toBe("Changed elsewhere");
    expect(a.collab.ytext.toString()).toBe("Changed elsewhere");
    expect(a.replaced).toContain("Changed elsewhere");
    // Counting: nothing unsaved, and the rebind sent no update.
    expect(client.hasUnsavedChanges(a.collab)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);
    expect(a.collab.ws!.sent.filter((m) => m.type === "update")).toEqual([]);

    a.type(17, "!");
    await settle(() => disk(projectId) === "Changed elsewhere!");
    expect(disk(projectId)).toBe("Changed elsewhere!");
    expect(a.text()).toBe("Changed elsewhere!");
  }, 60_000);

  it("the server's text wins after a restart with a two-hunk difference", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { r, list } = await startAndSync(projectId, FAST, {});
    const [a] = list;
    const view = a.view;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      const changed = "Oh, Hello world and more";
      writeProjectFile(projectId, FILE, changed);
      await startServer(r.port, FAST);
      await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
      await settle(() => a.text() === changed);
      expect(a.view).toBe(view);
      expect(a.text()).toBe(changed);
      expect(a.collab.ytext.toString()).toBe(changed);

      a.type(changed.length, "!");
      await settle(() => disk(projectId) === changed + "!");
      expect(disk(projectId)).toBe(changed + "!");
      expect(a.text()).toBe(changed + "!");
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("typing before the first sync is kept once", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    await startServer(0, FAST);
    holdNewSockets = true;
    const a = openEditor(projectId, { initial: INITIAL });
    await until(() => !!a.collab.ws, "socket");
    holdNewSockets = false;
    a.type(6, "big ");
    expect(a.synced()).toBe(false);
    await sleep(100);
    a.collab.ws!.release();
    await until(() => a.synced(), "sync");

    await until(() => a.text() === "Hello big world" && a.collab.ytext.toString() === "Hello big world", "text", 5000);
    await until(() => disk(projectId) === "Hello big world", "disk", 5000);
    expect(a.text()).toBe("Hello big world");
    expect(a.collab.ytext.toString()).toBe("Hello big world");
    expect(disk(projectId)).toBe("Hello big world");
  }, 30_000);

  it("reconnecting to the same document keeps the editor and its cursor", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { list } = await startAndSync(projectId, FAST, {}, {});
    const [a, b] = list;
    const view = a.view;
    a.select(6, 6);

    const before = a.collab.ws!;
    before.terminate();
    b.type(0, "B ");
    await until(() => disk(projectId) === "B Hello world", "saved");
    await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "reconnect", RECONNECT_WAIT_MS);
    await settle(() => a.text() === "B Hello world");

    expect(a.view).toBe(view);
    expect(a.text()).toBe("B Hello world");
    expect(a.view.state.doc.sliceString(a.cursor(), a.cursor() + 5)).toBe("world");
  }, 30_000);

  it("a background collaboration is taken over, not duplicated", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { list } = await startAndSync(projectId, FAST, {});
    const [a] = list;

    holdNewSockets = true;
    const before = a.collab.ws!;
    before.terminate();
    a.type(11, "!");
    expect(a.text()).toBe("Hello world!");

    // The app lets the file go; the collaboration keeps draining.
    a.release();
    const oldView = a.view;
    const oldText = oldView.state.doc.toString();
    a.collab.ytext.doc!.transact(() => a.collab.ytext.insert(0, ">"));
    a.collab.ytext.doc!.transact(() => a.collab.ytext.delete(0, 1));
    expect(oldView.state.doc.toString()).toBe(oldText);

    // Reopen the file: the same collaboration comes back.
    const again = openEditor(projectId, { initial: INITIAL });
    expect(again.collab).toBe(a.collab);
    expect(again.text()).toBe("Hello world!");
    expect(again.collab.ytext.toString()).toBe("Hello world!");

    // The server comes back (the held sockets are let go).
    holdNewSockets = false;
    await sleep(100);
    for (const s of TestSocket.all) s.release();
    await until(() => disk(projectId) === "Hello world!", "disk", 10_000);
    await settle(() => again.text() === "Hello world!" && again.collab.ytext.toString() === "Hello world!");
    expect(again.text()).toBe("Hello world!");
    expect(again.collab.ytext.toString()).toBe("Hello world!");
    expect(disk(projectId)).toBe("Hello world!");
    expect(editors.filter((e) => e.collab === a.collab && !e.destroyed)).toHaveLength(1);
  }, 60_000);

  it("undo after a rebuild does not reach into the replaced doc", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const { r, list } = await startAndSync(projectId, SLOW, {});
    const [a] = list;
    a.type(11, "!");
    await until(() => !!a.collab.ws && a.collab.ws.log.includes("sent:update"), "edit sent");
    await sleep(100);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = a.collab.ws;
      await crash(r);
      await startServer(r.port, FAST);
      await until(() => !!a.collab.ws && a.collab.ws !== before && a.collab.ws.log.includes("handled:sync"), "resync", RECONNECT_WAIT_MS);
      await until(() => !!a.collab.ws && a.collab.ws.log.includes("handled:restored"), "restore acknowledged");
      await settle(() => disk(projectId) === "Hello world!");

      a.undo();
      await sleep(300);
      const b = openEditor(projectId);
      await until(() => b.synced(), "B's sync");
      await sleep(300);
      expect(a.text()).toBe("Hello world!");
      expect(a.collab.ytext.toString()).toBe("Hello world!");
      expect(b.text()).toBe("Hello world!");
      expect(disk(projectId)).toBe("Hello world!");
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it("read-only share-link viewers follow live and write links type", async () => {
    const projectId = await createProject(ownerId, { [FILE]: INITIAL });
    const readLink = await createShareLink(projectId, ownerId, { permission: "read" });
    const writeLink = await createShareLink(projectId, ownerId, { permission: "write" });
    const { list } = await startAndSync(
      projectId,
      FAST,
      {},
      { shareToken: readLink, readOnly: true },
      { shareToken: writeLink },
    );
    const [owner, viewer, writer] = list;
    expect(viewer.view.state.readOnly).toBe(true);

    owner.type(11, "!");
    await until(() => viewer.text() === "Hello world!", "viewer sees the owner");
    expect(viewer.view.state.readOnly).toBe(true);

    writer.type(12, "?");
    await until(() => converged(list) && disk(projectId) === "Hello world!?", "convergence", 8000);
    expect(owner.text()).toBe("Hello world!?");
    expect(viewer.text()).toBe("Hello world!?");
    expect(viewer.view.state.readOnly).toBe(true);
    expect(disk(projectId)).toBe("Hello world!?");
  }, 30_000);
});
