// textSource and the local-change counting of the web client's yjs-setup.ts (D-003, D-006): what
// the editor binding reads, and that every write into the Y.Text (not only applyLocalChange)
// reaches the server while the server's own updates do not count as this tab's.
// Ports apps/server/test/ws-text-source.test.ts (14 rows, same names and assertions).
// Translation notes:
// - A crash is the server process SIGKILLed (down) and a new one started on the same port and data
//   dir (up); the Node row's timers (_setYjsTimersForTests) are the server's env at start.
// - The malformed sync is made by src/web-client.ts installCorruptingSocket().
// D-213: the web client speaks v3 from Stage C; the frozen Node server speaks only v2, so these rows run against Rust only.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { authCookie } from "../../src/auth.js";
import { createProject, createUser, openDb, projectDir, type Db } from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import {
  full,
  installCorruptingSocket,
  loadWebClient,
  pointWebClientAt,
  shim,
  type ClientCollab,
  type ClientModuleExt,
  type FullCollab,
  type TestSocket,
  withCookie,
} from "../../src/web-client.js";

const FILE = "main.typ";
const INITIAL = "Hello world";
interface Timers {
  saveMs: number;
  gcMs: number;
}
const FAST: Timers = { saveMs: 200, gcMs: 200 };
const SLOW: Timers = { saveMs: 60_000, gcMs: 60_000 };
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

let client: ClientModuleExt;
let corrupt: { arm(): void; disarm(): void };

interface Running {
  server: TestServer;
  db: Db;
  ownerId: string;
  ownerCookie: string;
}
const runs: Running[] = [];
let current: Running;

const timerEnv = (t: Timers): Record<string, string> => ({
  YJS_SAVE_DEBOUNCE_MS: String(t.saveMs),
  YJS_GC_MS: String(t.gcMs),
});

/** Starts a server with these timers, with an owner and a project with these files. */
async function begin(
  timers: Timers,
  files: Record<string, string> = { [FILE]: INITIAL },
): Promise<{ r: Running; projectId: string }> {
  const server = await startServer({ env: timerEnv(timers) });
  const db = openDb(server);
  const ownerId = createUser(db, "Owner");
  const r = { server, db, ownerId, ownerCookie: await authCookie(ownerId) };
  runs.push(r);
  current = r;
  pointWebClientAt(server);
  return { r, projectId: createProject(server, db, ownerId, files) };
}

/** A crash: the server process is killed; the documents in memory go with it. */
async function down(r: Running): Promise<void> {
  await r.server.stop("SIGKILL");
}

/** The server comes back on the same port and data dir, with these timers. */
async function up(r: Running, timers: Timers): Promise<void> {
  r.server = await startServer({
    target: r.server.target,
    dataDir: r.server.dataDir,
    port: r.server.port,
    env: { ...r.server.env, ...timerEnv(timers) },
  });
}

const clients: ClientCollab[] = [];

const openClient = (projectId: string, onRemoteUpdate: (content: string) => void = () => {}) =>
  openRaw(projectId, onRemoteUpdate);

function openRaw(
  projectId: string,
  onRemoteUpdate: (content: string) => void = () => {},
  onRestoredOver?: () => void,
): FullCollab {
  const collab = withCookie(current.ownerCookie, () =>
    client.setupCollaboration(
      projectId,
      FILE,
      "",
      onRemoteUpdate,
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      onRestoredOver,
    ),
  );
  clients.push(collab);
  return full(collab);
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

function disk(projectId: string): string | null {
  try {
    return readFileSync(join(projectDir(current.server, projectId), FILE), "utf8");
  } catch {
    return null;
  }
}

function writeProjectFile(projectId: string, file: string, text: string): void {
  writeFileSync(join(projectDir(current.server, projectId), file), text);
}

const updatesSent = (socket: TestSocket) => socket.sent.filter((m) => m.type === "update");

beforeAll(async () => {
  if (TARGET !== "rust") return;
  client = (await loadWebClient()) as ClientModuleExt;
  corrupt = installCorruptingSocket();
});

afterEach(async () => {
  corrupt?.disarm();
  vi.restoreAllMocks();
  for (const c of clients.splice(0)) c.destroy();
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

// D-213: the web client speaks v3 from Stage C; the frozen Node server speaks only v2, so these rows run against Rust only.
describe.skipIf(TARGET !== "rust")("textSource and local changes counted from the doc", () => {
  it("a. synced() flips at the first sync; the listener runs once, with the final text", async () => {
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { r, projectId } = await begin(SLOW, { [FILE]: INITIAL });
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
    await down(r);
    await up(r, FAST);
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
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
    const a = openClient(projectId);
    await until(() => synced(a), "first sync");
    const origin = { custom: true };
    a.ytext.doc!.transact(() => a.ytext.insert(11, "!"), origin);
    expect(await client.whenSaved(a, 5000)).toBe(true);
    expect(disk(projectId)).toBe("Hello world!");
  });

  it("d. undoing that write also reaches the disk", async () => {
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { r, projectId } = await begin(FAST, { [FILE]: INITIAL });
    const c = openClient(projectId);
    await until(() => synced(c), "first sync");
    const before = c.ws;
    await down(r);
    writeProjectFile(projectId, FILE, "Changed elsewhere");
    await up(r, FAST);
    await until(() => c.ws !== before && synced(c), "resync", RECONNECT_WAIT_MS);
    expect(c.ytext.toString()).toBe("Changed elsewhere");
    await sleep(500);
    expect(client.hasUnsavedChanges(c)).toBe(false);
    expect(client.anyUnsavedChanges()).toBe(false);
    expect(updatesSent(c.ws!)).toEqual([]);
  });

  it("g. the unsubscribe function stops the callbacks", async () => {
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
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
    const { projectId } = await begin(FAST, { [FILE]: "l1\r\nl2\r\n" });
    const a = openClient(projectId);
    await until(() => synced(a), "first sync");
    expect(a.ytext.toString()).toBe("l1\nl2\n");
    type(a, 6, "l3\n");
    expect(await client.whenSaved(a, 5000)).toBe(true);
    // N9 (D-065): Rust-only, a save keeps the CRLF style of the file (Node wrote "\n"); the shared text has no "\r".
    expect(disk(projectId)).toBe("l1\r\nl2\r\nl3\r\n");
  });

  it("m. a CRLF file with an unsaved edit restores without 'replaced' after a crash", async () => {
    const { r, projectId } = await begin(SLOW, { [FILE]: "a\r\nb\r\n" });
    const restoredOver = vi.fn();
    const a = openRaw(projectId, () => {}, restoredOver);
    await until(() => synced(a), "first sync");
    expect(a.ytext.toString()).toBe("a\nb\n");
    type(a, 4, "c");
    await until(() => a.ws!.sent.some((m) => m.type === "update"), "edit sent");
    await sleep(100);

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const before = a.ws;
    await down(r);
    await up(r, FAST);
    await until(() => a.ws !== before && !!a.ws && a.ws.log.includes("handled:restored"), "restored", RECONNECT_WAIT_MS);
    const restored = a.ws!.received.find((m) => m.type === "restored");
    expect(restored?.replaced ?? false).toBe(false);
    expect(restoredOver).not.toHaveBeenCalled();
    expect(await client.whenSaved(a, 5000)).toBe(true);
    // N9 (D-065): the file keeps its CRLF style on save (Node wrote "\n").
    expect(disk(projectId)).toBe("a\r\nb\r\nc");
  });

  it("l. a first sync with malformed data is not handled; the next good sync is", async () => {
    const { projectId } = await begin(FAST, { [FILE]: INITIAL });
    vi.spyOn(console, "error").mockImplementation(() => {});
    corrupt.arm();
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
