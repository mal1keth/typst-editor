import { describe, it, expect, beforeAll, afterAll, vi, type MockInstance } from "vitest";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import WebSocket from "ws";
import * as Y from "yjs";
import { eq } from "drizzle-orm";
import { db, schema } from "../src/db/index.js";
import { GUEST_MAX_FILE_BYTES, GUEST_MAX_PROJECT_BYTES } from "../src/lib/guest.js";
import { readProjectFile } from "../src/lib/storage.js";
import { createYjsWebSocket } from "../src/ws/yjs-route.js";
import { _openDocKeysForTests } from "../src/ws/yjs-server.js";
import { authCookie, createGuest, createProject, createUser } from "./helpers.js";

// Documents are saved 5 s after the last edit (yjs-server.ts scheduleSave).
const SAVE_WAIT_MS = 10_000;
const TOO_LARGE_REASON = "Document too large. Sign in to store larger documents.";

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
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/yjs/${projectId}/${filePath}`, {
    headers: { Cookie: cookie },
  });
  open.push(ws);
  ws.on("error", () => {});
  const doc = new Y.Doc();
  const synced = new Promise<void>((resolve) =>
    ws.once("message", (data) => {
      Y.applyUpdate(doc, new Uint8Array(JSON.parse(String(data)).data));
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
  c.ws.send(JSON.stringify({ type: "update", data: Array.from(update) }));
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

beforeAll(async () => {
  const app = new Hono();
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
    await withTimeout(c.synced, 5000, "sync");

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
    await withTimeout(c.synced, 5000, "sync");

    insert(c, "y");
    await waitForFile(projectId, "y" + AT_CAP_MULTIBYTE);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it.concurrent("a guest project claimed by a real user while open is no longer capped", async () => {
    const guest = await createGuest();
    const user = await createUser();
    const projectId = await createProject(guest, { "main.typ": AT_CAP_MULTIBYTE });
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 5000, "sync");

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
    await withTimeout(c.synced, 5000, "sync");

    insert(c, "y");
    await waitForFile(projectId, "y= Hello");
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it.concurrent("a guest's save that would take the project over the cap is not written and closes with 1009", async () => {
    const guest = await createGuest();
    const projectId = await createProject(guest, projectOfSize(GUEST_MAX_PROJECT_BYTES));
    const c = connect(projectId, await authCookie(guest));
    await withTimeout(c.synced, 5000, "sync");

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
    await withTimeout(c.synced, 5000, "sync");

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

    expect(close).toEqual({ code: 1008, reason: "File not found" });
  }, 20_000);

  it.concurrent("a real user's socket for a new file opens, and its first save creates the file", async () => {
    const user = await createUser();
    const projectId = await createProject(user);
    const c = connect(projectId, await authCookie(user), "new.typ");
    await withTimeout(c.synced, 5000, "sync");

    insert(c, "fresh");
    const deadline = Date.now() + SAVE_WAIT_MS;
    while (readProjectFile(projectId, "new.typ") !== "fresh") {
      if (Date.now() > deadline) throw new Error("timeout: new file was not saved");
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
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
      await withTimeout(c.synced, 5000, "sync");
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
    await withTimeout(c.synced, 5000, "sync");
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
