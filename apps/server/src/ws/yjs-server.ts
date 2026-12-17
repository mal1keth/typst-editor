import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import * as Y from "yjs";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import {
  GUEST_DOCUMENT_TOO_LARGE,
  GUEST_MAX_FILE_BYTES,
  GUEST_MAX_PROJECT_BYTES,
} from "../lib/guest.js";
import {
  projectDirSize,
  projectFileSize,
  readProjectFile,
  resolveProjectPath,
  writeProjectFile,
} from "../lib/storage.js";
import { recordEdit, type FileChange } from "../lib/history.js";
import { notifyProjectChanged } from "../lib/thumbnails.js";
import { envInt } from "../lib/env.js";

// ── User info passed from the WS upgrade handler ──────────────────────
export interface WsUserInfo {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
}

// ── Protocol version ──────────────────────────────────────────────────
/**
 * The collaboration protocol the web client must speak, sent as `?v=` on the
 * socket URL (yjs-route.ts refuses any other). Version 2 added the `session`
 * query parameter, the document's lineage and `savedSeq` to `sync`, `seq` to
 * `update`, and the `saved` message; a client without them would double the
 * text when it reconnects to a rebuilt document. The web client has its own
 * copy of this number (yjs-setup.ts).
 */
export const YJS_PROTOCOL_VERSION = "2";

// ── Incoming message size limit ───────────────────────────────────────
/** Largest incoming WebSocket message accepted (8 MiB). */
export const MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024;
/** WebSocket close code for "message too big" (RFC 6455). */
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
/** WebSocket close code for "policy violation" (RFC 6455). */
export const WS_CLOSE_POLICY_VIOLATION = 1008;
/** WebSocket close code for "internal error" (RFC 6455). */
export const WS_CLOSE_INTERNAL_ERROR = 1011;
/**
 * WebSocket close code for "try again later" (IANA registry). The client
 * reconnects, with backoff. Sent to a socket that would make the server queue
 * too many full syncs (see sendSync and the refused restores).
 */
export const WS_CLOSE_TRY_AGAIN_LATER = 1013;

/** Close reason when a document cannot be written to disk. */
const SAVE_FAILED_REASON = "Could not save the file";
/** Close reason when a socket's path cannot be checked or read. */
const FILE_UNREADABLE_REASON = "File cannot be opened";
/** Close reason when a socket's path is on disk but is not a regular file. */
const NOT_A_FILE_REASON = "Not a file";
/** Close reason when a socket sends too many restores (see maxRefusedRestores). */
const TOO_MANY_RESTORES_REASON = "Too many restores; reconnect";
/** Close reason when an update refers to changes the server does not have. */
const INCOMPLETE_UPDATE_REASON = "Update refers to changes the server does not have";
/** Close reason when an update throws while it is applied. */
const MALFORMED_UPDATE_REASON = "Update could not be read";
/** Close reason when a socket has not read what it was sent (see maxSyncBufferedBytes). */
const SEND_BUFFER_FULL_REASON = "Too much data waiting to be sent; reconnect";

// ── Limits on full syncs ──────────────────────────────────────────────
// A refused restore is answered with a sync: the whole document, in reply to
// a message of a few bytes, and an accepted one writes history entries. These
// bound what one socket can make the server build, queue and record that way.
// Changed only by tests (YJS_RESTORE_WINDOW_MS and YJS_SYNC_BUFFER_BYTES are test seams).

/** More restores (refused or accepted) than this within refusalWindowMs close the socket. */
let maxRefusedRestores = 5;
let refusalWindowMs = envInt("YJS_RESTORE_WINDOW_MS", 10_000);
/** A sync is not queued behind more than this many unsent bytes (8 MiB). */
let maxSyncBufferedBytes = envInt("YJS_SYNC_BUFFER_BYTES", 8 * 1024 * 1024);

/** Test-only: change the limits above (5 restores in 10 s, and 8 MiB, by default). */
export function _setYjsLimitsForTests(limits: {
  refusedRestores?: number;
  refusalWindowMs?: number;
  syncBufferedBytes?: number;
}): void {
  if (limits.refusedRestores !== undefined) maxRefusedRestores = limits.refusedRestores;
  if (limits.refusalWindowMs !== undefined) refusalWindowMs = limits.refusalWindowMs;
  if (limits.syncBufferedBytes !== undefined) maxSyncBufferedBytes = limits.syncBufferedBytes;
}

/**
 * The hash a client knows a text by (`diskHash`, and a restore's `ref`):
 * SHA-1 of its UTF-8, in base64url. It only tells texts apart; the client
 * stores and echoes it, never computes it.
 */
function textHash(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("base64url");
}

/** An error's code (such as "EISDIR") for a one-line log; its name if it has none. */
function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string") return code;
  return err instanceof Error ? err.name : "unknown error";
}

function messageByteLength(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (Array.isArray(data)) {
    return data.reduce((n: number, part) => n + messageByteLength(part), 0);
  }
  return 0;
}

// ── Guest storage caps ────────────────────────────────────────────────
// A guest's files are created over HTTP, which enforces the per-file and
// per-project caps. Over the socket a guest may only open files that already
// exist, and every save is held to the same two caps.

/** Close reason when a guest asks for a file that is not on disk. */
const FILE_NOT_FOUND_REASON = "File not found";

/** Whether the project's owner is a guest. Synchronous (better-sqlite3). */
function isGuestOwned(projectId: string): boolean {
  const row = db
    .select({ authProvider: schema.users.authProvider })
    .from(schema.projects)
    .innerJoin(schema.users, eq(schema.users.id, schema.projects.ownerId))
    .where(eq(schema.projects.id, projectId))
    .get();
  return row?.authProvider === "guest";
}

/**
 * Whether the owner is a guest, for when a document is opened. If the lookup
 * fails it assumes "guest", which fails safe: a new file is refused, and a
 * save over a guest cap re-checks the owner.
 */
function ownerIsGuestOrUnknown(projectId: string): boolean {
  try {
    return isGuestOwned(projectId);
  } catch (err) {
    console.error(`Yjs: owner lookup failed for project ${projectId}; assuming a guest owner:`, err);
    return true;
  }
}

/**
 * Why a socket may not open `filePath` (`refusal`, null if it may), and
 * whether the path is on disk. A path on disk must be a regular file (a
 * folder is refused, even with its old document still in memory); a path not
 * on disk may be opened only by a real user, whose first save creates it.
 * Throws for any stat error but ENOENT (e.g. ENOTDIR, a path through a file,
 * which Node 22 would report as missing under `throwIfNoEntry: false`).
 */
function openRefusal(projectId: string, filePath: string): { refusal: string | null; onDisk: boolean } {
  const fullPath = resolveProjectPath(projectId, filePath);
  let isFile: boolean;
  try {
    isFile = statSync(fullPath).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
    return { refusal: ownerIsGuestOrUnknown(projectId) ? FILE_NOT_FOUND_REASON : null, onDisk: false };
  }
  return { refusal: isFile ? null : NOT_A_FILE_REASON, onDisk: true };
}

/**
 * Whether saving `content` would break a guest cap for this document's
 * project: the file over GUEST_MAX_FILE_BYTES, or the project (the file on
 * disk counted out, the new content in) over GUEST_MAX_PROJECT_BYTES. The
 * owner is looked up when the document is opened; a guest owner can become a
 * real user on sign-in, so a cached "guest" is re-checked here. Throws if
 * that re-check or the size check fails (the cached answer is then left as
 * it was).
 */
function overGuestCaps(state: DocState, content: string): boolean {
  if (!state.ownerIsGuest) return false;
  const newBytes = Buffer.byteLength(content, "utf8");
  if (newBytes <= GUEST_MAX_FILE_BYTES) {
    const oldBytes = projectFileSize(state.projectId, state.filePath) ?? 0;
    const projectBytes = projectDirSize(state.projectId) - oldBytes + newBytes;
    if (projectBytes <= GUEST_MAX_PROJECT_BYTES) return false;
  }
  state.ownerIsGuest = isGuestOwned(state.projectId);
  return state.ownerIsGuest;
}

// ── Per-document state (file-level collaboration) ─────────────────────
interface DocState {
  doc: Y.Doc;
  /**
   * Random id of this in-memory document, sent in `sync`. A document rebuilt
   * from disk (after a restart or a GC) gets a new one, so a client can tell
   * it apart from the one it last synced with: the two share no Yjs history
   * and must not be merged.
   */
  lineage: string;
  conns: Set<WebSocket>;
  /**
   * Each session's last applied `seq` (its tab's change counter). Kept when
   * the session's socket closes: the next save, or the GC's final one, still
   * writes those changes, and records them in savedSeqs. That save then drops
   * the session from here.
   */
  appliedSeqs: Map<string, number>;
  /** The session of each open socket, to acknowledge its saves. */
  sessions: Map<WebSocket, string>;
  dirty: boolean;
  projectId: string;
  filePath: string;
  saveTimer: ReturnType<typeof setTimeout> | null;
  gcTimer: ReturnType<typeof setTimeout> | null;
  recentEditors: Map<string, WsUserInfo>;
  previousContent: string | null;
  /** The project's owner was a guest when last checked (see overGuestCaps). */
  ownerIsGuest: boolean;
  /**
   * The disk does not have the document's text though `dirty` is false: the
   * file was not on disk when the document was built, or a save was skipped
   * (over a guest cap), and nothing has been written since.
   */
  diskBehind: boolean;
  /**
   * textHash of the file's text as this document last read it from disk or
   * wrote it; undefined if the file was not on disk when the document was
   * built and nothing has been written since. Sent in `sync` and `saved`: a
   * restore names the one its tab last knew (`ref`), to tell whether it
   * replaces text the tab never saw.
   */
  diskHash: string | undefined;
}

const docs = new Map<string, DocState>();

/**
 * For each document key, each session's changes known to be on disk:
 * session → highest seq written. A session is one tab's collaboration on one
 * file, across its reconnects. Kept when the document is dropped from memory,
 * so a tab whose socket closed before its `saved` message learns it from its
 * next sync; lost on a restart. Both levels list the least recently updated
 * entry first: at most maxSavedSeqsDocs documents, each with at most
 * MAX_SAVED_SESSIONS_PER_DOC sessions.
 */
const savedSeqs = new Map<string, Map<string, number>>();
const MAX_SAVED_SESSIONS_PER_DOC = 100;
/** Changed only by tests. */
let maxSavedSeqsDocs = 10_000;

/** A session id a client may choose (the web client sends 32 hex digits). */
const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Records that `session`'s changes up to `seq` are on disk. */
function recordSaved(key: string, session: string, seq: number): void {
  let saved = savedSeqs.get(key);
  if (!saved) {
    saved = new Map();
    savedSeqs.set(key, saved);
  }
  const previous = saved.get(session);
  if (previous !== undefined && previous >= seq) return;
  // Deleted and set again, so both maps stay in order of last update.
  saved.delete(session);
  saved.set(session, seq);
  dropOldest(saved, MAX_SAVED_SESSIONS_PER_DOC);
  savedSeqs.delete(key);
  savedSeqs.set(key, saved);
  dropOldest(savedSeqs, maxSavedSeqsDocs);
}

/** Drops `map`'s first (least recently updated) entries beyond `max`. */
function dropOldest(map: Map<string, unknown>, max: number): void {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}

/** Test-only: lower the number of documents savedSeqs remembers (10,000 by default). */
export function _setSavedSeqsDocLimitForTests(max: number): void {
  maxSavedSeqsDocs = max;
}

/** Whether two decoded state vectors (client id → clock) are equal. */
function sameStateVector(a: Map<number, number>, b: Map<number, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [client, clock] of a) {
    if (b.get(client) !== clock) return false;
  }
  return true;
}

/**
 * Whether every update applied to `doc` is in its text. Yjs holds back an
 * update whose dependencies have not arrived. Updates that are incomplete or
 * cannot be read are refused at the door, so this is a
 * defensive check: no save may acknowledge changes that are not in the text.
 */
function fullyIntegrated(doc: Y.Doc): boolean {
  return doc.store.pendingStructs === null && doc.store.pendingDs === null;
}

/**
 * Tells `conn` which text is on disk (`diskHash`) and, if `seq` is given,
 * that its session's changes up to `seq` are.
 */
function sendSaved(conn: WebSocket, state: DocState, seq: number | undefined): void {
  conn.send(JSON.stringify({ type: "saved", lineage: state.lineage, diskHash: state.diskHash, seq }));
}

/** How long after an edit a document is saved. Changed only by tests. */
let saveDelayMs = envInt("YJS_SAVE_DEBOUNCE_MS", 5000);
/** How long after its last socket closes a document is dropped from memory. Changed only by tests. */
let gcDelayMs = envInt("YJS_GC_MS", 60_000);

/** Test-only: keys ("projectId:filePath") of the Y.Docs currently in memory. */
export function _openDocKeysForTests(): string[] {
  return [...docs.keys()];
}

/** Test-only: the sessions ("userId:session") whose applied seq the document holds. */
export function _appliedSessionsForTests(projectId: string, filePath: string): string[] {
  return [...(docs.get(getDocKey(projectId, filePath))?.appliedSeqs.keys() ?? [])];
}

/** Test-only: shorten the save and GC delays (5 s and 60 s by default). */
export function _setYjsTimersForTests(delays: { saveMs?: number; gcMs?: number }): void {
  if (delays.saveMs !== undefined) saveDelayMs = delays.saveMs;
  if (delays.gcMs !== undefined) gcDelayMs = delays.gcMs;
}

/**
 * Test-only: forget every document as a crash would, unsaved changes
 * included, and what was known about each session's saves. Their timers are
 * cleared and they are marked clean, so nothing from them can be written
 * later (say by a GC that a late socket close schedules).
 */
export function _dropAllDocsForTests(): void {
  for (const state of docs.values()) {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    if (state.gcTimer) clearTimeout(state.gcTimer);
    state.saveTimer = null;
    state.gcTimer = null;
    state.dirty = false;
    state.doc.destroy();
  }
  docs.clear();
  savedSeqs.clear();
}

function getDocKey(projectId: string, filePath: string): string {
  return `${projectId}:${filePath}`;
}

function getOrCreateDoc(projectId: string, filePath: string): DocState {
  const key = getDocKey(projectId, filePath);
  let state = docs.get(key);

  if (!state) {
    const doc = new Y.Doc();
    const ytext = doc.getText("content");

    // Load initial content from disk. Line endings are normalised to "\n"
    // once, here (D-021): the Y.Text, previousContent and diskHash all use the
    // normalised text, so a CRLF file is not seen as diverging at a restore.
    const raw = readProjectFile(projectId, filePath);
    const content = raw === null ? null : raw.replace(/\r\n?/g, "\n");
    if (content) {
      ytext.insert(0, content);
    }

    state = {
      doc,
      lineage: randomUUID(),
      conns: new Set(),
      appliedSeqs: new Map(),
      sessions: new Map(),
      dirty: false,
      projectId,
      filePath,
      saveTimer: null,
      gcTimer: null,
      recentEditors: new Map(),
      previousContent: content ?? "",
      ownerIsGuest: ownerIsGuestOrUnknown(projectId),
      diskBehind: content === null,
      diskHash: content === null ? undefined : textHash(content),
    };

    // Track changes
    doc.on("update", () => {
      state!.dirty = true;
      scheduleSave(state!);
    });

    docs.set(key, state);
  }

  // Clear GC timer if a new connection is coming
  if (state.gcTimer) {
    clearTimeout(state.gcTimer);
    state.gcTimer = null;
  }

  return state;
}

function scheduleSave(state: DocState) {
  if (state.saveTimer) return;
  state.saveTimer = setTimeout(() => {
    try {
      persistDoc(state);
    } catch (err) {
      // Runs in a timer: never throw (persistDoc should not, but if it ever
      // does, log it and let the next edit schedule a save again).
      console.error(
        `Yjs: save of ${JSON.stringify(state.filePath)} in project ${state.projectId} failed (${errorCode(err)})`,
      );
    } finally {
      state.saveTimer = null;
    }
  }, saveDelayMs);
}

function persistDoc(state: DocState) {
  if (!state.dirty) return;
  const ytext = state.doc.getText("content");
  const newContent = ytext.toString();
  const oldContent = state.previousContent;

  let overCap: boolean;
  try {
    overCap = overGuestCaps(state, newContent);
  } catch (err) {
    // Runs in a timer: never throw. Skip this save and leave the document
    // dirty, so the next persist (a later edit, or the GC) tries again.
    console.error(
      `Yjs: guest cap check failed; not saving ${state.filePath} in project ${state.projectId} this time:`,
      err,
    );
    return;
  }

  if (overCap) {
    // Not written. Clear dirty so the GC's final persist does not retry it.
    state.dirty = false;
    state.diskBehind = true;
    console.warn(
      `Yjs: not saving ${state.filePath} in guest project ${state.projectId}: over a guest storage limit`,
    );
    for (const conn of state.conns) conn.close(WS_CLOSE_MESSAGE_TOO_BIG, GUEST_DOCUMENT_TOO_LARGE);
    return;
  }

  try {
    writeProjectFile(state.projectId, state.filePath, newContent);
  } catch (err) {
    // Runs in a timer: never throw. The write failed (say the path became a
    // folder, or a parent became a file). Close the sockets and keep the
    // document in memory, still dirty, so the GC's final persist tries once
    // more.
    console.error(
      `Yjs: could not save ${JSON.stringify(state.filePath)} in project ${state.projectId} (${errorCode(err)}); closing its sockets`,
    );
    for (const conn of state.conns) conn.close(WS_CLOSE_INTERNAL_ERROR, SAVE_FAILED_REASON);
    return;
  }

  // Record each session's changes as on disk, and tell every open socket
  // which text is on disk and, for its own session, up to which seq. Nothing
  // has run since the text was read, so the seqs describe the text written.
  // A tab uses this to know whether it holds edits the disk may not have.
  // While Yjs holds back an update, no seq is acknowledged.
  state.diskHash = textHash(newContent);
  const key = getDocKey(state.projectId, state.filePath);
  const acknowledge = fullyIntegrated(state.doc);
  if (acknowledge) {
    for (const [session, seq] of state.appliedSeqs) recordSaved(key, session, seq);
    // A session with no open socket is now in savedSeqs, where its next
    // socket will find it; nothing here needs it any more.
    const open = new Set(state.sessions.values());
    for (const session of state.appliedSeqs.keys()) {
      if (!open.has(session)) state.appliedSeqs.delete(session);
    }
  }
  for (const [conn, session] of state.sessions) {
    if (conn.readyState === 1) sendSaved(conn, state, acknowledge ? state.appliedSeqs.get(session) : undefined);
  }

  // Record edit history if content actually changed and we have editors
  if (oldContent !== null && oldContent !== newContent && state.recentEditors.size > 0) {
    const firstEditor = state.recentEditors.values().next().value;
    recordEdit({
      projectId: state.projectId,
      userId: firstEditor?.userId ?? null,
      source: "edit",
      files: [{
        path: state.filePath,
        diffType: "modify",
        oldContent,
        newContent,
      }],
    }).catch((err) => {
      console.error("Failed to record edit history:", err);
    });
  }

  state.previousContent = newContent;
  state.recentEditors.clear();
  state.dirty = false;
  state.diskBehind = false;
  notifyProjectChanged(state.projectId);
}

/** History summary of a restore that replaced text its tab had not seen. */
const RESTORE_SUMMARY = "Offline edits restored over newer text";

/**
 * Records in history an accepted restore that changed the text from
 * `textBefore` to `textAfter`, before any save writes it, so the text it
 * replaced can be got back (a save would record nothing for an anonymous
 * writer, and fold the restore into other edits). First any edits since the
 * last save, attributed as persistDoc would; then the restore, by its sender.
 * When it `replaced` unseen text it is labelled and in a group of its own;
 * otherwise (a restart lost only the tab's own keystrokes) it is an ordinary
 * edit. The next save's diff starts from the restored text.
 * Fire-and-forget, like persistDoc's; failures are logged.
 */
function recordRestore(
  state: DocState,
  textBefore: string,
  textAfter: string,
  userInfo: WsUserInfo | null,
  replaced: boolean,
): void {
  const { projectId, filePath, previousContent } = state;
  const firstEditor = state.recentEditors.values().next().value;
  state.previousContent = textAfter;
  state.recentEditors.clear();

  const change = (oldContent: string, newContent: string): FileChange[] => [
    { path: filePath, diffType: "modify", oldContent, newContent },
  ];
  const logFailure = (err: unknown) =>
    console.error(
      `Yjs: could not record the restore of ${JSON.stringify(filePath)} in project ${projectId} in history (${errorCode(err)})`,
    );
  const unsaved =
    previousContent !== null && previousContent !== textBefore
      ? recordEdit({
          projectId,
          userId: firstEditor?.userId ?? null,
          source: "edit",
          files: change(previousContent, textBefore),
        }).catch(logFailure)
      : Promise.resolve();
  // One after the other, so the entries are stored in this order.
  unsaved
    .then(() =>
      recordEdit({
        projectId,
        userId: userInfo?.userId ?? null,
        source: "edit",
        ...(replaced ? { summary: RESTORE_SUMMARY, newGroup: true } : {}),
        files: change(textBefore, textAfter),
      }),
    )
    .catch(logFailure);
}

/**
 * Saves every unsaved document of a project now. A push reads the files on
 * disk, which lag the in-memory documents by the save delay.
 */
export function flushProjectDocs(projectId: string): void {
  for (const state of docs.values()) {
    if (state.projectId !== projectId || !state.dirty) continue;
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    try {
      persistDoc(state);
    } catch (err) {
      console.error(
        `Yjs: flush of ${JSON.stringify(state.filePath)} in project ${projectId} failed (${errorCode(err)})`,
      );
    }
  }
}

function scheduleGC(state: DocState) {
  state.gcTimer = setTimeout(() => {
    try {
      // Persist final state
      persistDoc(state);
    } catch (err) {
      // Runs in a timer: never throw (persistDoc should not, but if it ever
      // does, log it and still drop the document).
      console.error(
        `Yjs: final save of ${JSON.stringify(state.filePath)} in project ${state.projectId} failed (${errorCode(err)})`,
      );
    } finally {
      if (state.saveTimer) clearTimeout(state.saveTimer);

      // Remove from memory, even if the persist failed
      state.doc.destroy();
      const key = getDocKey(state.projectId, state.filePath);
      docs.delete(key);
    }
  }, gcDelayMs);
}

/**
 * The document for a new socket and whether its file is missing from disk,
 * or the reason to refuse the socket: see openRefusal, or
 * FILE_UNREADABLE_REASON if the path cannot be checked or read (logged).
 */
function openDoc(projectId: string, filePath: string): { state: DocState; missing: boolean } | string {
  try {
    const { refusal, onDisk } = openRefusal(projectId, filePath);
    return refusal ?? { state: getOrCreateDoc(projectId, filePath), missing: !onDisk };
  } catch (err) {
    console.error(
      `Yjs: cannot open ${JSON.stringify(filePath)} in project ${projectId} (${errorCode(err)}); refusing the socket`,
    );
    return FILE_UNREADABLE_REASON;
  }
}

// ── Project-level presence tracking ───────────────────────────────────

interface ProjectPresence {
  /** All WS connections in this project, mapped to their user info */
  conns: Map<WebSocket, WsUserInfo | null>;
}

const projectPresence = new Map<string, ProjectPresence>();

function getOrCreatePresence(projectId: string): ProjectPresence {
  let p = projectPresence.get(projectId);
  if (!p) {
    p = { conns: new Map() };
    projectPresence.set(projectId, p);
  }
  return p;
}

/** Build deduplicated user list for broadcast (unique by userId).
 *  Anonymous connections (null userInfo) are counted and included as one entry. */
function getPresenceUsers(presence: ProjectPresence): Array<{
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  anonymous?: boolean;
}> {
  const seen = new Map<string, { userId: string; displayName: string; avatarUrl: string | null; anonymous?: boolean }>();
  let anonCount = 0;

  for (const info of presence.conns.values()) {
    if (info) {
      if (!seen.has(info.userId)) {
        seen.set(info.userId, {
          userId: info.userId,
          displayName: info.displayName,
          avatarUrl: info.avatarUrl,
        });
      }
    } else {
      anonCount++;
    }
  }

  const result = Array.from(seen.values());

  if (anonCount > 0) {
    result.push({
      userId: "__anonymous__",
      displayName: anonCount === 1 ? "Anonymous" : `${anonCount} anonymous`,
      avatarUrl: null,
      anonymous: true,
    });
  }

  return result;
}

function broadcastPresence(projectId: string) {
  const presence = projectPresence.get(projectId);
  if (!presence) return;

  const users = getPresenceUsers(presence);
  const data = JSON.stringify({ type: "presence", users });

  for (const conn of presence.conns.keys()) {
    if (conn.readyState === 1) {
      conn.send(data);
    }
  }
}

// ── Main connection handler ───────────────────────────────────────────

export function handleYjsConnection(
  ws: WebSocket,
  projectId: string,
  filePath: string,
  permission: string,
  userInfo: WsUserInfo | null,
  /** The tab's session id from the socket URL, if any (see savedSeqs). */
  requestedSession?: string,
) {
  // -- File-level doc state --
  // Refused (see openDoc) rather than left open: the socket would hang with
  // no document.
  const opened = openDoc(projectId, filePath);
  if (typeof opened === "string") {
    ws.close(WS_CLOSE_POLICY_VIOLATION, opened);
    return;
  }
  const { state, missing } = opened;
  state.conns.add(ws);
  // The client's id is scoped to its user, so another user who learns it
  // cannot change what this one is told. An id that is not one a client
  // would choose is replaced by a new one: this socket's saves are still
  // acknowledged, but a later socket is not told of them.
  const session =
    requestedSession !== undefined && SESSION_RE.test(requestedSession)
      ? `${userInfo?.userId ?? "anon"}:${requestedSession}`
      : randomUUID();
  state.sessions.set(ws, session);
  const key = getDocKey(projectId, filePath);

  const doc = state.doc;

  /** When this socket's recent restores arrived (Date.now()), oldest first. */
  const restores: number[] = [];

  /**
   * The document's whole state, and what this socket needs to know to use it.
   * A socket that has not read more than maxSyncBufferedBytes of what it was
   * sent is closed instead (the first sync goes on an empty buffer).
   */
  function sendSync() {
    if (ws.bufferedAmount > maxSyncBufferedBytes) {
      ws.close(WS_CLOSE_TRY_AGAIN_LATER, SEND_BUFFER_FULL_REASON);
      return;
    }
    ws.send(
      JSON.stringify({
        type: "sync",
        data: Array.from(Y.encodeStateAsUpdate(doc)),
        lineage: state.lineage,
        // The text on disk as this document knows it (see DocState.diskHash).
        diskHash: state.diskHash,
        // This session's changes known to be on disk, from earlier sockets.
        savedSeq: savedSeqs.get(key)?.get(session),
        // The file was not on disk when this socket opened (deleted or
        // renamed elsewhere, or not created yet).
        missing: missing || undefined,
        // This socket's updates are ignored, so it must not wait on one.
        readOnly: permission === "read" || undefined,
      })
    );
  }


  /**
   * Sends the part of an update that integrated to the other sockets on this
   * file; one that has not read what it was sent is closed instead.
   */
  function broadcast(payload: string): void {
    for (const conn of state.conns) {
      if (conn === ws || conn.readyState !== 1) continue;
      if (conn.bufferedAmount > maxSyncBufferedBytes) {
        conn.close(WS_CLOSE_TRY_AGAIN_LATER, SEND_BUFFER_FULL_REASON);
        continue;
      }
      conn.send(payload);
    }
  }

  function broadcastUpdate(integrated: Uint8Array | null): void {
    if (!integrated) return;
    broadcast(JSON.stringify({ type: "update", data: Array.from(integrated) }));
  }

  sendSync();

  // -- Project-level presence --
  const presence = getOrCreatePresence(projectId);
  presence.conns.set(ws, userInfo);
  broadcastPresence(projectId);

  ws.addEventListener("message", (event) => {
    // Normally ws's maxPayload (see createYjsWebSocket) rejects oversize
    // messages before they get here; this is a second line of defence.
    if (messageByteLength(event.data) > MAX_WS_MESSAGE_BYTES) {
      ws.close(WS_CLOSE_MESSAGE_TOO_BIG, "Message too big");
      return;
    }
    try {
      const msg = JSON.parse(String(event.data));

      if (msg.type === "update") {
        // Reject updates from read-only users
        if (permission === "read") return;
        // Byte arrays only (`new Uint8Array(n)` of a number n allocates n bytes).
        if (!Array.isArray(msg.data) || (msg.base !== undefined && !Array.isArray(msg.base))) return;

        // A restore (`base` set): the client's text written over the state
        // it synced. Applied on any other state, it could keep two copies of
        // the text, so it is refused and the client gets the current state
        // to restore onto instead.
        const restore = msg.base !== undefined;
        if (restore) {
          // Every restore counts, refused or accepted: each costs a full sync
          // or history entries. An honest tab sends at most 3 per socket (it closes itself on its 3rd refusal).
          const now = Date.now();
          while (restores.length > 0 && restores[0] <= now - refusalWindowMs) restores.shift();
          if (restores.length >= maxRefusedRestores) {
            ws.close(WS_CLOSE_TRY_AGAIN_LATER, TOO_MANY_RESTORES_REASON);
            return;
          }
          restores.push(now);
        }
        if (
          restore &&
          !sameStateVector(
            Y.decodeStateVector(new Uint8Array(msg.base)),
            Y.decodeStateVector(Y.encodeStateVector(doc)),
          )
        ) {
          sendSync();
          return;
        }

        const update = new Uint8Array(msg.data);
        const ytext = doc.getText("content");
        const textBefore = restore ? ytext.toString() : "";
        // Capture what integrates: that, not the raw message, is relayed.
        let integrated = null as Uint8Array | null;
        const capture = (u: Uint8Array) => {
          integrated = integrated ? Y.mergeUpdates([integrated, u]) : u;
        };
        doc.on("update", capture);
        let threw = false;
        try {
          Y.applyUpdate(doc, update);
        } catch {
          threw = true;
        } finally {
          doc.off("update", capture);
        }

        // Refuse an update that cannot be read, or whose dependencies the
        // server lacks: held back, it would block every later save
        // acknowledgement and restore.
        if (threw || !fullyIntegrated(doc)) {
          doc.store.pendingStructs = null;
          doc.store.pendingDs = null;
          broadcastUpdate(integrated);
          console.warn(
            `Yjs: refused ${threw ? "a malformed update" : "an update with missing dependencies"} for ${JSON.stringify(filePath)} in project ${projectId}; closing the socket`,
          );
          ws.close(WS_CLOSE_POLICY_VIOLATION, threw ? MALFORMED_UPDATE_REASON : INCOMPLETE_UPDATE_REASON);
          return;
        }

        const textAfter = restore ? ytext.toString() : "";
        // Whether the restore overwrote text its tab had not seen (someone
        // else's change, a GitHub pull, an upload): text other than the
        // disk's as the tab last knew it (`ref`). Not so after a restart
        // that lost only the tab's last keystrokes: the server's text is
        // then the last save the tab saw.
        const replaced =
          textBefore !== textAfter &&
          textBefore !== "" &&
          (typeof msg.ref !== "string" || textHash(textBefore) !== msg.ref);
        if (textBefore !== textAfter) {
          // A restore that changed the text: in history at once (see recordRestore).
          recordRestore(state, textBefore, textAfter, userInfo, replaced);
        } else if (userInfo) {
          // Track who made this edit for history attribution
          state.recentEditors.set(userInfo.userId, userInfo);
        }
        if (typeof msg.seq === "number") {
          state.appliedSeqs.set(session, Math.max(state.appliedSeqs.get(session) ?? 0, msg.seq));
          if (!state.dirty && !state.diskBehind && fullyIntegrated(doc)) {
            // The update changed nothing, Yjs holds nothing back, and the
            // disk has the document's text, so no save will run to
            // acknowledge it: do it now.
            recordSaved(key, session, msg.seq);
            sendSaved(ws, state, msg.seq);
          }
          // Otherwise the next successful save acknowledges it (persistDoc),
          // once nothing is held back.
        }

        broadcastUpdate(integrated);
        if (restore) ws.send(JSON.stringify({ type: "restored", replaced }));
      } else if (msg.type === "awareness") {
        // Relay awareness to the other sockets on this file, through the
        // same buffer limit as updates; read-only sockets may not send it.
        if (permission === "read") return;
        broadcast(JSON.stringify(msg));
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.addEventListener("close", () => {
    // -- File-level cleanup --
    state.conns.delete(ws);
    state.sessions.delete(ws);

    // Schedule GC if no more connections to this file
    if (state.conns.size === 0) {
      scheduleGC(state);
    }

    // -- Project-level presence cleanup --
    presence.conns.delete(ws);
    if (presence.conns.size === 0) {
      projectPresence.delete(projectId);
    } else {
      broadcastPresence(projectId);
    }
  });
}
