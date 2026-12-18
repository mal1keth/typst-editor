// The web-client rows of apps/server/test/ws-reconnect.test.ts that tests/parity/test/ws/reconnect.test.ts
// does not port: "edits survive leaving a file" (5 rows) and "unsaved means the server might not
// have it" (6 rows), same names and assertions. Every other web-client row of the Node file is in
// reconnect.test.ts; its raw-socket "sessions" rows are in sessions.test.ts.
// Translation notes:
// - A crash is the server process SIGKILLed (down) and a new one started on the same port and data
//   dir (up); the Node timers (_setYjsTimersForTests) are the server's env at start.
// - wss.clients.size is the count of the client's sockets that are open; the Node row's
//   _openDocKeysForTests() has no black-box equivalent and is not asserted.
// - Intentional expectations of the Node file stay (D-201/D-203: release keeps draining until
//   saved; clearCollabNotices after each row).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WsWebSocket from "ws";
import { authCookie } from "../../src/auth.js";
import { createProject, createShareLink, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import {
  closeClients,
  fakeWindow,
  full,
  loadWebClient,
  openClient as openWebClient,
  shim,
  type,
  withCookie,
  type Client,
  type ClientCollab,
  type ClientModuleExt,
  type TestSocket,
} from "../../src/web-client.js";

const FILE = "main.typ";
const INITIAL = "Hello world";
interface Timers {
  saveMs: number;
  gcMs: number;
}
const FAST: Timers = { saveMs: 200, gcMs: 200 };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` passes; throws after `ms`. */
async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

let client: ClientModuleExt;

interface Running {
  server: TestServer;
  db: Db;
  ownerId: string;
  ownerCookie: string;
}
const runs: Running[] = [];
const direct: ClientCollab[] = [];

const timerEnv = (t: Timers): Record<string, string> => ({
  YJS_SAVE_DEBOUNCE_MS: String(t.saveMs),
  YJS_GC_MS: String(t.gcMs),
});

/** Starts a server with these timers, with an owner. */
async function startWith(timers: Timers): Promise<Running> {
  const server = await startServer({ env: timerEnv(timers) });
  const db = openDb(server);
  const ownerId = createUser(db, "Owner");
  const r = { server, db, ownerId, ownerCookie: await authCookie(ownerId) };
  runs.push(r);
  return r;
}

/** A crash: the server process is killed; the documents in memory go with it. */
async function down(r: Running): Promise<void> {
  await r.server.stop("SIGKILL");
}

/** The server comes back on the same port and data dir, with these timers. */
async function up(r: Running, timers: Timers): Promise<Running> {
  r.server = await startServer({
    target: r.server.target,
    dataDir: r.server.dataDir,
    port: r.server.port,
    env: { ...r.server.env, ...timerEnv(timers) },
  });
  return r;
}

const project = (r: Running, files: Record<string, string> = { [FILE]: INITIAL }) =>
  createProject(r.server, r.db, r.ownerId, files);

function disk(r: Running, projectId: string): string | null {
  try {
    return readFileSync(join(projectDir(r.server, projectId), FILE), "utf8");
  } catch {
    return null;
  }
}

/** Opens a web client on FILE; with the owner's cookie by default, none with a share link. */
function openClient(r: Running, projectId: string, opts: { shareToken?: string } = {}): Client {
  return openWebClient(r.server, projectId, {
    file: FILE,
    shareToken: opts.shareToken,
    cookie: opts.shareToken === undefined ? r.ownerCookie : undefined,
  });
}

/** A second setupCollaboration on the same file, as the app does when it reopens it. */
function setupAgain(
  r: Running,
  projectId: string,
  callbacks: {
    onRemoteUpdate?: (text: string) => void;
    onConnectionChange?: (connected: boolean) => void;
    onReplaced?: (text: string) => void;
  } = {},
): ClientCollab {
  const collab = withCookie(r.ownerCookie, () =>
    client.setupCollaboration(
      projectId,
      FILE,
      INITIAL,
      callbacks.onRemoteUpdate ?? (() => {}),
      callbacks.onConnectionChange ?? (() => {}),
      undefined,
      undefined,
      undefined,
      callbacks.onReplaced,
    ),
  );
  direct.push(collab);
  return collab;
}

/** The client has handled the sync on its current socket. */
function synced(collab: ClientCollab): boolean {
  return !!collab.ws && collab.ws.log.includes("handled:sync");
}

const updatesSent = (socket: TestSocket) => socket.sent.filter((m) => m.type === "update");
const openSockets = () => shim.sockets.filter((s) => s.readyState === WsWebSocket.OPEN).length;

beforeAll(async () => {
  if (TARGET !== "rust") return;
  client = (await loadWebClient()) as ClientModuleExt;
});

afterEach(async () => {
  closeClients();
  for (const c of direct.splice(0)) c.destroy();
  // D-201: a stopped tab's notice keeps its text (and anyUnsavedChanges) until dismissed; rows must not share them.
  client?.discardCollaborations();
  client?.clearCollabNotices();
  shim.reset();
  for (const r of runs.splice(0)) {
    r.db.close();
    await r.server.stop();
  }
});

afterAll(async () => {
  await stopAll();
});

/** A synced tab, then a server that goes down; " offline" is typed into the tab. */
async function offlineTab(): Promise<{ projectId: string; r: Running; a: ClientCollab }> {
  const r = await startWith(FAST);
  const projectId = project(r);
  const { collab: a } = openClient(r, projectId);
  await until(() => synced(a), "first sync");
  await down(r);
  await until(() => a.ws === null, "disconnected");
  type(a, 11, " offline");
  return { projectId, r, a };
}

// D-213: the web client speaks v3 from Stage C; the frozen Node server speaks only v2, so these rows run against Rust only.
describe.skipIf(TARGET !== "rust")("edits survive leaving a file", () => {
  const EXPECTED = "Hello world offline";

  it("socket down, typed, file left: the edits are saved once the server is back, then the tab closes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { projectId, r, a } = await offlineTab();
      expect(client.hasUnsavedChanges(a)).toBe(true);
      expect(client.anyUnsavedChanges()).toBe(true);
      client.releaseCollaboration(a);
      expect(client.anyUnsavedChanges()).toBe(true); // draining, not destroyed

      await up(r, FAST);
      await until(() => disk(r, projectId) === EXPECTED, "edits on disk", 20_000);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 5000);
      const last = shim.sockets.at(-1)!;
      await until(() => last.readyState === WsWebSocket.CLOSED, "socket closed", 5000);
      const opened = shim.sockets.length;
      await sleep(3000);
      expect(shim.sockets.length).toBe(opened); // no reconnect
      expect(a.ws === null || a.ws.readyState === WsWebSocket.CLOSED).toBe(true);
      expect(disk(r, projectId)).toBe(EXPECTED);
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
      const b = setupAgain(r, projectId, {
        onRemoteUpdate: (text) => remote.push(text),
        onConnectionChange: (connected) => connection.push(connected),
        onReplaced: (text) => replaced.push(text),
      });
      expect(b).toBe(a);
      await sleep(50);
      expect(replaced).toEqual([EXPECTED]);
      expect(remote).toEqual([EXPECTED]);
      // D-201 (rereview-2 Minor 7): the takeover connects at once; with the server down that attempt reports false too.
      expect(connection.length).toBeGreaterThan(0);
      expect(connection).not.toContain(true);

      await up(r, FAST);
      await until(() => disk(r, projectId) === EXPECTED, "edits on disk", 20_000);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 5000);
      expect(openSockets()).toBe(1);
      expect(disk(r, projectId)).toBe(EXPECTED);
      expect(b.ytext.toString()).toBe(EXPECTED);
    } finally {
      warn.mockRestore();
    }
  }, 40_000);

  it("nothing unsaved: the tab is destroyed at once and a later setup makes a new one", async () => {
    const r = await startWith(FAST);
    const projectId = project(r);
    const { collab: a } = openClient(r, projectId);
    await until(() => synced(a), "first sync");
    const socket = a.ws!;
    expect(client.hasUnsavedChanges(a)).toBe(false);

    client.releaseCollaboration(a);
    expect([WsWebSocket.CLOSING, WsWebSocket.CLOSED]).toContain(socket.readyState);
    expect(client.anyUnsavedChanges()).toBe(false);
    await until(() => socket.readyState === WsWebSocket.CLOSED, "socket closed", 1000);

    const b = setupAgain(r, projectId);
    expect(b).not.toBe(a);
  });

  it("never synced: nothing to drain, the tab is destroyed at once and never connects again", async () => {
    const r = await startWith(FAST);
    const projectId = project(r);
    await down(r); // the server is down before the tab opens
    const { collab: a } = openClient(r, projectId);
    type(a, 11, " offline");
    expect(client.hasUnsavedChanges(a)).toBe(false); // the HTTP save covers this
    client.releaseCollaboration(a);
    expect(client.anyUnsavedChanges()).toBe(false);
    const opened = shim.sockets.length;

    await up(r, FAST);
    await sleep(3000);
    expect(shim.sockets.length).toBe(opened);
    expect(openSockets()).toBe(0);
  }, 20_000);

  it("beforeunload: asks to stay while a released tab has unsaved edits, not after they are saved", async () => {
    const listeners: Array<(event: unknown) => void> = [];
    const win = fakeWindow();
    win.addEventListener = (type: string, listener: (event: unknown) => void) => {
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
      // D-201 (rereview-2 Minor 6): browsers that need the legacy form want a non-empty returnValue.
      expect(during.returnValue).toBe("Some edits are not saved yet.");

      await up(r, FAST);
      await until(() => disk(r, projectId) === EXPECTED, "edits on disk", 20_000);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 5000);
      const after = fire();
      expect(after.preventDefault).not.toHaveBeenCalled();
      expect(after.returnValue).toBeUndefined();
    } finally {
      warn.mockRestore();
      delete win.addEventListener;
    }
  }, 40_000);
});

// D-213: the web client speaks v3 from Stage C; the frozen Node server speaks only v2, so these rows run against Rust only.
describe.skipIf(TARGET !== "rust")("unsaved means the server might not have it", () => {
  const warnQuiet = () => vi.spyOn(console, "warn").mockImplementation(() => {});

  it("typing the server already holds is not unsaved; release keeps draining until saved and the server still writes it", async () => {
    const r = await startWith({ saveMs: 60_000, gcMs: 200 });
    const projectId = project(r);
    const { collab: a } = openClient(r, projectId);
    await until(() => synced(a), "first sync");
    const socket = a.ws!;
    type(a, 11, "!");
    await until(() => updatesSent(socket).length > 0, "update sent", 3000);
    await sleep(200);
    expect(socket.readyState).toBe(WsWebSocket.OPEN);
    expect(disk(r, projectId)).toBe(INITIAL); // the server has not saved
    expect(client.hasUnsavedChanges(a)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);

    // D-203: release no longer destroys at once; the tab drains until the
    // server's `saved`, so the socket stays open and the same state is reused.
    client.releaseCollaboration(a);
    expect(socket.readyState).toBe(WsWebSocket.OPEN);
    const b = setupAgain(r, projectId);
    expect(b).toBe(a);
    b.destroy(); // so the server's document has no tab and its GC runs
    await until(() => disk(r, projectId) === "Hello world!", "server wrote the text", 10_000);
  }, 30_000);

  it("a read-only tab with local typing has nothing unsaved", async () => {
    const r = await startWith(FAST);
    const projectId = project(r);
    const readLink = createShareLink(r.db, projectId, r.ownerId, { permission: "read" });
    const v = openClient(r, projectId, { shareToken: readLink });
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
      const b = setupAgain(r, projectId);
      expect(b).toBe(a);
      type(b, 19, " again"); // edit 2
      client.releaseCollaboration(b);
      expect(client.anyUnsavedChanges()).toBe(true);

      const FINAL = "Hello world offline again";
      const before = shim.sockets.length;
      await up(r, FAST);
      const deadline = Date.now() + 20_000;
      while (disk(r, projectId) !== FINAL && Date.now() < deadline) {
        // Until the disk has edit 2, no socket of the collaboration is closed.
        for (const s of shim.sockets.slice(before)) expect(s.readyState).not.toBe(WsWebSocket.CLOSED);
        await sleep(10);
      }
      expect(disk(r, projectId)).toBe(FINAL);
      await until(() => !client.anyUnsavedChanges(), "nothing unsaved", 10_000);
      expect(disk(r, projectId)).toBe(FINAL);
      expect(full(b).ytext.toString()).toBe(FINAL);
      const last = shim.sockets.at(-1)!;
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

      await up(r, FAST);
      await until(() => disk(r, projectId) === "Hello world offline", "edits on disk", 20_000);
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
      const opened = shim.sockets.length;

      await up(r, FAST);
      await sleep(3000);
      expect(shim.sockets.length).toBe(opened);
      expect(openSockets()).toBe(0);
      expect(disk(r, projectId)).toBe(INITIAL);
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  it("discardCollaborations() with no arguments destroys a live attached tab", async () => {
    const r = await startWith(FAST);
    const projectId = project(r);
    const { collab: a } = openClient(r, projectId);
    await until(() => synced(a), "first sync");
    const socket = a.ws!;
    client.discardCollaborations();
    await until(() => socket.readyState === WsWebSocket.CLOSED, "socket closed", 2000);
    expect(client.collaborationSaves(a)).toBe(false);
    const b = setupAgain(r, projectId);
    expect(b).not.toBe(a);
  });
});
