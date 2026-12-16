import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { decodeServerFrame, encodeClientUpdate, flattenServerFrame } from "./ws-frames.js";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import WebSocket from "ws";
import * as Y from "yjs";
import {
  createYjsWebSocket,
  registerYjsRoute,
  MAX_WS_MESSAGE_BYTES,
  YJS_PROTOCOL_VERSION,
} from "../src/ws/yjs-route.js";
import { _openDocKeysForTests } from "../src/ws/yjs-server.js";
import { readProjectFile } from "../src/lib/storage.js";
import {
  authCookie,
  createProject,
  createShareLink,
  createUser,
} from "./helpers.js";

const CONTENT = "= Hello\n\nSecret project content.";

/** A JSON message from the server: `sync` / `update` carry an encoded Y update. */
interface ServerMessage {
  type: string;
  data: number[];
}

interface Conn {
  ws: WebSocket;
  messages: ServerMessage[];
  /** Resolves on close. code = WS close code (1006 if the upgrade was refused). */
  closed: Promise<{ code: number; reason: string; refused: boolean }>;
  firstMessage: Promise<ServerMessage>;
}

/**
 * Opens a socket on `path`, with the protocol version the web client sends
 * (`v=`), so a refusal is the server's answer to the rest of the request.
 */
function connect(port: number, path: string, cookie?: string): Conn {
  const versioned = `${path}${path.includes("?") ? "&" : "?"}v=${YJS_PROTOCOL_VERSION}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${versioned}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  const messages: ServerMessage[] = [];
  let opened = false;
  let resolveFirst!: (m: ServerMessage) => void;
  const firstMessage = new Promise<ServerMessage>((r) => (resolveFirst = r));
  ws.on("open", () => (opened = true));
  ws.on("message", (data, isBinary) => {
    const msg = flattenServerFrame(decodeServerFrame(data, isBinary)) as ServerMessage;
    messages.push(msg);
    if (messages.length === 1) resolveFirst(msg);
  });
  ws.on("error", () => {}); // refused upgrades surface as error + close(1006)
  const closed = new Promise<{ code: number; reason: string; refused: boolean }>((resolve) => {
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString(), refused: !opened }));
  });
  return { ws, messages, closed, firstMessage };
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout: ${label}`)), ms)),
  ]);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function docText(update: number[]): string {
  const d = new Y.Doc();
  Y.applyUpdate(d, new Uint8Array(update));
  return d.getText("content").toString();
}

async function startServer(
  configure: (app: Hono) => { injectWebSocket: (s: ServerType) => void },
) {
  const app = new Hono();
  const { injectWebSocket } = configure(app);
  let server!: ServerType;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) =>
      resolve(info.port)
    );
  });
  injectWebSocket(server);
  return { port, server };
}

let port: number;
let server: ServerType;
let ownerCookie: string;
let strangerCookie: string;
let projectId: string;
let otherProjectId: string;
let readLink: string;
const open: WebSocket[] = [];

beforeAll(async () => {
  const ownerId = await createUser("Owner");
  const strangerId = await createUser("Stranger");
  ownerCookie = await authCookie(ownerId);
  strangerCookie = await authCookie(strangerId);
  projectId = await createProject(ownerId, { "main.typ": CONTENT, "ro.typ": "read only" });
  otherProjectId = await createProject(ownerId, { "main.typ": "other" });
  readLink = await createShareLink(projectId, ownerId, { permission: "read" });
  ({ port, server } = await startServer((app) => createYjsWebSocket(app)));
});

afterAll(async () => {
  for (const ws of open) ws.terminate();
  await new Promise<void>((r) => server.close(() => r()));
});

function track(c: Conn): Conn {
  open.push(c.ws);
  return c;
}

describe("allowed connections", () => {
  it("owner receives a sync message that decodes to the file content", async () => {
    const c = track(connect(port, `/ws/yjs/${projectId}/main.typ`, ownerCookie));
    const msg = await withTimeout(c.firstMessage, 3000, "owner sync");
    expect(msg.type).toBe("sync");
    expect(docText(msg.data)).toBe(CONTENT);
    expect(_openDocKeysForTests()).toContain(`${projectId}:main.typ`);
  });

  it("read share token works for its own project and its updates are ignored", async () => {
    const owner = track(connect(port, `/ws/yjs/${projectId}/ro.typ`, ownerCookie));
    await withTimeout(owner.firstMessage, 3000, "owner sync");

    const reader = track(
      connect(port, `/ws/yjs/${projectId}/ro.typ?shareToken=${encodeURIComponent(readLink)}`)
    );
    const sync = await withTimeout(reader.firstMessage, 3000, "reader sync");
    expect(sync.type).toBe("sync");
    expect(docText(sync.data)).toBe("read only");

    // Reader tries to edit: server must ignore it.
    const d = new Y.Doc();
    Y.applyUpdate(d, new Uint8Array(sync.data));
    d.getText("content").insert(0, "HACKED ");
    reader.ws.send(encodeClientUpdate({}, Y.encodeStateAsUpdate(d)));
    await sleep(300);
    expect(owner.messages.filter((m) => m.type === "update")).toHaveLength(0);

    const late = track(connect(port, `/ws/yjs/${projectId}/ro.typ`, ownerCookie));
    const lateSync = await withTimeout(late.firstMessage, 3000, "late sync");
    expect(docText(lateSync.data)).toBe("read only");
  });
});

describe("refused connections", () => {
  async function expectRefused(c: Conn, opts: { exactly1008?: boolean } = {}) {
    const { code, reason, refused } = await withTimeout(c.closed, 3000, "close");
    expect(c.messages).toHaveLength(0);
    if (opts.exactly1008) {
      expect(code).toBe(1008);
      // Refused by authorization, not by the protocol-version check.
      expect(reason).toBe("Unauthorized");
    } else {
      // Either closed by policy after upgrade, or upgrade refused at HTTP level.
      expect(code === 1008 || refused).toBe(true);
    }
  }

  it("no cookie and no share token: zero messages, close 1008, no doc created", async () => {
    const before = _openDocKeysForTests();
    const c = connect(port, `/ws/yjs/${projectId}/denied-anon.typ`);
    await expectRefused(c, { exactly1008: true });
    expect(_openDocKeysForTests()).toEqual(before);
  });

  it("stranger JWT: zero messages, close 1008, no doc created", async () => {
    const before = _openDocKeysForTests();
    const c = connect(port, `/ws/yjs/${projectId}/denied-stranger.typ`, strangerCookie);
    await expectRefused(c, { exactly1008: true });
    expect(_openDocKeysForTests()).toEqual(before);
  });

  it("read share token for a different existing project: close 1008", async () => {
    const before = _openDocKeysForTests();
    const c = connect(
      port,
      `/ws/yjs/${otherProjectId}/main.typ?shareToken=${encodeURIComponent(readLink)}`
    );
    await expectRefused(c, { exactly1008: true });
    expect(_openDocKeysForTests()).toEqual(before);
  });

  const traversalShapes: Array<[string, boolean]> = [
    // [path, reaches the route (so must be exactly 1008)]
    ["/ws/yjs/..%2F/main.typ", true],
    ["/ws/yjs/..%2F..%2F/db.sqlite", true],
    ["/ws/yjs/..%2F..%2Fdb.sqlite/x", true],
    ["/ws/yjs/..%2F..%2Fdb.sqlite", false], // single segment: route does not match
    ["/ws/yjs/%2E%2E/db.sqlite", false], // URL-normalised away by the client
    ["/ws/yjs/..%5C..%5C/db.sqlite", true],
  ];
  for (const [path, reachesRoute] of traversalShapes) {
    it(`owner cookie + ${path}: zero messages, refused`, async () => {
      const before = _openDocKeysForTests();
      const c = connect(port, path, ownerCookie);
      await expectRefused(c, { exactly1008: reachesRoute });
      expect(_openDocKeysForTests()).toEqual(before);
    });
  }

  it("owner cookie + traversal in the file path segment: close 1008", async () => {
    const before = _openDocKeysForTests();
    const c = connect(port, `/ws/yjs/${projectId}/..%2F..%2F..%2Fdb.sqlite`, ownerCookie);
    await expectRefused(c, { exactly1008: true });
    expect(_openDocKeysForTests()).toEqual(before);
  });

  it("share token + ..%2F project segment: close 1008", async () => {
    const c = connect(port, `/ws/yjs/..%2F/main.typ?shareToken=${encodeURIComponent(readLink)}`);
    await expectRefused(c, { exactly1008: true });
  });
});

describe("message size limit", () => {
  it("MAX_WS_MESSAGE_BYTES is 8 MiB", () => {
    expect(MAX_WS_MESSAGE_BYTES).toBe(8 * 1024 * 1024);
  });

  it("an oversize message closes the connection with 1009 (ws maxPayload)", async () => {
    const c = track(connect(port, `/ws/yjs/${projectId}/big.typ`, ownerCookie));
    await withTimeout(c.firstMessage, 3000, "sync");
    c.ws.send("x".repeat(MAX_WS_MESSAGE_BYTES + 1));
    const { code } = await withTimeout(c.closed, 5000, "close after oversize");
    expect(code).toBe(1009);
    expect(readProjectFile(projectId, "big.typ")).toBeNull();
  });

  it("a message just under the limit is accepted", async () => {
    const c = track(connect(port, `/ws/yjs/${projectId}/under.typ`, ownerCookie));
    await withTimeout(c.firstMessage, 3000, "sync");
    c.ws.send(JSON.stringify({ type: "awareness", pad: "x".repeat(1024 * 1024) }));
    await sleep(200);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("handler guard also closes with 1009 when ws maxPayload is not configured", async () => {
    // Server built without createYjsWebSocket(), so ws keeps its 100 MiB default.
    const s = await startServer((app) => {
      const nodeWs = createNodeWebSocket({ app });
      registerYjsRoute(app, nodeWs.upgradeWebSocket);
      return nodeWs;
    });
    try {
      const c = track(connect(s.port, `/ws/yjs/${projectId}/guard.typ`, ownerCookie));
      await withTimeout(c.firstMessage, 3000, "sync");
      c.ws.send("x".repeat(MAX_WS_MESSAGE_BYTES + 1));
      const { code } = await withTimeout(c.closed, 5000, "close after oversize");
      expect(code).toBe(1009);
    } finally {
      await new Promise<void>((r) => s.server.close(() => r()));
    }
  });
});
