// Drives the real web client (apps/web/src/lib/collaboration/yjs-setup.ts) under Node against a
// parity server, through the TestSocket shim of the retired Node server's test/ws-reconnect.test.ts. The shim
// has switches that make the "network" misbehave; call shim.reset() after each test.
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import WsWebSocket from "ws";
import * as Y from "yjs";
import { REPO_ROOT } from "./target.js";
import { startServer, type TestServer } from "./server.js";

/** The parts of yjs-setup.ts these tests use. */
export interface ClientCollab {
  ytext: { toString(): string };
  ws: TestSocket | null;
  connected: boolean;
  destroy(): void;
}
export interface ClientModule {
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

/**
 * A message from the server, as the client received it: a text frame's JSON, or a binary frame
 * (protocol v3, D-211) flattened to the same shape: its header's fields, `data` the update bytes
 * and, for a sync, `stateVector`.
 */
export interface ClientServerMessage {
  type: string;
  data: number[];
  lineage?: string;
  full?: boolean;
  savedSeq?: number;
  missing?: boolean;
  diskHash?: string;
  readOnly?: boolean;
  ackApplied?: boolean;
  recovery?: number[];
  stateVector?: number[];
  seq?: number;
  restore?: boolean;
  replaced?: boolean;
}

/**
 * A message the client sent: a text frame's JSON, or a binary update frame (v3) flattened to
 * `{type: "update", data, seq, base?, ref?}`.
 */
export interface ClientSentMessage {
  type: string;
  data?: number[];
  seq?: number;
  base?: number[];
  ref?: string;
  /** A binary frame's length in bytes. */
  bytes?: number;
}

// ── Protocol v3 frames (D-211): `tag:u8`, then sections `(len:u32 BE, bytes)...`. ──
// tag 1 sync [header, update, stateVector] and tag 2 relay [header, update] from the server;
// tag 2 update [header {seq, ref?}, update(, base)] from the client. Headers are JSON objects.
// Written from the format, sharing no code with the web app's wire.ts.

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new Error("not a binary frame");
}

/** One binary frame from its tag and sections. */
export function buildFrame(tag: number, sections: Uint8Array[]): Buffer {
  const parts: Buffer[] = [Buffer.from([tag])];
  for (const s of sections) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(s.byteLength, 0);
    parts.push(len, Buffer.from(s.buffer, s.byteOffset, s.byteLength));
  }
  return Buffer.concat(parts);
}

/** Splits a binary frame; throws on a truncated or overlong section. */
export function splitFrame(data: unknown): { tag: number; sections: Buffer[] } {
  const buf = toBuffer(data);
  if (buf.length < 1) throw new Error("empty frame");
  const sections: Buffer[] = [];
  let pos = 1;
  while (pos < buf.length) {
    if (pos + 4 > buf.length) throw new Error("truncated length");
    const len = buf.readUInt32BE(pos);
    pos += 4;
    if (pos + len > buf.length) throw new Error("overlong section");
    sections.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  return { tag: buf[0]!, sections };
}

const parseHeader = (b: Buffer): Record<string, unknown> => JSON.parse(b.toString("utf8"));

/** A frame from the server, flattened (see ClientServerMessage). */
function flattenServer(data: unknown): ClientServerMessage {
  if (typeof data === "string") return JSON.parse(data);
  const { tag, sections } = splitFrame(data);
  if (tag === 1 && sections.length === 3) {
    return {
      type: "sync",
      ...parseHeader(sections[0]!),
      data: Array.from(sections[1]!),
      stateVector: Array.from(sections[2]!),
    };
  }
  if (tag === 2 && sections.length === 2) {
    return { type: "update", ...parseHeader(sections[0]!), data: Array.from(sections[1]!) };
  }
  throw new Error(`bad server frame: tag ${tag}, ${sections.length} sections`);
}

/** A frame the client sent, flattened (see ClientSentMessage). */
function flattenSent(data: unknown): ClientSentMessage {
  if (typeof data === "string") return JSON.parse(data);
  const { tag, sections } = splitFrame(data);
  if (tag !== 2 || (sections.length !== 2 && sections.length !== 3)) {
    throw new Error(`bad client frame: tag ${tag}, ${sections.length} sections`);
  }
  const header = parseHeader(sections[0]!);
  return {
    type: "update",
    data: Array.from(sections[1]!),
    seq: header.seq as number,
    ...(sections[2] ? { base: Array.from(sections[2]) } : {}),
    ...(typeof header.ref === "string" ? { ref: header.ref } : {}),
    bytes: toBuffer(data).byteLength,
  };
}

/** An ArrayBuffer of exactly `buf`'s bytes, as a browser socket with binaryType "arraybuffer" delivers. */
function arrayBufferOf(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

// Switches of the shim; shim.reset() restores these.
let messageDelayMs = 0;
let holdNewSockets = false;
let holdAfterRestore = false;
let loseRestores = false;
let spoilRestores = false;
let stripLineage = false;
/** The cookie of the client being opened; each of its sockets, reconnects included, sends it. */
let cookieForNewClient = "";
const cookieBySession = new Map<string, string>();

/** The cookie a client socket sends: none on a share link, else its client's. */
function cookieFor(url: string): string | null {
  if (url.includes("shareToken=")) return null;
  const session = new URL(url).searchParams.get("session") ?? "";
  let cookie = cookieBySession.get(session);
  if (cookie === undefined) {
    cookie = cookieForNewClient;
    cookieBySession.set(session, cookie);
  }
  return cookie;
}
const onmessageAttribute = Object.getOwnPropertyDescriptor(WsWebSocket.prototype, "onmessage")!;

/**
 * The browser's WebSocket, as the client sees it: sends its client's cookie (none on a share
 * link), and records what the client sent and when it handled each message from the server.
 */
export class TestSocket extends WsWebSocket {
  /** Every socket the client opened, in order. */
  static readonly all: TestSocket[] = [];
  /** Messages from the server, in order of arrival. */
  readonly received: ClientServerMessage[] = [];
  /** Messages the client sent (restores that were lost or spoiled are recorded as the client made them). */
  readonly sent: ClientSentMessage[] = [];
  /** "sent:<type>" ("sent:restore" for a based update) and "handled:<type>", in the order the client did them. */
  readonly log: string[] = [];
  /** The close code, once closed. */
  closeCode: number | null = null;
  private held = holdNewSockets;
  private readonly queued: Array<() => void> = [];

  /** Lets the client handle the messages held so far, and later ones as they come. */
  release(): void {
    this.held = false;
    for (const deliver of this.queued.splice(0)) deliver();
  }

  constructor(url: string) {
    const cookie = cookieFor(url);
    super(url, { headers: cookie === null || cookie === "" ? {} : { Cookie: cookie } });
    TestSocket.all.push(this);
    this.on("message", (data, isBinary) => this.received.push(flattenServer(isBinary ? data : String(data))));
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
              // Binary frames reach the client as an ArrayBuffer (it sets binaryType).
              const data =
                typeof event.data === "string" ? event.data : arrayBufferOf(toBuffer(event.data));
              const msg = flattenServer(data);
              this.log.push(`handled:${msg.type}`);
              if (stripLineage && "lineage" in msg) {
                if (typeof data === "string") {
                  const rest = JSON.parse(data) as Record<string, unknown>;
                  delete rest.lineage;
                  handler.call(this, { data: JSON.stringify(rest) });
                } else {
                  const { tag, sections } = splitFrame(data);
                  const header = parseHeader(sections[0]!);
                  delete header.lineage;
                  const frame = buildFrame(tag, [Buffer.from(JSON.stringify(header)), ...sections.slice(1)]);
                  handler.call(this, { data: arrayBufferOf(frame) });
                }
              } else {
                handler.call(this, { data });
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
    const msg = flattenSent(data);
    const restore = msg.type === "update" && msg.base !== undefined;
    this.sent.push(msg);
    this.log.push(restore ? "sent:restore" : `sent:${msg.type}`);
    if (restore && holdAfterRestore) this.held = true;
    if (restore && loseRestores) return;
    if (restore && spoilRestores) {
      const noSuchState = Y.encodeStateVector(new Map([[1, 1]]) as unknown as Y.Doc);
      const header: Record<string, unknown> = { seq: msg.seq, ...(msg.ref !== undefined ? { ref: msg.ref } : {}) };
      data = buildFrame(2, [Buffer.from(JSON.stringify(header)), Uint8Array.from(msg.data ?? []), noSuchState]);
    }
    (super.send as (...args: unknown[]) => void)(data, ...rest);
  }
}

/** The shim's switches. Set them before the client opens its sockets; reset() clears all of them. */
export const shim = {
  /** Delay before the client handles each message from the server (network latency). */
  get messageDelayMs() {
    return messageDelayMs;
  },
  set messageDelayMs(v: number) {
    messageDelayMs = v;
  },
  /** New sockets start held: the client handles nothing from the server until release(). */
  get holdNewSockets() {
    return holdNewSockets;
  },
  set holdNewSockets(v: boolean) {
    holdNewSockets = v;
  },
  /** A socket that sends a based update (a restore) is held right after, so its answer waits. */
  get holdAfterRestore() {
    return holdAfterRestore;
  },
  set holdAfterRestore(v: boolean) {
    holdAfterRestore = v;
  },
  /** Restores are recorded but never reach the server, as if lost. */
  get loseRestores() {
    return loseRestores;
  },
  set loseRestores(v: boolean) {
    loseRestores = v;
  },
  /** Restores reach the server with a base no document has, so it refuses them. */
  get spoilRestores() {
    return spoilRestores;
  },
  set spoilRestores(v: boolean) {
    spoilRestores = v;
  },
  /** `lineage` is removed from every server message before the client sees it. */
  get stripLineage() {
    return stripLineage;
  },
  set stripLineage(v: boolean) {
    stripLineage = v;
  },
  /** Every socket the client opened so far. */
  get sockets(): readonly TestSocket[] {
    return TestSocket.all;
  },
  /** Clears every switch, the cookie memory and the socket list. */
  reset(): void {
    messageDelayMs = 0;
    holdNewSockets = false;
    holdAfterRestore = false;
    loseRestores = false;
    spoilRestores = false;
    stripLineage = false;
    cookieForNewClient = "";
    cookieBySession.clear();
    TestSocket.all.length = 0;
  },
};

/** The page's location, read by the client to build its socket URL. */
const browserWindow = { location: { protocol: "http:", host: "" } };

// A computed path, so parity's tsc never type-checks the web app's file.
const CLIENT_MODULE = join(REPO_ROOT, "apps/web/src/lib/collaboration/yjs-setup.ts");
let client: ClientModule | null = null;

/** Installs the fake window and WebSocket, and loads the web client once. */
export async function loadWebClient(): Promise<ClientModule> {
  (globalThis as Record<string, unknown>).window = browserWindow;
  (globalThis as Record<string, unknown>).WebSocket = TestSocket;
  client ??= (await import(/* @vite-ignore */ CLIENT_MODULE)) as ClientModule;
  return client;
}

export interface Client {
  collab: ClientCollab;
  /** Texts the client passed to onReplaced. */
  replaced: string[];
  /** Reasons the client passed to onTooLarge. */
  tooLarge: string[];
  /** How many times the client called onRestoredOver. */
  readonly restoredOver: number;
}

const opened: ClientCollab[] = [];

/**
 * Opens a web client on `file` (default main.typ) of the project, with `cookie` ("token=<jwt>",
 * none by default) or `shareToken`. Clients opened here are destroyed by closeClients().
 */
export function openClient(
  server: TestServer,
  projectId: string,
  opts: { file?: string; shareToken?: string; cookie?: string; onOpen?: () => void } = {},
): Client {
  if (!client) throw new Error("loadWebClient() first");
  browserWindow.location.host = `127.0.0.1:${server.port}`;
  const replaced: string[] = [];
  const tooLarge: string[] = [];
  let restoredOver = 0;
  let wasConnected = false;
  cookieForNewClient = opts.cookie ?? "";
  const collab = client.setupCollaboration(
    projectId,
    opts.file ?? "main.typ",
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
  opened.push(collab);
  return {
    collab,
    replaced,
    tooLarge,
    get restoredOver() {
      return restoredOver;
    },
  };
}

/** Destroys every client openClient made. */
export function closeClients(): void {
  for (const c of opened.splice(0)) c.destroy();
}

/** Replaces [from, to) with `text`, as the editor would report it: a CodeMirror ChangeSet. */
export function edit(collab: ClientCollab, from: number, to: number, text: string): void {
  if (!client) throw new Error("loadWebClient() first");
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
export function type(collab: ClientCollab, at: number, text: string): void {
  edit(collab, at, at, text);
}

/**
 * A crash and restart: SIGKILLs the server and starts a new one on the same port and data dir
 * (its env kept, `env` merged over it). Documents in memory are lost; the files stay.
 */
export async function restart(server: TestServer, env?: Record<string, string | undefined>): Promise<TestServer> {
  await server.stop("SIGKILL");
  return startServer({
    target: server.target,
    dataDir: server.dataDir,
    port: server.port,
    env: { ...server.env, ...env },
  });
}

// ── Helpers added for the ported ws-editor-binding / ws-text-source / ws-reconnect rows (C8) ──

/** The collaboration with its real Y.Text, which the base ClientCollab type hides. */
export type FullCollab = Omit<ClientCollab, "ytext"> & { ytext: Y.Text };

/** Views a collaboration with its real Y.Text. */
export function full(collab: ClientCollab): FullCollab {
  return collab as unknown as FullCollab;
}

/** What the editor binding reads from a collaboration (yjs-setup.ts textSource). */
export interface TextSource {
  text(): Y.Text;
  synced(): boolean;
  onSync(listener: () => void): () => void;
}

/** The parts of yjs-setup.ts the C8 rows use on top of ClientModule. */
export interface ClientModuleExt extends ClientModule {
  textSource(state: ClientCollab): TextSource;
  clearCollabNotices(): void;
}

/** Runs `fn` (which opens a client) with `cookie` as the cookie that client's sockets send. */
export function withCookie<T>(cookie: string, fn: () => T): T {
  cookieForNewClient = cookie;
  try {
    return fn();
  } finally {
    cookieForNewClient = "";
  }
}

/** Points the fake window (the one loadWebClient installed) at the server. */
export function pointWebClientAt(server: TestServer): void {
  browserWindow.location.host = `127.0.0.1:${server.port}`;
}

/** The fake window the web client sees under loadWebClient(); rows may add listeners to it. */
export function fakeWindow(): Record<string, unknown> {
  return browserWindow as unknown as Record<string, unknown>;
}

/**
 * Makes the socket class the client opens corrupt the data of the next `sync` message it
 * receives (to [255, 255, 255]) after armCorruptSync() is called. Call once after loadWebClient().
 */
export function installCorruptingSocket(): { arm(): void; disarm(): void } {
  let armed = false;
  class CorruptingSocket extends TestSocket {
    override emit(event: string | symbol, ...args: unknown[]): boolean {
      if (armed && event === "message") {
        // Syncs are binary v3 frames (tag 1: [header, update, stateVector]); text frames pass through.
        const original = args[0];
        if (typeof original !== "string") {
          const { tag, sections } = splitFrame(original);
          if (tag === 1 && sections.length === 3) {
            armed = false;
            const frame = buildFrame(1, [sections[0]!, Uint8Array.from([255, 255, 255]), sections[2]!]);
            args[0] =
              original instanceof ArrayBuffer
                ? frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength)
                : frame;
          }
        }
      }
      return super.emit(event, ...args);
    }
  }
  (globalThis as Record<string, unknown>).WebSocket = CorruptingSocket;
  return {
    arm: () => {
      armed = true;
    },
    disarm: () => {
      armed = false;
    },
  };
}

// CodeMirror and the editor binding, under a jsdom document made by hand.
export interface CMState {
  doc: { toString(): string; length: number; sliceString(from: number, to?: number): string };
  selection: { main: { anchor: number; head: number } };
  readOnly: boolean;
}
export interface CMView {
  state: CMState;
  dispatch(spec: unknown): void;
  destroy(): void;
}
export interface EditorBindingHandle {
  destroy(): void;
}
export interface EditorStack {
  client: ClientModuleExt;
  cm: {
    EditorState: { create(config: unknown): CMState };
    EditorView: new (config: unknown) => CMView;
    runScopeHandlers(view: CMView, event: unknown, scope: string): boolean;
    isolateHistory: { of(value: string): unknown };
  };
  binding: { bindEditor(view: CMView, source: TextSource): EditorBindingHandle };
  editorExtensions(opts: { readOnly: boolean }): unknown[];
  /** Other people's cursors as the editor draws them (D-503). */
  drawnCursors(view: CMView): { name: string; anchor: number; head: number }[];
  /** The page's location is this server (the client builds its socket URL from it). */
  pointAt(server: TestServer): void;
  /** A keyboard event of the jsdom window. */
  keyboardEvent(init: Record<string, unknown>): unknown;
  document: unknown;
}

/**
 * Lets Node load the Typst language's `.wasm` module the way a bundler does (the web app's
 * Vite plugin does this in apps/web; this harness has no such plugin): the module's exports are
 * those of an instance made with the sibling JS file as its imports.
 */
function registerWasmLoader(): void {
  const hooks = `
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function load(url, context, nextLoad) {
  if (!url.endsWith(".wasm")) return nextLoad(url, context);
  const mod = new WebAssembly.Module(readFileSync(fileURLToPath(url)));
  const imports = [...new Set(WebAssembly.Module.imports(mod).map((i) => i.module))];
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  const source = [
    'import { readFileSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    ...imports.map((m, i) => "import * as i" + i + " from " + JSON.stringify(m) + ";"),
    "const instance = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(fileURLToPath(import.meta.url))), {",
    ...imports.map((m, i) => JSON.stringify(m) + ": i" + i + ","),
    "});",
    ...names.map((n) => "export const " + n + " = instance.exports[" + JSON.stringify(n) + "];"),
  ].join("\\n");
  return { format: "module", source, shortCircuit: true };
}
`;
  register("data:text/javascript;base64," + Buffer.from(hooks).toString("base64"));
}

/**
 * Installs a jsdom document as the page (before CodeMirror is imported), loads the real web
 * client, CodeMirror, the editor binding and the app's editor extensions, and leaves the jsdom
 * window as `window` for the client.
 */
export async function loadEditorStack(): Promise<EditorStack> {
  const WEB = join(REPO_ROOT, "apps/web");
  const jsdomModule = (await import(/* @vite-ignore */ pathToFileURL(createRequire(import.meta.url).resolve("jsdom")).href)) as {
    JSDOM?: new (html: string, opts: Record<string, unknown>) => { window: unknown; reconfigure(o: { url: string }): void };
    default?: { JSDOM: new (html: string, opts: Record<string, unknown>) => { window: unknown; reconfigure(o: { url: string }): void } };
  };
  const JSDOM = (jsdomModule.JSDOM ?? jsdomModule.default!.JSDOM)!;
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://127.0.0.1/",
    pretendToBeVisual: true,
  });
  const win = dom.window as Record<string, unknown>;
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
      value:
        typeof value === "function" && !/^[A-Z]/.test(name)
          ? (value as (...a: unknown[]) => unknown).bind(dom.window)
          : value,
    });
  }
  (globalThis as Record<string, unknown>).self = dom.window;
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

  registerWasmLoader();
  const client = (await loadWebClient()) as ClientModuleExt;
  (globalThis as Record<string, unknown>).window = dom.window;
  const cmDist = (pkg: string) => join(WEB, "node_modules/@codemirror", pkg, "dist/index.js");
  const state = (await import(/* @vite-ignore */ cmDist("state"))) as Record<string, unknown>;
  const view = (await import(/* @vite-ignore */ cmDist("view"))) as Record<string, unknown>;
  const commands = (await import(/* @vite-ignore */ cmDist("commands"))) as Record<string, unknown>;
  const binding = (await import(/* @vite-ignore */ join(WEB, "src/lib/collaboration/editor-binding.ts"))) as {
    bindEditor: EditorStack["binding"]["bindEditor"];
  };
  const extensions = (await import(/* @vite-ignore */ join(WEB, "src/components/Editor/editorExtensions.ts"))) as {
    editorExtensions: EditorStack["editorExtensions"];
  };
  const remote = (await import(/* @vite-ignore */ join(WEB, "src/lib/collaboration/remote-cursors.ts"))) as {
    remoteCursorField: unknown;
  };
  return {
    client,
    cm: {
      EditorState: state.EditorState as EditorStack["cm"]["EditorState"],
      EditorView: view.EditorView as EditorStack["cm"]["EditorView"],
      runScopeHandlers: view.runScopeHandlers as EditorStack["cm"]["runScopeHandlers"],
      isolateHistory: commands.isolateHistory as EditorStack["cm"]["isolateHistory"],
    },
    binding: { bindEditor: binding.bindEditor },
    editorExtensions: extensions.editorExtensions,
    drawnCursors: (view) => {
      const state = view.state as unknown as {
        field(f: unknown, require: false): Map<number, { name: string; anchor: number; head: number }> | undefined;
      };
      const drawn = state.field(remote.remoteCursorField, false);
      return [...(drawn?.values() ?? [])].map(({ name, anchor, head }) => ({ name, anchor, head }));
    },
    pointAt: (server) => dom.reconfigure({ url: `http://127.0.0.1:${server.port}/` }),
    keyboardEvent: (init) => new (win.KeyboardEvent as new (type: string, init: unknown) => unknown)("keydown", init),
    document: win.document,
  };
}
