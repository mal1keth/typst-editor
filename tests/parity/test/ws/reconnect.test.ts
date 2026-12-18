// Reconnecting a collaborative editor must never double the document's text (plan §1 K1, end
// to end). The real web client (apps/web/src/lib/collaboration/yjs-setup.ts, through
// src/web-client.ts) runs against the parity server.
// Ports apps/server/test/ws-reconnect.test.ts:460-833 and :998-1813 (same describe/it names), and
// Phase C's five random-typing seeds (perf/phase-c ws-reconnect.test.ts:2422-2573, D-060).
// Translation notes:
// - A crash is web-client.ts's restart(): SIGKILL, then a new server on the same port and data dir.
// - Node changes its timers in-process (_setYjsTimersForTests); here they are env at server start
//   (YJS_SAVE_DEBOUNCE_MS, YJS_GC_MS, YJS_SYNC_BUFFER_BYTES), so each test starts its own server.
//   Where Node changed a timer mid-test, the test says what replaces it.
// - "The server dropped the document" (_openDocKeysForTests) is waited for as the GC delay plus a
//   margin, with no socket open; the next sync's lineage then shows it.
// - The client's console.warn runs in this process, so its assertions are kept as Node has them.
// - D-213: the web client speaks protocol v3 (binary sync, relay and update frames, D-211), so
//   these rows run against Rust only; web-client.ts flattens binary frames into the JSON shapes
//   the rows read. Rows on raw sockets (src/ws.ts) keep protocol v2.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WsWebSocket from "ws";
import { authCookie } from "../../src/auth.js";
import {
  addCollaborator,
  createGuest,
  createProject,
  createShareLink,
  createUser,
  openDb,
  projectDir,
  type Db,
} from "../../src/db.js";
import { startServer, stopAll, type TestServer } from "../../src/server.js";
import { TARGET } from "../../src/target.js";
import {
  buildFrame,
  closeClients,
  edit,
  loadWebClient,
  openClient as openWebClient,
  restart,
  shim,
  type,
  type Client,
  type ClientCollab,
  type ClientModule,
  type TestSocket,
} from "../../src/web-client.js";
import { connect, serverText as rawServerText, settle, until, type WsConn } from "../../src/ws.js";

const FILE = "main.typ";
const INITIAL = "Hello world";
interface Timers {
  saveMs: number;
  gcMs: number;
}
/** Short save and GC delays, so a test need not wait 5 s or 60 s. */
const FAST: Timers = { saveMs: 200, gcMs: 200 };
/** Long enough that nothing is saved or dropped during a test. */
const SLOW: Timers = { saveMs: 60_000, gcMs: 60_000 };
/** The web client reconnects 2 s (± 20 %) after a socket closes; allow for that. */
const RECONNECT_WAIT_MS = 5000;
/**
 * The delay doubles after a close that did not get back to a healthy state (a sync with nothing
 * to restore, or a restore accepted): 4 s (± 20 %) after a close while a restore awaited its answer.
 */
const BACKOFF_RECONNECT_WAIT_MS = 7000;
const OUT_OF_DATE_REASON = "This page is out of date. Reload it to keep editing.";
const MALFORMED_UPDATE_REASON = "Update could not be read";
const GUEST_DOCUMENT_TOO_LARGE = "Document too large. Sign in to store larger documents.";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let client: ClientModule;

// ── The server side ───────────────────────────────────────────────────

interface Running {
  server: TestServer;
  db: Db;
  ownerId: string;
  ownerCookie: string;
  timers: Timers;
}
const running: Running[] = [];
const rawSockets: WsConn[] = [];

function timerEnv(t: Timers, extra: Record<string, string> = {}): Record<string, string> {
  return { YJS_SAVE_DEBOUNCE_MS: String(t.saveMs), YJS_GC_MS: String(t.gcMs), ...extra };
}

/** Starts a server with these timers, with an owner. */
async function startWith(timers: Timers, extra: Record<string, string> = {}): Promise<Running> {
  const server = await startServer({ env: timerEnv(timers, extra) });
  const db = openDb(server);
  const ownerId = createUser(db, "Owner");
  const r = { server, db, ownerId, ownerCookie: await authCookie(ownerId), timers };
  running.push(r);
  return r;
}

/**
 * A crash and restart: every socket drops, and the documents in memory go with the process,
 * unsaved changes included. The new server has `timers`.
 */
async function crash(r: Running, timers: Timers): Promise<Running> {
  r.server = await restart(r.server, timerEnv(timers));
  r.timers = timers;
  return r;
}

/** Waits until the server has dropped a document whose last socket closed (its GC delay, and a margin). */
async function gc(r: Running): Promise<void> {
  await sleep(r.timers.gcMs + 400);
}

beforeAll(async () => {
  client = await loadWebClient();
});

afterEach(async () => {
  closeClients();
  shim.reset();
  heldReset();
  for (const s of rawSockets.splice(0)) s.terminate();
  for (const r of running.splice(0)) {
    r.db.close();
    await r.server.stop();
  }
});

afterAll(async () => {
  await stopAll();
});

const project = (r: Running, files: Record<string, string> = { [FILE]: INITIAL }) =>
  createProject(r.server, r.db, r.ownerId, files);

const filePath = (r: Running, projectId: string) => join(projectDir(r.server, projectId), FILE);

function disk(r: Running, projectId: string): string | null {
  try {
    return readFileSync(filePath(r, projectId), "utf8");
  } catch {
    return null;
  }
}

/** The server's current text, as a new socket's sync shows it. */
const serverText = (r: Running, projectId: string) =>
  rawServerText(r.server, projectId, FILE, { cookie: r.ownerCookie });

/** A bare socket that keeps the document in memory while no tab is connected. */
async function holdDocument(r: Running, projectId: string): Promise<WsConn> {
  const raw = connect(r.server, projectId, FILE, { cookie: r.ownerCookie });
  rawSockets.push(raw);
  await raw.next("sync");
  return raw;
}

// ── The browser side ──────────────────────────────────────────────────

/** Opens a web client on FILE; with the owner's cookie by default, none with a share link. */
function openClient(
  r: Running,
  projectId: string,
  opts: { shareToken?: string; cookie?: string; onOpen?: () => void } = {},
): Client {
  return openWebClient(r.server, projectId, {
    file: FILE,
    ...opts,
    cookie: opts.shareToken === undefined ? (opts.cookie ?? r.ownerCookie) : undefined,
  });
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

const updatesSent = (socket: TestSocket) => socket.sent.filter((m) => m.type === "update");

// Phase C's TestSocket had `restoreHeld`: set when the socket sent a restore while
// holdAfterRestore was on. The parity shim does not record it, so it is derived from each
// socket's log: a socket whose "sent:restore" count grew while the switch was on.
let holdSnapshot: Map<TestSocket, number> | null = null;
const heldSockets = new Set<TestSocket>();
const restoresSent = (s: TestSocket) => s.log.filter((e) => e === "sent:restore").length;
function holdAfterRestoreOn(): void {
  if (holdSnapshot === null) holdSnapshot = new Map(shim.sockets.map((s) => [s, restoresSent(s)]));
  shim.holdAfterRestore = true;
}
function holdAfterRestoreOff(): void {
  if (holdSnapshot !== null) {
    for (const s of shim.sockets) if (restoreHeld(s)) heldSockets.add(s);
    holdSnapshot = null;
  }
  shim.holdAfterRestore = false;
}
function restoreHeld(s: TestSocket | null | undefined): boolean {
  if (!s) return false;
  if (heldSockets.has(s)) return true;
  return holdSnapshot !== null && restoresSent(s) > (holdSnapshot.get(s) ?? 0);
}
function heldReset(): void {
  holdSnapshot = null;
  heldSockets.clear();
}

// ── Tests ─────────────────────────────────────────────────────────────

// D-213: the web client speaks v3; the frozen Node server speaks only v2.
describe.skipIf(TARGET !== "rust")("reconnect (the web client, protocol v3)", () => {

  describe("the server lost its copy of the document while the tab was away", () => {
    it("restart after the tab's edits were saved: no doubling", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const { collab: a, replaced } = openClient(r, projectId);
      await until(() => synced(a), "first sync");
      expect(a.ytext.toString()).toBe(INITIAL);

      type(a, 11, "!");
      await until(() => savedAck(a), "saved");
      expect(disk(r, projectId)).toBe("Hello world!");

      const before = a.ws;
      await crash(r, FAST);
      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);

      type(a, 12, "?");
      await settle(() => disk(r, projectId) === "Hello world!?");
      expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({
        ytext: "Hello world!?",
        disk: "Hello world!?",
      });
      expect(replaced).toEqual([]); // same text: the editor is left alone
    });

    it("the server dropped the document (GC) after the tab's socket closed: no doubling", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const { collab: a, replaced } = openClient(r, projectId);
      await until(() => synced(a), "first sync");

      type(a, 11, "!");
      await until(() => savedAck(a), "saved");
      expect(disk(r, projectId)).toBe("Hello world!");

      const before = a.ws!;
      before.terminate();
      await gc(r);
      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
      expect(lineageOf(a.ws)).not.toBe(lineageOf(before)); // the GC dropped it

      type(a, 12, "?");
      await settle(() => disk(r, projectId) === "Hello world!?");
      expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({
        ytext: "Hello world!?",
        disk: "Hello world!?",
      });
      expect(replaced).toEqual([]); // same text: the editor is left alone
    });

    it("a crash before the server saved the tab's edits: the tab's text is restored, not doubled", async () => {
      const r = await startWith(SLOW);
      const projectId = project(r);
      const { collab: a } = openClient(r, projectId);
      await until(() => synced(a), "first sync");

      type(a, 11, "!");
      await until(() => a.ws!.log.includes("sent:update"), "edit sent");
      await sleep(100); // the server applies it, but does not save it yet
      expect(disk(r, projectId)).toBe(INITIAL);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.ws;
        await crash(r, FAST);
        await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);

        // No keystroke needed: the tab sends its text right after the sync.
        await settle(() => disk(r, projectId) === "Hello world!");
        expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      const r = await startWith(SLOW);
      const projectId = project(r, { [FILE]: "a😀b" });
      const { collab: a } = openClient(r, projectId);
      await until(() => synced(a), "first sync");

      edit(a, 1, 3, "😃");
      await until(() => a.ws!.log.includes("sent:update"), "edit sent");
      await sleep(100);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.ws;
        await crash(r, FAST);
        await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
        await settle(() => disk(r, projectId) === "a😃b");
        expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({ ytext: "a😃b", disk: "a😃b" });
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("edits made while disconnected", () => {
    it("reach the server on reconnect to the same document, with no keystroke after", async () => {
      const r = await startWith({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
      const projectId = project(r);
      const { collab: a, replaced } = openClient(r, projectId);
      await until(() => synced(a), "first sync");

      const before = a.ws!;
      before.terminate();
      await until(() => a.ws === null, "disconnected");
      type(a, 11, "!");

      await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
      expect(lineageOf(a.ws)).toBe(lineageOf(before)); // the server kept its document
      expect(replaced).toEqual([]); // the merge changed nothing the tab did not have
      await settle(() => disk(r, projectId) === "Hello world!");
      expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({
        ytext: "Hello world!",
        disk: "Hello world!",
      });
      expect(await serverText(r, projectId)).toBe("Hello world!");
    });

    it("reach the server on reconnect after a restart, with no keystroke after", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const { collab: a } = openClient(r, projectId);
      await until(() => synced(a), "first sync");
      type(a, 11, "!");
      await until(() => savedAck(a), "saved");
      expect(disk(r, projectId)).toBe("Hello world!");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.ws;
        // Node types while the server is down, then starts it; restart() does both at once, so
        // the test types as soon as the tab sees the drop, before the new server is up.
        const restarted = crash(r, FAST);
        await until(() => a.ws === null, "disconnected");
        type(a, 12, "?");
        await restarted;

        await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
        expect(lineageOf(a.ws)).not.toBe(lineageOf(before));
        await settle(() => disk(r, projectId) === "Hello world!?");
        expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({
          ytext: "Hello world!?",
          disk: "Hello world!?",
        });
        expect(await serverText(r, projectId)).toBe("Hello world!?");
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("the document changed elsewhere while the tab was away", () => {
    it("a tab with nothing unsaved takes the server's text and asks the editor to show it", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "A's first sync");
      type(a.collab, 11, " A");
      await until(() => savedAck(a.collab), "A's edit saved");
      expect(disk(r, projectId)).toBe("Hello world A");

      // A goes away; the server forgets the document; B edits it.
      const before = a.collab.ws!;
      before.terminate();
      await gc(r);
      const b = openClient(r, projectId);
      await until(() => synced(b.collab), "B's sync");
      expect(lineageOf(b.collab.ws)).not.toBe(lineageOf(before)); // the GC dropped it
      type(b.collab, 0, "B ");
      await until(() => savedAck(b.collab), "B's edit saved");
      expect(disk(r, projectId)).toBe("B Hello world A");
      expect(a.collab.connected).toBe(false); // still away: the test is about a new document

      await until(() => resynced(a.collab, before), "A reconnects", RECONNECT_WAIT_MS);
      expect(a.collab.ytext.toString()).toBe("B Hello world A");
      expect(a.replaced).toEqual(["B Hello world A"]);
      expect(a.collab.ws!.sent.filter((m) => m.type === "update")).toHaveLength(0);

      await sleep(FAST.saveMs * 3);
      expect(disk(r, projectId)).toBe("B Hello world A");
      expect(b.collab.ytext.toString()).toBe("B Hello world A");
      expect(b.replaced).toEqual([]);
    });

    it("a read-only share-link viewer takes the server's text after a restart and sends nothing", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const readLink = createShareLink(r.db, projectId, r.ownerId, { permission: "read" });
      const v = openClient(r, projectId, { shareToken: readLink });
      await until(() => synced(v.collab), "first sync");
      expect(v.collab.ytext.toString()).toBe(INITIAL);

      const before = v.collab.ws!;
      // Changed on disk while the server was down: restart() starts the new server at once, so
      // the file is written just before (the old server saves nothing: no one edited).
      writeFileSync(filePath(r, projectId), "Hello there");
      await crash(r, FAST);
      await until(() => resynced(v.collab, before), "reconnect", RECONNECT_WAIT_MS);

      expect(v.collab.ytext.toString()).toBe("Hello there");
      expect(v.replaced).toEqual(["Hello there"]);
      for (const socket of [before, v.collab.ws!]) {
        expect(socket.sent.filter((m) => m.type === "update")).toHaveLength(0);
      }
      expect(await serverText(r, projectId)).toBe("Hello there");
      expect(disk(r, projectId)).toBe("Hello there");
    });
  });

  describe("the server saved the tab's edits, but the acknowledgement was lost", () => {
    /**
     * Types " A" and drops the socket once the server has the edit but before
     * it saves it, so the save's acknowledgement has no socket to go to.
     */
    async function editThenDropBeforeSave(r: Running, projectId: string, a: ClientCollab): Promise<TestSocket> {
      type(a, 11, " A");
      await until(() => a.ws!.log.includes("sent:update"), "edit sent");
      await sleep(50); // the server applies it
      const socket = a.ws!;
      expect(savedAck(a)).toBe(false);
      expect(disk(r, projectId)).toBe(INITIAL);
      socket.terminate();
      return socket;
    }

    /**
     * The server forgets the document, the file changes on disk, and the tab comes back. Node
     * lowers the GC delay to 100 ms here; these tests start with a 100 ms GC delay and keep the
     * document in memory with a bare socket (`holder`) until this point.
     */
    async function changedElsewhereWhileAway(
      r: Running,
      projectId: string,
      a: Client,
      holder: WsConn | null,
    ): Promise<void> {
      const before = a.collab.ws!;
      before.terminate();
      holder?.terminate();
      await gc(r);
      writeFileSync(filePath(r, projectId), "Changed elsewhere");
      await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
      expect(lineageOf(a.collab.ws)).not.toBe(lineageOf(before)); // the GC dropped it
    }

    it("the GC's final save wrote them, then the file changed elsewhere: the tab takes the server's text", async () => {
      // The document is dropped 100 ms after the socket closes, before its save timer: the GC's
      // final save writes the edit, with no socket open. Node's timer is 1 s, then FAST for B;
      // here it is 400 ms throughout, so B's save lands before A's reconnect (1.6 s at the earliest).
      const r = await startWith({ saveMs: 400, gcMs: 100 });
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "A's first sync");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = await editThenDropBeforeSave(r, projectId, a.collab);
        await gc(r);
        expect(disk(r, projectId)).toBe("Hello world A");

        const b = openClient(r, projectId);
        await until(() => synced(b.collab), "B's sync");
        type(b.collab, 0, "B ");
        await until(() => savedAck(b.collab), "B's edit saved");
        expect(disk(r, projectId)).toBe("B Hello world A");
        expect(a.collab.connected).toBe(false); // still away

        await until(() => resynced(a.collab, before), "A reconnects", RECONNECT_WAIT_MS);
        await sleep(FAST.saveMs * 3);
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      const r = await startWith({ saveMs: 300, gcMs: 100 });
      const projectId = project(r);
      const holder = await holdDocument(r, projectId);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const first = await editThenDropBeforeSave(r, projectId, a.collab);
        await until(() => disk(r, projectId) === "Hello world A", "saved while away");
        await until(() => resynced(a.collab, first), "A reconnects", RECONNECT_WAIT_MS);
        expect(lineageOf(a.collab.ws)).toBe(lineageOf(first)); // the server kept its document
        const back = a.collab.ws!;

        await changedElsewhereWhileAway(r, projectId, a, holder);
        await sleep(FAST.saveMs * 3);
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      // Saved 4 s after the edit: after the client's reconnect (2 s ± 20 %).
      const r = await startWith({ saveMs: 4000, gcMs: 100 });
      const projectId = project(r);
      const holder = await holdDocument(r, projectId);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const first = await editThenDropBeforeSave(r, projectId, a.collab);
        await until(() => resynced(a.collab, first), "A reconnects", RECONNECT_WAIT_MS);
        expect(disk(r, projectId)).toBe(INITIAL); // not saved yet
        await until(() => savedAck(a.collab), "saved");
        expect(disk(r, projectId)).toBe("Hello world A");

        await changedElsewhereWhileAway(r, projectId, a, holder);
        await sleep(FAST.saveMs * 3);
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        type(a.collab, 11, " A");
        await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");
        await sleep(50);
        // The owner's HTTP save writes the editor's text; the Yjs save never runs.
        writeFileSync(filePath(r, projectId), "Hello world A");
        const before = a.collab.ws;
        // Node restarts with { saveMs: FAST, gcMs: SLOW }, then lowers the GC delay to 100 ms.
        await crash(r, { saveMs: FAST.saveMs, gcMs: 100 });
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const back = a.collab.ws!;
        await settle(() => back.received.some((m) => m.type === "saved"), 1000);

        await changedElsewhereWhileAway(r, projectId, a, null);
        await sleep(FAST.saveMs * 3);
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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

  describe("two tabs with unsaved edits at a restart", () => {
    // A types at the start and B at the end; each sees the other's edit, and
    // the server restarts before saving either. Both reconnect, and both syncs
    // (built from the same new document) arrive before either is handled.
    // `first` then handles its sync, and restores its text, before the other.
    for (const latency of [0, 20]) {
      for (const first of ["A", "B"] as const) {
        it(`one copy of the text when ${first} restores first (latency ${latency} ms)`, async () => {
          const r = await startWith(SLOW);
          const projectId = project(r);
          const a = openClient(r, projectId);
          const b = openClient(r, projectId);
          await until(() => synced(a.collab) && synced(b.collab), "both synced");
          type(a.collab, 0, "A");
          await until(() => b.collab.ytext.toString() === "AHello world", "B sees A's edit");
          type(b.collab, 12, "B");
          await until(() => a.collab.ytext.toString() === "AHello worldB", "A sees B's edit");
          await sleep(100);
          expect(disk(r, projectId)).toBe(INITIAL);

          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          try {
            const beforeA = a.collab.ws;
            const beforeB = b.collab.ws;
            shim.messageDelayMs = latency;
            shim.holdNewSockets = true;
            await crash(r, FAST);
            await until(
              () => syncArrived(a.collab, beforeA) && syncArrived(b.collab, beforeB),
              "both syncs arrive",
              RECONNECT_WAIT_MS,
            );
            shim.holdNewSockets = false;
            const [one, other] = first === "A" ? [a, b] : [b, a];
            one.collab.ws!.release();
            await settle(() => one.collab.ws!.log.includes("handled:restored"), 1000);
            other.collab.ws!.release();
            await settle(() => other.collab.ws!.log.includes("handled:restored"), 1000);

            await settle(() => disk(r, projectId) === "AHello worldB");
            expect({
              a: a.collab.ytext.toString(),
              b: b.collab.ytext.toString(),
              server: await serverText(r, projectId),
              disk: disk(r, projectId),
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
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        shim.holdNewSockets = true;
        await crash(r, FAST);
        await until(() => syncArrived(a.collab, before), "A's sync arrives", RECONNECT_WAIT_MS);
        shim.holdNewSockets = false;

        // C opens the rebuilt document and types before A handles its sync.
        const c = openClient(r, projectId);
        await until(() => synced(c.collab), "C's sync");
        type(c.collab, 0, "X");
        await until(() => c.collab.ws!.log.includes("sent:update"), "C's edit sent");
        await sleep(50);
        a.collab.ws!.release();

        await settle(() => a.collab.ws!.log.includes("handled:restored"));
        await settle(() => disk(r, projectId) === "Hello world!");
        expect({
          a: a.collab.ytext.toString(),
          c: c.collab.ytext.toString(),
          server: await serverText(r, projectId),
          disk: disk(r, projectId),
        }).toEqual({ a: "Hello world!", c: "Hello world!", server: "Hello world!", disk: "Hello world!" });
        expect(a.collab.ws!.log.filter((e) => e === "handled:sync")).toHaveLength(2);
      } finally {
        warn.mockRestore();
      }
    });

    it("a deletion made elsewhere between the sync and the restore is kept on both sides", async () => {
      // Deleting adds nothing to a state vector, so the restore is still
      // applied; the tab must then apply the deletion it held back.
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        shim.holdNewSockets = true;
        await crash(r, FAST);
        await until(() => syncArrived(a.collab, before), "A's sync arrives", RECONNECT_WAIT_MS);
        shim.holdNewSockets = false;

        const c = openClient(r, projectId);
        await until(() => synced(c.collab), "C's sync");
        edit(c.collab, 0, 1, ""); // deletes the "H"
        await until(() => c.collab.ws!.log.includes("sent:update"), "C's edit sent");
        await sleep(50);
        a.collab.ws!.release();

        await settle(() => a.collab.ws!.log.includes("handled:restored"));
        await settle(() => disk(r, projectId) === "ello world!");
        expect({
          a: a.collab.ytext.toString(),
          c: c.collab.ytext.toString(),
          server: await serverText(r, projectId),
          disk: disk(r, projectId),
        }).toEqual({ a: "ello world!", c: "ello world!", server: "ello world!", disk: "ello world!" });
        expect(a.collab.ws!.log.filter((e) => e === "handled:sync")).toHaveLength(1); // not refused
      } finally {
        warn.mockRestore();
      }
    });

    it("edits typed while a restore awaits its answer are sent after it", async () => {
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        shim.holdAfterRestore = true;
        await crash(r, FAST);
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const socket = a.collab.ws!;
        await until(() => socket.log.includes("sent:restore"), "restore sent");
        shim.holdAfterRestore = false;

        type(a.collab, 12, "?");
        await sleep(200); // well past the send debounce
        expect(updatesSent(socket)).toHaveLength(1); // the restore only
        socket.release();

        await settle(() => disk(r, projectId) === "Hello world!?");
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
        const r = await startWith(SLOW);
        const projectId = project(r);
        const a = openClient(r, projectId);
        await until(() => synced(a.collab), "first sync");
        type(a.collab, 11, "!");
        await until(() => a.collab.ws!.log.includes("sent:update"), "edit sent");

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const before = a.collab.ws;
          if (applied) shim.holdAfterRestore = true;
          else shim.loseRestores = true;
          await crash(r, FAST);
          await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
          const pending = a.collab.ws!;
          await until(() => pending.log.includes("sent:restore"), "restore sent");
          shim.holdAfterRestore = false;
          shim.loseRestores = false;
          if (applied) await until(() => disk(r, projectId) === "Hello world!", "restore applied and saved");
          else expect(await serverText(r, projectId)).toBe(INITIAL);
          expect(pending.log).not.toContain("handled:restored");

          pending.terminate();
          await until(() => resynced(a.collab, pending), "reconnect again", BACKOFF_RECONNECT_WAIT_MS);
          await settle(() => a.collab.ws!.log.includes("handled:restored"));
          await settle(() => disk(r, projectId) === "Hello world!");
          expect({
            a: a.collab.ytext.toString(),
            server: await serverText(r, projectId),
            disk: disk(r, projectId),
          }).toEqual({ a: "Hello world!", server: "Hello world!", disk: "Hello world!" });
        } finally {
          warn.mockRestore();
        }
      });
    }
  });

  describe("the file is gone from disk when the tab comes back", () => {
    it("a tab with nothing unsaved keeps its text, and the file comes back", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => savedAck(a.collab), "saved");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        // Deleted while the server was down (just before restart(), which starts it at once;
        // the saved document has nothing left to write).
        rmSync(filePath(r, projectId));
        await crash(r, FAST);
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        await settle(() => disk(r, projectId) === "Hello world!");
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      const r = await startWith(FAST);
      const projectId = project(r);
      const readLink = createShareLink(r.db, projectId, r.ownerId, { permission: "read" });
      const v = openClient(r, projectId, { shareToken: readLink });
      await until(() => synced(v.collab), "first sync");

      const before = v.collab.ws!;
      rmSync(filePath(r, projectId));
      await crash(r, FAST);
      await until(() => resynced(v.collab, before), "reconnect", RECONNECT_WAIT_MS);
      await sleep(FAST.saveMs * 2);
      expect(v.collab.ytext.toString()).toBe("");
      expect(v.replaced).toEqual([""]);
      expect(updatesSent(v.collab.ws!)).toHaveLength(0);
      expect(disk(r, projectId)).toBeNull();
    });
  });

  describe("the same document changed while the tab was away", () => {
    it("the merged text is handed to the editor", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const a = openClient(r, projectId);
      const b = openClient(r, projectId);
      await until(() => synced(a.collab) && synced(b.collab), "both synced");

      // B stays connected, so the server keeps the document while A is away.
      const before = a.collab.ws!;
      before.terminate();
      await until(() => a.collab.ws === null, "A disconnected");
      type(b.collab, 0, "B ");
      await until(() => savedAck(b.collab), "B's edit saved");

      await until(() => resynced(a.collab, before), "A reconnects", RECONNECT_WAIT_MS);
      // (Node also checks _openDocKeysForTests; the same lineage shows the same document.)
      expect(lineageOf(a.collab.ws)).toBe(lineageOf(before));
      expect(a.collab.ytext.toString()).toBe("B Hello world");
      expect(a.replaced).toEqual(["B Hello world"]);
      expect(b.replaced).toEqual([]); // a first sync never asks for a remount
    });
  });

  describe("the socket's sync arrives late", () => {
    it("an edit made after the socket opens but before its sync is not sent into the new document", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      let typeOnOpen = false;
      const { collab: a } = openClient(r, projectId, {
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
        // The sync lands well after the client's 50 ms send debounce.
        shim.messageDelayMs = 300;
        typeOnOpen = true;
        await crash(r, FAST);
        await until(() => resynced(a, before), "reconnect", RECONNECT_WAIT_MS);
        shim.messageDelayMs = 0;
        expect(typeOnOpen).toBe(false); // typed between open and sync

        await settle(() => disk(r, projectId) === "Hello world!?");
        expect({ ytext: a.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
    ])("a socket with %s is closed with 1008 before anything is sent", async (_label, query) => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const ws = new WsWebSocket(`${r.server.wsBase}/ws/yjs/${projectId}/${FILE}${query}`, {
        headers: { Cookie: r.ownerCookie },
      });
      const messages: unknown[] = [];
      ws.on("message", (data) => messages.push(String(data)));
      const close = await new Promise<{ code: number; reason: string }>((resolve) =>
        ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
      );

      expect(close).toEqual({ code: 1008, reason: OUT_OF_DATE_REASON });
      expect(messages).toHaveLength(0);
      // (Node also checks that no document was opened: _openDocKeysForTests, not observable here.)
    });

    it("the web client's socket is accepted", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const { collab: a } = openClient(r, projectId);
      await until(() => synced(a), "sync");
      expect(a.ytext.toString()).toBe(INITIAL);
      expect(typeof lineageOf(a.ws)).toBe("string");
    });
  });

  // ── Review fixes ──────────────────────────────────────────────────────

  /** How many of the typist's "x"s (see below) are in `text`. */
  const xCount = (text: string) => (text.match(/x/g) ?? []).length;

  describe("one writer while collaborating: the HTTP autosave defers to the Yjs save", () => {
    /**
     * The HTTP autosave of a tab, as EditorLayout runs it when its timer fires:
     * the editor's text (which lacks other writers' edits: the editor is not
     * bound to the Y.Text) written over HTTP, unless the collaboration saves the
     * file. Returns whether it wrote.
     */
    function httpAutosave(r: Running, projectId: string, c: ClientCollab, editorText: string): boolean {
      if (client.collaborationSaves(c)) return false;
      writeFileSync(filePath(r, projectId), editorText);
      return true;
    }

    for (const rebuild of ["restart", "GC"] as const) {
      it(`two writers both type, then a ${rebuild}: neither writer's edits are lost`, async () => {
        const r = await startWith(rebuild === "GC" ? FAST : { saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
        const projectId = project(r);
        const writer = createUser(r.db, "Writer");
        addCollaborator(r.db, projectId, writer, "write");
        const writerCookie = await authCookie(writer);
        const a = openClient(r, projectId);
        const b = openClient(r, projectId, { cookie: writerCookie });
        await until(() => synced(a.collab) && synced(b.collab), "both synced");

        type(a.collab, 0, "A ");
        await until(() => b.collab.ytext.toString() === "A Hello world", "B has A's edit");
        type(b.collab, 13, " B");
        // B's editor shows only B's own edit.
        const bEditor = "Hello world B";
        expect(await client.whenSaved(a.collab, 3000)).toBe(true);
        expect(await client.whenSaved(b.collab, 3000)).toBe(true);
        expect(disk(r, projectId)).toBe("A Hello world B");

        expect(httpAutosave(r, projectId, b.collab, bEditor)).toBe(false);
        expect(disk(r, projectId)).toBe("A Hello world B");

        const beforeA = a.collab.ws!;
        const beforeB = b.collab.ws!;
        if (rebuild === "restart") {
          await crash(r, FAST);
        } else {
          beforeA.terminate();
          beforeB.terminate();
          await gc(r);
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
          server: await serverText(r, projectId),
          disk: disk(r, projectId),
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
      // Node's closeFromServer(1013) closes the socket in-process. Here the server closes it with
      // 1013 by its own rule (plan §1 S2, C9): the tab's socket stops reading, and awareness frames
      // from another socket fill the 64 KiB send allowance (YJS_SYNC_BUFFER_BYTES).
      // The 120 awareness frames are charged their measured time (about 10 ms each in a debug build under heavy
      // machine load, 1 ms otherwise), which can exhaust the sender's 2 s session bucket; this row pins no
      // budget behaviour, so the buckets are made too large for measured time to empty.
      const r = await startWith(SLOW, {
        YJS_SYNC_BUFFER_BYTES: String(64 * 1024),
        YJS_TEST_LIMITS: "session_capacity_ms=600000,session_refill_ms=60000,identity_capacity_ms=600000,identity_refill_ms=60000",
      });
      const projectId = project(r);
      expect(client.collaborationSaves(null)).toBe(false);

      shim.holdNewSockets = true;
      const a = openClient(r, projectId);
      await until(() => syncArrived(a.collab, null), "sync arrives");
      expect(client.collaborationSaves(a.collab)).toBe(false); // arrived, not handled
      shim.holdNewSockets = false;
      a.collab.ws!.release();
      await until(() => synced(a.collab), "sync handled");
      expect(client.collaborationSaves(a.collab)).toBe(true);

      // A drop, and a 1013 ("try again later"): both reconnect, and the
      // collaboration keeps writing throughout.
      for (const drop of ["terminate", "1013"] as const) {
        const before = a.collab.ws!;
        if (drop === "terminate") before.terminate();
        else {
          const sender = await holdDocument(r, projectId);
          before.pause();
          // Each frame stays under 64 KiB (about 41 KB of JSON): Rust drops larger awareness
          // frames, an intentional difference that is not pinned (plan §1 C9, §4; D-056).
          const big = Array.from({ length: 20 * 1024 }, () => 7);
          for (let i = 0; i < 120; i++) sender.send({ type: "awareness", data: big });
          // The tab reads again only once the server has handled every frame (they are handled
          // in order, and an empty update is acknowledged at once): the kernels hold the first few
          // MB on Linux, which a server slower than Node (a debug build) has not filled by a timer.
          sender.send({ type: "update", data: [0, 0], seq: 1 });
          expect((await sender.next("saved", { ms: 20_000 })).seq).toBe(1);
          before.resume();
        }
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
      [1008, MALFORMED_UPDATE_REASON],
      [1009, GUEST_DOCUMENT_TOO_LARGE],
    ])("collaborationSaves is false after a %i close, and a whenSaved waiting is told false", async (code, reason) => {
      // Node's closeFromServer(code) closes the socket in-process. Here the server closes it by
      // its own rules: 1008 for an update it cannot read, put on the tab's socket by the test
      // (plan §1 C5); 1009 for a guest project over its 20 MiB cap at the save (plan §1 L3).
      const r = await startWith(code === 1009 ? { saveMs: FAST.saveMs, gcMs: SLOW.gcMs } : SLOW);
      let projectId: string;
      let cookie: string | undefined;
      if (code === 1009) {
        const guest = createGuest(r.db);
        projectId = createProject(r.server, r.db, guest, { [FILE]: INITIAL });
        writeFileSync(join(projectDir(r.server, projectId), "pad.bin"), Buffer.alloc(20 * 1024 * 1024));
        cookie = await authCookie(guest);
      } else {
        projectId = project(r);
      }
      const a = openClient(r, projectId, { cookie });
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      const saved = client.whenSaved(a.collab, 10_000); // for 1008, the save is a minute away

      if (code === 1008) {
        // A v3 update frame (D-211) whose update cannot be read.
        const garbage = buildFrame(2, [Buffer.from(JSON.stringify({ seq: 1 })), Uint8Array.from([255, 255, 255, 255])]);
        // Past the shim's send (which records what the client sent): straight onto the socket.
        const rawSend = WsWebSocket.prototype.send as (this: WsWebSocket, data: Buffer) => void;
        rawSend.call(a.collab.ws!, garbage);
      }
      expect(await saved).toBe(false);
      expect(a.collab.ws).toBeNull();
      expect(client.collaborationSaves(a.collab)).toBe(false);
      expect(a.tooLarge).toEqual(code === 1009 ? [reason] : []);
      expect(shim.sockets[0].closeCode).toBe(code);
    });

    it("whenSaved sends the pending change, resolves true once it is on disk, at once if nothing is unsaved, false on timeout", async () => {
      const r = await startWith({ saveMs: 1000, gcMs: SLOW.gcMs });
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      expect(await client.whenSaved(a.collab, 50)).toBe(true); // nothing unsaved

      type(a.collab, 11, "!");
      const early = client.whenSaved(a.collab, 300);
      expect(updatesSent(a.collab.ws!)).toHaveLength(1); // sent at once, not after the debounce
      expect(await early).toBe(false); // the save is 1 s away

      expect(await client.whenSaved(a.collab, 5000)).toBe(true);
      expect(disk(r, projectId)).toBe("Hello world!");
    });

    it("flushCollaboration sends a change still in the send debounce, and destroy does too", async () => {
      const r = await startWith(FAST);
      const projectId = project(r);
      const a = openClient(r, projectId);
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
      await until(() => disk(r, projectId) === "Hello world!?", "saved after destroy");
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
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      expect(typeof a.collab.ws!.received[0].diskHash).toBe("string");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = await unsavedEdit(a);
        // Changed while the server was down (written just before restart(), which starts it at
        // once; the old server's save timer is a minute away).
        writeFileSync(filePath(r, projectId), "Changed elsewhere");
        await crash(r, FAST);
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const socket = a.collab.ws!;
        await until(() => socket.log.includes("handled:restored"), "restored");
        await settle(() => disk(r, projectId) === "Hello world!");

        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = await unsavedEdit(a);
        await crash(r, FAST);
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const socket = a.collab.ws!;
        await until(() => socket.log.includes("handled:restored"), "restored");
        await settle(() => disk(r, projectId) === "Hello world!");

        expect(disk(r, projectId)).toBe("Hello world!");
        expect(socket.received.find((m) => m.type === "restored")?.replaced).toBe(false);
        expect(a.restoredOver).toBe(0);
      } finally {
        warn.mockRestore();
      }
    });

    it("the same after an earlier save: the restore is judged against the text that save wrote", async () => {
      // Node saves after 200 ms, then sets the save delay to a minute so the next edit is not
      // saved. Here the delay is 1.5 s throughout: the first save is awaited, and the crash comes
      // about 150 ms after the next edit, well before its save.
      const r = await startWith({ saveMs: 1500, gcMs: SLOW.gcMs });
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "?");
      await until(() => savedAck(a.collab), "saved");
      expect(disk(r, projectId)).toBe("Hello world?");

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = await unsavedEdit(a);
        await crash(r, FAST);
        expect(disk(r, projectId)).toBe("Hello world?"); // the edit was not saved
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const socket = a.collab.ws!;
        await until(() => socket.log.includes("handled:restored"), "restored");
        await settle(() => disk(r, projectId) === "Hello world?!");

        expect(disk(r, projectId)).toBe("Hello world?!");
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
        const r = await startWith(SLOW);
        const projectId = project(r);
        const a = openClient(r, projectId);
        await until(() => synced(a.collab), "first sync");
        type(a.collab, 11, "!");
        await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
        await sleep(100);

        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const before = a.collab.ws;
          shim.holdNewSockets = true;
          await crash(r, FAST);
          await until(() => syncArrived(a.collab, before), "A's sync arrives", RECONNECT_WAIT_MS);
          shim.holdNewSockets = false;
          const firstSocket = a.collab.ws!;

          // The typist: an "x" at the start every 20 ms, sent at once.
          const t = openClient(r, projectId);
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
            return a.collab.ytext.toString() === text && disk(r, projectId) === text;
          });
          const text = t.collab.ytext.toString();
          expect(text).toMatch(/^x*Hello world!x*$/); // one copy of the tab's text
          expect(xCount(text)).toBeGreaterThanOrEqual(typedAfterRestore);
          expect({
            a: a.collab.ytext.toString(),
            server: await serverText(r, projectId),
            disk: disk(r, projectId),
          }).toEqual({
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
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
      await sleep(100);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        shim.spoilRestores = true;
        // Held, so the refusals (milliseconds apart) start once the test has the socket.
        shim.holdNewSockets = true;
        await crash(r, FAST);
        await until(() => syncArrived(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        shim.holdNewSockets = false;
        const refused = a.collab.ws!;
        refused.release();
        await until(() => refused.closeCode !== null, "closed by the tab");
        shim.spoilRestores = false;
        expect(refused.closeCode).toBe(4001);
        expect(refused.sent.filter((m) => m.base !== undefined)).toHaveLength(3);
        expect(refused.log.filter((e) => e === "handled:sync")).toHaveLength(4);

        await until(() => resynced(a.collab, refused), "reconnect again", BACKOFF_RECONNECT_WAIT_MS);
        await until(() => a.collab.ws!.log.includes("handled:restored"), "restored");
        await settle(() => disk(r, projectId) === "Hello world!");
        expect({
          a: a.collab.ytext.toString(),
          server: await serverText(r, projectId),
          disk: disk(r, projectId),
        }).toEqual({ a: "Hello world!", server: "Hello world!", disk: "Hello world!" });
      } finally {
        warn.mockRestore();
      }
    }, 30_000);

    it("a restore that gets no answer is given up after 5 s (4000): the tab reconnects and restores again", async () => {
      const r = await startWith(SLOW);
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => updatesSent(a.collab.ws!).length > 0, "edit sent");
      await sleep(100);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = a.collab.ws;
        shim.loseRestores = true;
        await crash(r, FAST);
        await until(() => resynced(a.collab, before), "reconnect", RECONNECT_WAIT_MS);
        const unanswered = a.collab.ws!;
        await until(() => unanswered.log.includes("sent:restore"), "restore sent");
        shim.loseRestores = false;
        const sentAt = Date.now();

        await until(() => unanswered.closeCode !== null, "given up", 8000);
        expect(Date.now() - sentAt).toBeGreaterThanOrEqual(4500);
        expect(unanswered.closeCode).toBe(4000);
        expect(await serverText(r, projectId)).toBe(INITIAL); // the restore never arrived

        await until(() => resynced(a.collab, unanswered), "reconnect again", BACKOFF_RECONNECT_WAIT_MS);
        await until(() => a.collab.ws!.log.includes("handled:restored"), "restored");
        await settle(() => disk(r, projectId) === "Hello world!");
        expect({ ytext: a.collab.ytext.toString(), disk: disk(r, projectId) }).toEqual({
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
      shim.stripLineage = true;
      const r = await startWith({ saveMs: FAST.saveMs, gcMs: SLOW.gcMs });
      const projectId = project(r);
      const a = openClient(r, projectId);
      await until(() => synced(a.collab), "first sync");
      type(a.collab, 11, "!");
      await until(() => savedAck(a.collab), "saved"); // seen by the test; the tab cannot match it
      expect(disk(r, projectId)).toBe("Hello world!");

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
        await crash(r, FAST);
        await until(() => resynced(a.collab, second), "reconnect after a restart", RECONNECT_WAIT_MS);
        await settle(() => a.collab.ws!.log.includes("handled:restored"), 1000);
        type(a.collab, 12, "?");
        await settle(() => disk(r, projectId) === "Hello world!?");
        expect({
          ytext: a.collab.ytext.toString(),
          server: await serverText(r, projectId),
          disk: disk(r, projectId),
        }).toEqual({ ytext: "Hello world!?", server: "Hello world!?", disk: "Hello world!?" });
        expect(warn).not.toHaveBeenCalled(); // the texts always matched
      } finally {
        warn.mockRestore();
      }
    });
  });

  // ── Phase C: random typing (perf/phase-c ws-reconnect.test.ts:2422-2573, D-060) ──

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
        const firstSocket = shim.sockets.length;
        const sockets = () => shim.sockets.slice(firstSocket);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const r = await startWith(FAST);
          const projectId = project(r);
          const count = 2 + Math.floor(random() * 2);
          const tabs: Client[] = [];
          for (let i = 0; i < count; i++) {
            const c = openClient(r, projectId);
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
          const restartSeed = seed % 2 === 1;
          // The server loses its documents at a step fixed by the seed (steps 10 to 22).
          const lossStep = 10 + ((seed * 3) % 13);
          for (let step = 0; step < 40; step++) {
            if (step === lossStep) {
              // Every tab holds an edit the server has not saved; one tab's socket drops.
              for (const t of tabs) typeToken(t, true);
              const dropped = tabs[seed % tabs.length]!;
              stepLog.push(`${step}: drop socket of tab ${seed % tabs.length}`);
              dropped.collab.ws?.terminate();
              if (restartSeed) {
                stepLog.push(`${step}: restart server (restores held)`);
                holdAfterRestoreOn();
                await crash(r, FAST);
                // A tab types while its restore awaits the answer.
                await until(() => sockets().some((s) => restoreHeld(s)), "a restore held", RECONNECT_WAIT_MS + 2000);
                const holder = tabs.find((t) => restoreHeld(t.collab.ws)) ?? tabs[0]!;
                stepLog.push(`${step}: typing while the restore of a tab awaits`);
                typeToken(holder, false);
              } else {
                stepLog.push(`${step}: GC drop (every socket closed)`);
                for (const t of tabs) t.collab.ws?.terminate();
                await gc(r);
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
              holdAfterRestoreOff();
              for (const s of sockets()) s.release();
            }
            await sleep(5 + Math.floor(random() * 60));
          }
          holdAfterRestoreOff();
          for (const s of sockets()) s.release();

          const allIn = async () => {
            const texts = tabs.map((t) => t.collab.ytext.toString());
            const server = await serverText(r, projectId);
            return texts.every((t) => t === server);
          };
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            for (const s of sockets()) s.release();
            const ready = tabs.every(
              (t) => t.collab.ws?.readyState === 1 && synced(t.collab) && !client.hasUnsavedChanges(t.collab),
            );
            if (ready && (await allIn())) break;
            await sleep(200);
          }
          await sleep(300);
          for (const s of sockets()) s.release();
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
          const closed1008 = sockets().filter((s) => s.closeCode === 1008);
          expect(closed1008.length, fail).toBe(0);
          const ms = Date.now() - startedAt;
          const heldRestore = sockets().some((s) => restoreHeld(s));
          fuzzReport.set(seed, { kind: restartSeed ? "restart" : "GC", heldRestore, ms });
          console.log(
            `fuzz seed ${seed}: ${restartSeed ? "restart" : "GC drop"} at step ${lossStep}, held restore ${heldRestore}, ${ms} ms`,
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
});
