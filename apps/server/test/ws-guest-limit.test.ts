import { describe, it, expect, beforeAll, afterAll, vi, type MockInstance } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import WebSocket from "ws";
import * as Y from "yjs";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import { GUEST_MAX_FILE_BYTES, GUEST_MAX_PROJECT_BYTES } from "../src/lib/guest.js";
import { readProjectFile } from "../src/lib/storage.js";
import { createYjsWebSocket, YJS_PROTOCOL_VERSION } from "../src/ws/yjs-route.js";
import { _openDocKeysForTests, handleYjsConnection } from "../src/ws/yjs-server.js";
import { decodeServerFrame, encodeClientUpdate, type DecodedFrame } from "./ws-frames.js";
import { authCookie, createGuest, createProject, createUser } from "./helpers.js";

// Documents are saved 5 s after the last edit (yjs-server.ts scheduleSave).
const SAVE_WAIT_MS = 10_000;
const TOO_LARGE_REASON = "Document too large. Sign in to store larger documents.";
const SAVE_FAILED_REASON = "Could not save the file";
const FILE_UNREADABLE_REASON = "File cannot be opened";
const NOT_A_FILE_REASON = "Not a file";

// Exactly GUEST_MAX_FILE_BYTES in UTF-8 but half as many characters, so a
// check that counted characters instead of bytes would let it through.
const AT_CAP_MULTIBYTE = "é".repeat(GUEST_MAX_FILE_BYTES / 2);
const AT_CAP_ASCII = "x".repeat(GUEST_MAX_FILE_BYTES);

interface Conn {
  ws: WebSocket;
  /** The client's copy of the document, filled from the server's sync message. */
  doc: Y.Doc;
  synced: Promise<void>;
  closed: Promise<{ code: number; reason: string }>;
}

let port: number;
let server: ServerType;
const open: WebSocket[] = [];

function connect(projectId: string, cookie: string, filePath = "main.typ"): Conn {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/yjs/${projectId}/${filePath}?v=${YJS_PROTOCOL_VERSION}`, {
    headers: { Cookie: cookie },
  });
  open.push(ws);
  ws.on("error", () => {});
  const doc = new Y.Doc();
  const synced = new Promise<void>((resolve) =>
    ws.once("message", (data) => {
      Y.applyUpdate(doc, (decodeServerFrame(data, true) as DecodedFrame).update);
      resolve();
    }),
  );
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  return { ws, doc, synced, closed };
}

/** Send an edit that inserts `text` at the start of the synced document. */
function insert(c: Conn, text: string): void {
  const before = Y.encodeStateVector(c.doc);
  c.doc.getText("content").insert(0, text);
  const update = Y.encodeStateAsUpdate(c.doc, before);
  c.ws.send(encodeClientUpdate({ seq: 1 }, update));
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout: ${label}`)), ms)),
  ]);
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + SAVE_WAIT_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForFile(projectId: string, expected: string): Promise<void> {
  const deadline = Date.now() + SAVE_WAIT_MS;
  while (readProjectFile(projectId, "main.typ") !== expected) {
    if (Date.now() > deadline) throw new Error("timeout: file was not saved");
    await new Promise((r) => setTimeout(r, 100));
  }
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

// The real app, wired as in index.ts, so tests can also change files over HTTP.
beforeAll(async () => {
  const { injectWebSocket } = createYjsWebSocket(app);
  port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  });
  injectWebSocket(server);
});

afterAll(async () => {
  for (const ws of open) ws.terminate();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("guest file-size cap on websocket saves", () => {
  it.concurrent("a guest's document at the cap is saved", async () => {
    const guest = await createGuest();
    const initial = AT_CAP_ASCII.slice(1);
    const projectId = await createProject(guest, { "main.typ": initial });
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 15000, "sync");

    insert(c, "y");
    await waitForFile(projectId, "y" + initial);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it.concurrent("a guest's document over the cap is not written and its sockets close with 1009", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, { "main.typ": AT_CAP_MULTIBYTE });
    const cookie = await authCookie(guest);
    const editor = connect(projectId, cookie);
    const viewer = connect(projectId, cookie);
    await withTimeout(Promise.all([editor.synced, viewer.synced]), 5000, "sync");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      insert(editor, "y");
      const closes = await withTimeout(Promise.all([editor.closed, viewer.closed]), SAVE_WAIT_MS, "close");
      for (const close of closes) {
        expect(close).toEqual({ code: 1009, reason: TOO_LARGE_REASON });
      }
      expect(readProjectFile(projectId, "main.typ")).toBe(AT_CAP_MULTIBYTE);
      const logged = warn.mock.calls.filter((args) => String(args[0]).includes(projectId));
      expect(logged).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  }, 20_000);

  it.concurrent("the same oversized content in a real user's project is saved", async () => {
    const user = await createUser();
    const projectId = await createProject(user, { "main.typ": AT_CAP_MULTIBYTE });
    const c = connect(projectId, await authCookie(user));
    await withTimeout(c.synced, 15000, "sync");

    insert(c, "y");
    await waitForFile(projectId, "y" + AT_CAP_MULTIBYTE);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it.concurrent("a guest project claimed by a real user while open is no longer capped", async () => {
    const guest = await createGuest();
    const user = await createUser();
    const projectId = await createProject(guest, { "main.typ": AT_CAP_MULTIBYTE });
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 15000, "sync");

    // As claimGuestProjects does on sign-in.
    await db.update(schema.projects).set({ ownerId: user }).where(eq(schema.projects.id, projectId));
    insert(c, "y");
    await waitForFile(projectId, "y" + AT_CAP_MULTIBYTE);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);
});

describe("guest project-size cap and new files on websocket", () => {
  let warn: MockInstance<typeof console.warn>;
  beforeAll(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterAll(() => warn.mockRestore());

  it.concurrent("a guest's save that brings the project to exactly the cap is saved", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, projectOfSize(GUEST_MAX_PROJECT_BYTES - 1));
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 15000, "sync");

    insert(c, "y");
    await waitForFile(projectId, "y= Hello");
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it.concurrent("a guest's save that would take the project over the cap is not written and closes with 1009", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, projectOfSize(GUEST_MAX_PROJECT_BYTES));
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 15000, "sync");

    insert(c, "y");
    const close = await withTimeout(c.closed, SAVE_WAIT_MS, "close");
    expect(close).toEqual({ code: 1009, reason: TOO_LARGE_REASON });
    expect(readProjectFile(projectId, "main.typ")).toBe("= Hello");
    const logged = warn.mock.calls.filter((args) => String(args[0]).includes(projectId));
    expect(logged).toHaveLength(1);
  }, 20_000);

  it.concurrent("the same save in a real user's project is written", async () => {
    const user = await createUser();
    const projectId = await createProject(user, projectOfSize(GUEST_MAX_PROJECT_BYTES));
    const c = connect(projectId, await authCookie(user));
    await withTimeout(c.synced, 15000, "sync");

    insert(c, "y");
    await waitForFile(projectId, "y= Hello");
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it.concurrent("a guest's socket for a file that is not on disk is refused with 1008", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest);
    const c = connect(projectId, await authCookie(guest), "new.typ");
    const close = await withTimeout(c.closed, 5000, "close");

    expect(close).toEqual({ code: 1008, reason: "File not found" });
    expect(readProjectFile(projectId, "new.typ")).toBeNull();
    expect(_openDocKeysForTests()).not.toContain(`${projectId}:new.typ`);
  }, 20_000);

  it.concurrent("a guest's socket for a directory is refused with 1008", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, { "main.typ": "= Hello", "sub/a.typ": "a" });
    const c = connect(projectId, await authCookie(guest), "sub");
    const close = await withTimeout(c.closed, 5000, "close");

    expect(close).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
  }, 20_000);

  it.concurrent("a real user's socket for a new file opens, and its first save creates the file", async () => {
    const user = await createUser();
    const projectId = await createProject(user);
    const c = connect(projectId, await authCookie(user), "new.typ");
    await withTimeout(c.synced, 15000, "sync");

    insert(c, "fresh");
    const deadline = Date.now() + SAVE_WAIT_MS;
    while (readProjectFile(projectId, "new.typ") !== "fresh") {
      if (Date.now() > deadline) throw new Error("timeout: new file was not saved");
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);
});

/** An HTTP request to the running server, as `cookie`'s user. */
function request(path: string, cookie: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The server still answers a fresh HTTP request. */
async function expectServerAnswers(): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
}

// The files on disk are changed under an open document so that its save, or
// the open itself, fails. Neither may throw out of the server.
describe("a save or an open that the disk refuses", () => {
  let error: MockInstance<typeof console.error>;
  beforeAll(() => {
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(() => error.mockRestore());

  /** console.error calls that name `projectId`. */
  function errorsFor(projectId: string): unknown[][] {
    return error.mock.calls.filter((args) => args.some((a) => String(a).includes(projectId)));
  }

  /**
   * Exactly one log line for `projectId`: its path (quoted, so it cannot
   * break the line) and error code, and not the document's `contents`.
   */
  function expectOneLogLine(projectId: string, filePath: string, code: string, contents: string): void {
    const logged = errorsFor(projectId);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toHaveLength(1);
    const line = String(logged[0][0]);
    expect(line).not.toContain("\n");
    expect(line).toContain(JSON.stringify(filePath));
    expect(line).toContain(code);
    expect(line).not.toContain(contents);
  }

  it.concurrent("a guest's file swapped for a folder: the save closes the socket with 1011 and the server stays up", async () => {
    const guest = await createGuest();
    const cookie = await authCookie(guest);
    const projectId = await createProject(guest);
    const c = connect(projectId, cookie);
    await withTimeout(c.synced, 15000, "sync");

    expect((await request(`/api/projects/${projectId}/files/main.typ`, cookie, "DELETE")).status).toBe(200);
    const mkdir = await request(`/api/projects/${projectId}/files`, cookie, "POST", { path: "main.typ", isDirectory: true });
    expect(mkdir.status).toBe(201);

    insert(c, "x");
    const close = await withTimeout(c.closed, SAVE_WAIT_MS, "close");
    expect(close).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
    expectOneLogLine(projectId, "main.typ", "EISDIR", "x= Hello");
    expect(_openDocKeysForTests()).toContain(`${projectId}:main.typ`);
    await expectServerAnswers();
  }, 20_000);

  it.concurrent("a real user's x/y.typ with a file x created: the save closes the socket with 1011 and the server stays up", async () => {
    const user = await createUser();
    const cookie = await authCookie(user);
    const projectId = await createProject(user);
    const c = connect(projectId, cookie, "x/y.typ");
    await withTimeout(c.synced, 15000, "sync");

    const create = await request(`/api/projects/${projectId}/files`, cookie, "POST", { path: "x", content: "" });
    expect(create.status).toBe(201);

    insert(c, "Unsaved draft");
    const close = await withTimeout(c.closed, SAVE_WAIT_MS, "close");
    expect(close).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });
    expectOneLogLine(projectId, "x/y.typ", "EEXIST", "Unsaved draft");
    await expectServerAnswers();
  }, 20_000);

  it.concurrent("a socket on a path through a file is refused with 1008", async () => {
    const user = await createUser();
    const projectId = await createProject(user);
    const c = connect(projectId, await authCookie(user), "main.typ/x");
    const close = await withTimeout(c.closed, 5000, "close");

    expect(close).toEqual({ code: 1008, reason: FILE_UNREADABLE_REASON });
    expectOneLogLine(projectId, "main.typ/x", "ENOTDIR", "Hello");
    expect(_openDocKeysForTests()).not.toContain(`${projectId}:main.typ/x`);
  }, 20_000);

  it.concurrent("a newline in a path cannot forge a second log line", async () => {
    // The route's {.+} pattern does not match a newline (the upgrade gets a
    // 404), so call the handler directly, as the route does once authorized.
    const user = await createUser();
    const projectId = await createProject(user);
    const filePath = "main.typ/x\nYjs: forged line";
    const closes: Array<{ code: number; reason: string }> = [];
    const ws = { close: (code: number, reason: string) => closes.push({ code, reason }) };
    handleYjsConnection(ws as unknown as Parameters<typeof handleYjsConnection>[0], projectId, filePath, "owner", null);

    expect(closes).toEqual([{ code: 1008, reason: FILE_UNREADABLE_REASON }]);
    expectOneLogLine(projectId, filePath, "ENOTDIR", "Hello");
  }, 20_000);

  it.concurrent("a real user's socket on a folder is refused with 1008", async () => {
    const user = await createUser();
    const projectId = await createProject(user, { "main.typ": "= Hello", "sub/a.typ": "a" });
    const c = connect(projectId, await authCookie(user), "sub");
    const close = await withTimeout(c.closed, 5000, "close");

    expect(close).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
    expect(errorsFor(projectId)).toHaveLength(0);
    expect(_openDocKeysForTests()).not.toContain(`${projectId}:sub`);
  }, 20_000);

  it.concurrent("a real user's open file swapped for a folder: after the 1011, a reconnect is refused with 1008", async () => {
    const user = await createUser();
    const cookie = await authCookie(user);
    const projectId = await createProject(user);
    const c = connect(projectId, cookie);
    await withTimeout(c.synced, 15000, "sync");

    expect((await request(`/api/projects/${projectId}/files/main.typ`, cookie, "DELETE")).status).toBe(200);
    const mkdir = await request(`/api/projects/${projectId}/files`, cookie, "POST", { path: "main.typ", isDirectory: true });
    expect(mkdir.status).toBe(201);

    insert(c, "x");
    expect(await withTimeout(c.closed, SAVE_WAIT_MS, "close")).toEqual({ code: 1011, reason: SAVE_FAILED_REASON });

    // The document is still in memory; the reconnect must not be handed it.
    expect(_openDocKeysForTests()).toContain(`${projectId}:main.typ`);
    const again = connect(projectId, cookie);
    expect(await withTimeout(again.closed, 5000, "reconnect close")).toEqual({ code: 1008, reason: NOT_A_FILE_REASON });
    expectOneLogLine(projectId, "main.typ", "EISDIR", "x= Hello");
  }, 20_000);
});

// Sequential, after the concurrent block: each test makes the next owner
// lookup (the only db.select in this path) throw, which must not be taken by
// another test's lookup.
describe("owner lookup failures", () => {
  function failNextOwnerLookup() {
    return vi.spyOn(db, "select").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
  }

  it("a failed lookup at open still syncs the client, and saves go on", async () => {
    const user = await createUser();
    const projectId = await createProject(user, { "main.typ": AT_CAP_MULTIBYTE });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const select = failNextOwnerLookup();
    try {
      const c = connect(projectId, await authCookie(user));
      await withTimeout(c.synced, 15000, "sync");
      expect(c.doc.getText("content").toString()).toBe(AT_CAP_MULTIBYTE);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toContain(projectId);

      // Assumed a guest; the oversized save re-checks and finds a real owner.
      insert(c, "y");
      await waitForFile(projectId, "y" + AT_CAP_MULTIBYTE);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      select.mockRestore();
      error.mockRestore();
    }
  }, 20_000);

  it("a failed lookup at save skips that save without closing, and the next save writes", async () => {
    const guest = await createGuest();
    const user = await createUser();
    const projectId = await createProject(guest, { "main.typ": AT_CAP_MULTIBYTE });
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 15000, "sync");
    // Claimed while open, so the oversized save must re-check the owner.
    await db.update(schema.projects).set({ ownerId: user }).where(eq(schema.projects.id, projectId));

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const select = failNextOwnerLookup();
    try {
      insert(c, "y");
      await waitUntil(() => error.mock.calls.length > 0, "failed save logged");
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toContain(projectId);
      expect(readProjectFile(projectId, "main.typ")).toBe(AT_CAP_MULTIBYTE);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);

      insert(c, "z");
      await waitForFile(projectId, "zy" + AT_CAP_MULTIBYTE);
      expect(c.ws.readyState).toBe(WebSocket.OPEN);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      select.mockRestore();
      error.mockRestore();
    }
  }, 30_000);
});
