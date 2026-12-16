import { randomUUID, createHash } from "node:crypto";
import * as Y from "yjs";
import { checkUpdate, type CheckOptions, type CheckResult } from "./validate-update.js";
import { readProjectFile, writeProjectFile } from "../lib/storage.js";
import { GUEST_DOCUMENT_TOO_LARGE } from "../lib/guest.js";
import { recordEdit, type FileChange } from "../lib/history.js";
import { notifyProjectChanged } from "../lib/thumbnails.js";
import {
  decodeClientMessage,
  encodeAwareness,
  encodeRestored,
  encodeSaved,
  encodeSync,
  encodeUpdate,
  MAX_WS_MESSAGE_BYTES,
  messageByteLength,
  WS_CLOSE_INTERNAL_ERROR,
  WS_CLOSE_MESSAGE_TOO_BIG,
  WS_CLOSE_POLICY_VIOLATION,
  WS_CLOSE_TRY_AGAIN_LATER,
  YJS_PROTOCOL_VERSION,
} from "./wire.js";
import { joinPresence, leavePresence, type WsUserInfo } from "./presence.js";
import { _setSavedSeqsDocLimitForTests, clearSavedSeqs, recordSaved, savedSeqOf } from "./saved-seqs.js";
import { FILE_UNREADABLE_REASON, openRefusal, overGuestCaps, ownerIsGuestOrUnknown } from "./open-file.js";

export type { WsUserInfo };
export {
  MAX_WS_MESSAGE_BYTES,
  WS_CLOSE_INTERNAL_ERROR,
  WS_CLOSE_MESSAGE_TOO_BIG,
  WS_CLOSE_POLICY_VIOLATION,
  WS_CLOSE_TRY_AGAIN_LATER,
  YJS_PROTOCOL_VERSION,
  _setSavedSeqsDocLimitForTests,
};


/** Close reason when a document cannot be written to disk. */
const SAVE_FAILED_REASON = "Could not save the file";
/** Close reason when a socket sends too many restores (see maxRefusedRestores). */
const TOO_MANY_RESTORES_REASON = "Too many restores; reconnect";
/** Close reason when an update refers to changes the server does not have. */
const INCOMPLETE_UPDATE_REASON = "Update refers to changes the server does not have";
/** Close reason when an update throws while it is applied. */
const FOREIGN_CLIENT_REASON = "Update contains another tab's changes";
const NON_TEXT_REASON = "Update changes something other than the file's text";
const MALFORMED_UPDATE_REASON = "Update could not be read";
/** Close reason for every socket of a document dropped by the safety net (D-030 item 6). */
const DOCUMENT_RESET_REASON = "Document reset; reconnect";
/** Close reason when a socket has not read what it was sent (see maxSyncBufferedBytes). */
const SEND_BUFFER_FULL_REASON = "Too much data waiting to be sent; reconnect";

// ── Limits on full syncs ──────────────────────────────────────────────
// A refused restore is answered with a sync: the whole document, in reply to
// a message of a few bytes, and an accepted one writes history entries. These
// bound what one socket can make the server build, queue and record that way.
// Changed only by tests.

/** More restores (refused or accepted) than this within refusalWindowMs close the socket. */
let maxRefusedRestores = 5;
let refusalWindowMs = 10_000;
/** A sync is not queued behind more than this many unsent bytes (8 MiB). */
let maxSyncBufferedBytes = 8 * 1024 * 1024;

/** Client IDs one session may own in one document (D-030 item 4). */
const MAX_CLIENTS_PER_SESSION = 8;

/** A single validation and apply slower than this is logged (D-031 item 4, D-033). */
const SLOW_UPDATE_MS = 1000;

/** The validator; replaced only by tests, to test the safety net. */
let validateUpdate: (update: Uint8Array, opts: CheckOptions) => CheckResult = checkUpdate;

/** Test-only: replace the update validator (null: the real one). */
export function _setValidatorForTests(fn: ((update: Uint8Array, opts: CheckOptions) => CheckResult) | null): void {
  validateUpdate = fn ?? checkUpdate;
}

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
  /**
   * Which session owns each Yjs clientID a writer has used (D-028), by the
   * socket's session id alone (D-030 item 5), so a share-link tab whose login
   * changed keeps its clients. The server's own clientID, which built the doc
   * from disk, is never here.
   */
  clientOwners: Map<number, string>;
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

/** A session id a client may choose (the web client sends 32 hex digits). */
const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;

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
  conn.send(encodeSaved({ lineage: state.lineage, diskHash: state.diskHash, seq }));
}

/** How long after an edit a document is saved. Changed only by tests. */
let saveDelayMs = 5000;
/** How long after its last socket closes a document is dropped from memory. Changed only by tests. */
let gcDelayMs = 60_000;

/** Test-only: keys ("projectId:filePath") of the Y.Docs currently in memory. */
export function _openDocKeysForTests(): string[] {
  return [...docs.keys()];
}

/** Test-only: the server's in-memory Y.Doc for a file, if open. */
export function _docForTests(projectId: string, filePath: string): Y.Doc | undefined {
  return docs.get(getDocKey(projectId, filePath))?.doc;
}

/** Test-only: a copy of the document's client-ID owners (client → session id). */
export function _ownersForTests(projectId: string, filePath: string): Map<number, string> {
  return new Map(docs.get(getDocKey(projectId, filePath))?.clientOwners ?? []);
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
  clearSavedSeqs();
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
      clientOwners: new Map(),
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

/**
 * Drops a document from memory (its timers cleared, its Y.Doc destroyed).
 * Only the map's entry for this very document is removed: a document reset by
 * the safety net may already have a successor under the same key.
 */
function dropDoc(state: DocState): void {
  if (state.saveTimer) clearTimeout(state.saveTimer);
  if (state.gcTimer) clearTimeout(state.gcTimer);
  state.saveTimer = null;
  state.gcTimer = null;
  state.doc.destroy();
  const key = getDocKey(state.projectId, state.filePath);
  if (docs.get(key) === state) docs.delete(key);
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
      // Remove from memory, even if the persist failed
      dropDoc(state);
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

// ── Main connection handler ───────────────────────────────────────────

export function handleYjsConnection(
  ws: WebSocket,
  projectId: string,
  filePath: string,
  permission: string,
  userInfo: WsUserInfo | null,
  /** The tab's session id from the socket URL, if any (see savedSeqs). */
  requestedSession?: string,
  /**
   * The lineage and state vector the tab last synced with (from the socket
   * URL). Only the socket's first sync may use it, and only as a diff.
   */
  resume?: { lineage: string; sv: Uint8Array },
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
  // Who owns client IDs (D-030 item 5): the session id alone, so a change of
  // login on a share link keeps the tab's clients. A socket without a valid
  // one owns them under its random session.
  const owner =
    requestedSession !== undefined && SESSION_RE.test(requestedSession) ? `sid:${requestedSession}` : session;
  const key = getDocKey(projectId, filePath);

  const doc = state.doc;

  /** When this socket's recent restores arrived (Date.now()), oldest first. */
  const restores: number[] = [];
  let resumeLeft = resume;

  /**
   * The document's whole state, and what this socket needs to know to use it.
   * A socket that has not read more than maxSyncBufferedBytes of what it was
   * sent is closed instead (the first sync goes on an empty buffer).
   */
  function sendSync() {
    // Only the first sync of a socket can be a diff, and only for the document
    // the tab last synced with and a readable state vector.
    let since: Uint8Array | undefined;
    if (resumeLeft) {
      const r = resumeLeft;
      resumeLeft = undefined;
      if (r.lineage === state.lineage) {
        try {
          Y.decodeStateVector(r.sv);
          since = r.sv;
        } catch {
          since = undefined;
        }
      }
    }
    if (ws.bufferedAmount > maxSyncBufferedBytes) {
      ws.close(WS_CLOSE_TRY_AGAIN_LATER, SEND_BUFFER_FULL_REASON);
      return;
    }
    ws.send(
      encodeSync({
        data: since ? Y.encodeStateAsUpdate(doc, since) : Y.encodeStateAsUpdate(doc),
        stateVector: Y.encodeStateVector(doc),
        lineage: state.lineage,
        full: since === undefined,
        // The text on disk as this document knows it (see DocState.diskHash).
        diskHash: state.diskHash,
        savedSeq: savedSeqOf(key, session),
        // Deleted or renamed elsewhere, or not created yet.
        missing,
        readOnly: permission === "read",
      })
    );
  }


  /**
   * Sends the part of an update that integrated to the other sockets on this
   * file; one that has not read what it was sent is closed instead.
   */
  function broadcast(payload: string | Uint8Array): void {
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
    broadcast(encodeUpdate(integrated));
  }

  sendSync();

  // -- Project-level presence --
  joinPresence(projectId, ws, userInfo);

  ws.addEventListener("message", (event) => {
    // The safety net dropped this socket's document and is closing it.
    if (docs.get(key) !== state) return;
    // Normally ws's maxPayload (see createYjsWebSocket) rejects oversize
    // messages before they get here; this is a second line of defence.
    if (messageByteLength(event.data) > MAX_WS_MESSAGE_BYTES) {
      ws.close(WS_CLOSE_MESSAGE_TOO_BIG, "Message too big");
      return;
    }
    try {
      const msg = decodeClientMessage(event.data);
      if (!msg) return;

      if (msg.type === "unreadable") {
        // Read-only sockets' frames are ignored, whatever they hold.
        if (permission === "read") return;
        ws.close(WS_CLOSE_POLICY_VIOLATION, MALFORMED_UPDATE_REASON);
        return;
      }

      if (msg.type === "update") {
        // Reject updates from read-only users
        if (permission === "read") return;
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
        let baseMatches = true;
        if (restore) {
          try {
            baseMatches = sameStateVector(
              Y.decodeStateVector(msg.base!),
              Y.decodeStateVector(Y.encodeStateVector(doc)),
            );
          } catch {
            ws.close(WS_CLOSE_POLICY_VIOLATION, MALFORMED_UPDATE_REASON);
            return;
          }
        }
        if (!baseMatches) {
          sendSync();
          return;
        }

        // Time validation and apply: a slow one is logged (D-031 item 4, D-033).
        const started = performance.now();
        /** Validation + apply time, set once the update is applied. */
        let workMs: number | undefined;
        try {
          const update = msg.data;
          let checked = validateUpdate(update, {
            textKey: "content",
            ownerOf: (c) => state.clientOwners.get(c),
            known: (c) => doc.store.clients.has(c),
            session: owner,
          });
          if (checked.ok && checked.claims.length > 0) {
            // A session owns at most MAX_CLIENTS_PER_SESSION client IDs here.
            let owned = 0;
            for (const o of state.clientOwners.values()) if (o === owner) owned++;
            if (owned + checked.claims.length > MAX_CLIENTS_PER_SESSION) checked = { ok: false, reason: "foreign-client" };
          }
          if (!checked.ok) {
            console.warn(
              `Yjs: refused an update (${checked.reason}) for ${JSON.stringify(filePath)} in project ${projectId}; closing the socket`,
            );
            ws.close(
              WS_CLOSE_POLICY_VIOLATION,
              checked.reason === "foreign-client"
                ? FOREIGN_CLIENT_REASON
                : checked.reason === "non-text"
                  ? NON_TEXT_REASON
                  : MALFORMED_UPDATE_REASON,
            );
            return;
          }
          const ytext = doc.getText("content");
          const textBefore = restore ? ytext.toString() : "";
          // Capture what integrates: that, not the raw message, is relayed.
          let integrated = null as Uint8Array | null;
          const capture = (u: Uint8Array) => {
            integrated = integrated ? Y.mergeUpdates([integrated, u]) : u;
          };
          const rootsBefore = new Set(doc.share.keys());
          doc.on("update", capture);
          let threw = false;
          try {
            Y.applyUpdate(doc, update);
          } catch {
            threw = true;
          } finally {
            doc.off("update", capture);
            workMs = performance.now() - started;
          }

          // Safety net (D-030 item 6): the validator let a new root in. The
          // whole document is suspect, not just this writer's socket: save its
          // text (only text is saved), close every socket of it and drop it,
          // so tabs reconnect to a clean rebuild from disk (a new lineage).
          if ([...doc.share.keys()].some((k) => !rootsBefore.has(k))) {
            doc.store.pendingStructs = null;
            doc.store.pendingDs = null;
            console.error(
              `Yjs: an update from session ${session} added a root other than the text to ${JSON.stringify(filePath)} in project ${projectId}; the validator missed it. Saving the text and resetting the document`,
            );
            try {
              persistDoc(state);
            } catch (err) {
              console.error(
                `Yjs: save of ${JSON.stringify(filePath)} in project ${projectId} before its reset failed (${errorCode(err)})`,
              );
            }
            dropDoc(state);
            for (const conn of [...state.conns]) conn.close(WS_CLOSE_TRY_AGAIN_LATER, DOCUMENT_RESET_REASON);
            return;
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

          // A claim is recorded only for a client whose structs integrated
          // (D-030 item 4).
          for (const c of checked.claims) if (doc.store.clients.has(c)) state.clientOwners.set(c, owner);

          const textAfter = restore ? ytext.toString() : "";
          // Whether the restore overwrote text its tab had not seen (someone
          // else's change, a GitHub pull, an upload): text other than the
          // disk's as the tab last knew it (`ref`). Not so after a restart
          // that lost only the tab's last keystrokes: the server's text is
          // then the last save the tab saw.
          const replaced =
            textBefore !== textAfter &&
            textBefore !== "" &&
            (msg.ref === undefined || textHash(textBefore) !== msg.ref);
          if (textBefore !== textAfter) {
            // A restore that changed the text: in history at once (see recordRestore).
            recordRestore(state, textBefore, textAfter, userInfo, replaced);
          } else if (userInfo) {
            // Track who made this edit for history attribution
            state.recentEditors.set(userInfo.userId, userInfo);
          }
          if (msg.seq !== undefined) {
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
          if (restore) ws.send(encodeRestored(replaced));
        } finally {
          const ms = workMs ?? performance.now() - started;
          if (ms > SLOW_UPDATE_MS) {
            console.warn(
              `Yjs: an update from session ${session} took ${Math.round(ms)} ms to check and apply for ${JSON.stringify(filePath)} in project ${projectId}`,
            );
          }
        }
      } else if (msg.type === "awareness") {
        // Relay awareness to the other sockets on this file, through the
        // same buffer limit as updates; read-only sockets may not send it.
        if (permission === "read") return;
        broadcast(encodeAwareness(msg.message));
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.addEventListener("close", () => {
    // -- File-level cleanup --
    state.conns.delete(ws);
    state.sessions.delete(ws);

    // Schedule GC if no more connections to this file (not for a document
    // the safety net already dropped).
    if (state.conns.size === 0 && docs.get(key) === state) {
      scheduleGC(state);
    }

    // -- Project-level presence cleanup --
    leavePresence(projectId, ws);
  });
}