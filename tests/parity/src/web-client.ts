// Drives the real web client (apps/web/src/lib/collaboration/yjs-setup.ts) under Node against a
// parity server, through the TestSocket shim of apps/server/test/ws-reconnect.test.ts. The shim
// has switches that make the "network" misbehave; call shim.reset() after each test.
import { join } from "node:path";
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

/** A JSON message from the server, as the client received it. */
export interface ClientServerMessage {
  type: string;
  data: number[];
  lineage?: string;
  savedSeq?: number;
  missing?: boolean;
  diskHash?: string;
  seq?: number;
  replaced?: boolean;
}

/** A JSON message the client sent. */
export interface ClientSentMessage {
  type: string;
  data?: number[];
  seq?: number;
  base?: number[];
  ref?: string;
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
    this.on("message", (data) => this.received.push(JSON.parse(String(data))));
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
              const msg = JSON.parse(String(event.data));
              this.log.push(`handled:${msg.type}`);
              if (stripLineage && "lineage" in msg) {
                delete msg.lineage;
                handler.call(this, { data: JSON.stringify(msg) });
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
    const msg: ClientSentMessage = JSON.parse(String(data));
    const restore = msg.type === "update" && msg.base !== undefined;
    this.sent.push(msg);
    this.log.push(restore ? "sent:restore" : `sent:${msg.type}`);
    if (restore && holdAfterRestore) this.held = true;
    if (restore && loseRestores) return;
    if (restore && spoilRestores) {
      const noSuchState = Y.encodeStateVector(new Map([[1, 1]]) as unknown as Y.Doc);
      data = JSON.stringify({ ...msg, base: Array.from(noSuchState) });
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
