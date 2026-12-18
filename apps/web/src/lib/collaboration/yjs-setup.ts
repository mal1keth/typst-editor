import * as Y from "yjs";
import type { ChangeSet } from "@codemirror/state";
import { perf } from "@/lib/perf";
import {
  getCollabNotices,
  hasUnsavedNoticeText,
  postNotice,
  removeNotices,
  subscribeCollabNotices,
  updateNotice,
} from "./notices";

export {
  getCollabNotices,
  subscribeCollabNotices,
  dismissCollabNotice,
  markNoticeDownloaded,
  clearCollabNotices,
  type CollabNotice,
  type CollabNoticeKind,
} from "./notices";

/** What the unload prompt says (D-201). */
export const UNLOAD_MESSAGE = "Some edits are not saved yet.";

/** The server's answer to a recovery request (D-202). */
export type RecoveryReply = { text: string } | { gone: true } | { error: string };

/** A recovery request with no reply after this long resolves as offline. */
const RECOVERY_TIMEOUT_MS = 30_000;

// Recovery files already noticed in this page, keyed `${key}\n${at}`, so a
// dismissed notice is not posted again on reconnect.
const seenRecovery = new Set<string>();

/**
 * The collaboration protocol this client speaks, sent as `?v=` on the socket
 * URL. Must match YJS_PROTOCOL_VERSION in apps/server/src/ws/yjs-server.ts;
 * the server closes a socket with any other version with 1008.
 */
const PROTOCOL_VERSION = "2";

/**
 * Delay before the first reconnect after a close. Doubled after each close
 * that did not get back to a healthy state (see closesInARow), up to
 * MAX_RECONNECT_MS, with ±20 % jitter so tabs dropped together do not all
 * come back at once.
 */
const RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 30_000;
/**
 * A local update frame of at least this many bytes is "large": if the server
 * closes with 1013 while one is unacknowledged, it refused the frame as too
 * costly (D-120).
 */
export const LARGE_LOCAL_SEND_BYTES = 256 * 1024;
/**
 * D-320: how long a collaboration that has not synced still owns its file (HTTP autosave stays off);
 * after this a never-synced tab saves over HTTP again, conditionally.
 */
export const PRESYNC_OWN_MS = 10_000;
/**
 * Consecutive cost refusals after which the tab stops reconnecting, since
 * every retry sends the same large change again.
 */
export const MAX_COST_REFUSALS = 3;
/**
 * The 1013 close reasons that refuse THIS tab's frame as too costly (D-133):
 * the plain refusal, and the refusal whose frame reset the document. Every
 * other 1013 (slow down, another writer's reset, server busy, compacted...)
 * is someone else's doing and never counts.
 */
const COST_REFUSAL_REASONS = new Set([
  "Update too costly to apply; reconnect",
  "Update too costly to apply; document reset",
]);
/**
 * A restore with no answer (`restored`, or a sync if refused) after this long
 * is given up: the socket is closed and reopened, and the restore re-done.
 */
const RESTORE_TIMEOUT_MS = 5000;
/**
 * Refused restores in a row on one socket before it is closed instead of
 * restoring again. Each refusal costs the server a whole sync.
 */
const MAX_REFUSALS = 3;
/** Close codes this client uses (4000-4999 are free for applications); both reconnect. */
const CLOSE_RESTORE_TIMED_OUT = 4000;
const CLOSE_RESTORE_REFUSED = 4001;
/** How often to check whether a sent restore has left the socket's buffer. */
const RESTORE_SEND_POLL_MS = 250;
// A half-open connection never drains its buffer, so stop waiting for it.
const RESTORE_UPLOAD_MAX_MS = 60_000;

/** Origin of updates from the server, so no Y.UndoManager (whose default tracked origin is null) mistakes them for this tab's edits. */
const REMOTE_ORIGIN = { remote: true };

export interface PresenceUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  anonymous?: boolean;
}

export interface CollabState {
  /**
   * The document and its text. Both are replaced when the server's copy was
   * rebuilt (after a restart, or after it dropped an idle document), so read
   * them from this object when needed rather than keeping them.
   */
  doc: Y.Doc;
  ytext: Y.Text;
  ws: WebSocket | null;
  connected: boolean;
  peerCount: number;
  destroy: () => void;
}

/** What the functions below reach inside a collaboration. */
interface Controls {
  /** Whether a sync has been handled and the collaboration is not destroyed. */
  synced(): boolean;
  /** See textSource. */
  onSync(listener: () => void): () => void;
  saves(): boolean;
  /** D-302: see collaborationOwnsFile. */
  owns(): boolean;
  /** D-321: see collaborationDiskHash. */
  diskHash(): { hash: string; at: number } | null;
  flush(): void;
  whenSaved(timeoutMs: number): Promise<boolean>;
  /** Unsaved local changes that a destroy would lose. */
  unsaved(): boolean;
  /** Unsaved changes, whether or not the server already holds them. */
  needsSave(): boolean;
  projectId: string;
  filePath: string;
  /** Increments and returns the drain generation. */
  nextDrainGen(): number;
  drainGen(): number;
  isDestroyed(): boolean;
  /** Turns every UI callback into a no-op (the collaboration keeps running). */
  detach(): void;
  /** Installs new UI callbacks on a draining collaboration. */
  attach(newUi: Ui, initialContent: string): void;
  /** `${projectId}\n${filePath}\n${shareToken ?? ""}` */
  key: string;
  /** Sends a recovery request on the synced open socket; see requestRecoveryText. */
  recovery(op: "get" | "discard", at: number): Promise<RecoveryReply>;
}

/** The UI callbacks of one collaboration, swapped on detach and attach. */
interface Ui {
  onRemoteUpdate: (content: string) => void;
  onConnectionChange: (connected: boolean, peerCount: number) => void;
  onPresenceChange?: (users: PresenceUser[]) => void;
  onTooLarge?: (reason: string) => void;
  onTooLargeToMerge?: (text: string) => void;
  onReplaced?: (content: string) => void;
  onRestoredOver?: () => void;
}

const controls = new WeakMap<CollabState, Controls>();
// Every collaboration not yet destroyed, attached or draining.
const live = new Set<CollabState>();
// Collaborations released with unsaved changes, still trying to save them.
const draining = new Map<string, CollabState>();

/** A whenSaved call waiting for the server to save local changes up to `seq`. */
interface SaveWaiter {
  seq: number;
  resolve: (saved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Whether the collaboration's Yjs save is the only writer of the file from
 * this tab, so the tab must not also save it over HTTP: from the first sync
 * until the collaboration stops for good (closed with 1008 or 1009, or
 * destroyed). A transient drop does not hand writing back to HTTP: the
 * editor's text lacks other writers' edits, so writing it would drop them,
 * and this tab's own edits are restored when it reconnects.
 */
export function collaborationSaves(state: CollabState | null): boolean {
  return state !== null && (controls.get(state)?.saves() ?? false);
}

/** D-321: the server's disk hash this collaboration last learned (its sync or a `saved` ack) and when, or null. */
export function collaborationDiskHash(state: CollabState | null): { hash: string; at: number } | null {
  return state === null ? null : (controls.get(state)?.diskHash() ?? null);
}

/**
 * D-302: whether the collaboration is, or will be once it syncs, the only writer of its file from this tab:
 * from its creation until it stops for good (closed 1008 or 1009) or is destroyed. A tab that stopped after
 * repeated cost refusals still owns it (its edits are kept for the next reconnect).
 * D-320: a collaboration that has not synced within PRESYNC_OWN_MS of its creation no longer owns it, so a
 * socket that never syncs falls back to conditional HTTP saves; once synced it owns the file across drops.
 */
export function collaborationOwnsFile(state: CollabState | null): boolean {
  return state !== null && (controls.get(state)?.owns() ?? false);
}

/**
 * What the editor binding (editor-binding.ts) reads: the collaboration's
 * current Y.Text (a rebuild replaces it), whether it has synced, and a
 * callback after each handled sync. Returns an unsubscribe function.
 */
export function textSource(state: CollabState): {
  text(): Y.Text;
  synced(): boolean;
  onSync(listener: () => void): () => void;
} {
  return {
    text: () => state.ytext,
    synced: () => controls.get(state)?.synced() ?? false,
    onSync: (listener) => controls.get(state)?.onSync(listener) ?? (() => {}),
  };
}

/**
 * Sends a local change still waiting for the send debounce now, if the
 * socket has synced, is open and no restore awaits its answer. Otherwise the
 * next sync sends it.
 */
export function flushCollaboration(state: CollabState): void {
  controls.get(state)?.flush();
}

/**
 * Sends any pending change, then resolves true once every local change made
 * before the call is on disk (the server acknowledged it); at once if there
 * is none. Resolves false after `timeoutMs`, or if the collaboration stops
 * for good or is destroyed first.
 */
export function whenSaved(state: CollabState, timeoutMs: number): Promise<boolean> {
  return controls.get(state)?.whenSaved(timeoutMs) ?? Promise.resolve(false);
}

/**
 * Whether the collaboration holds changes the server might not have (edits
 * it holds are written by its own save even if the tab goes). False for a
 * tab that cannot write, and once it has stopped or been destroyed. Before
 * the first sync the HTTP save covers an account's edits, while a share-link
 * writer's typing before its first sync lives only in the editor until then
 * (the editor binding rebases it onto the server's text at the first sync).
 */
export function hasUnsavedChanges(state: CollabState): boolean {
  return controls.get(state)?.unsaved() ?? false;
}

/**
 * Resolves true once every live collaboration of the project (attached or
 * draining) has had its changes saved; false if one times out.
 */
export async function whenProjectSaved(projectId: string, timeoutMs: number): Promise<boolean> {
  const pending = [...live].filter((s) => {
    const c = controls.get(s);
    return c?.projectId === projectId && c.needsSave();
  });
  const results = await Promise.all(pending.map((s) => whenSaved(s, timeoutMs)));
  return results.every(Boolean);
}

/**
 * Destroys live collaborations (attached or draining): all with no
 * arguments, a project's with `projectId`, or one file and anything under it
 * with `path`.
 */
export function discardCollaborations(projectId?: string, path?: string): void {
  for (const state of [...live]) {
    const c = controls.get(state);
    if (!c) continue;
    const match =
      projectId === undefined ||
      (c.projectId === projectId &&
        (path === undefined || c.filePath === path || c.filePath.startsWith(path + "/")));
    if (!match) continue;
    if (draining.get(c.key) === state) draining.delete(c.key);
    state.destroy();
  }
  removeNotices(
    (n) =>
      projectId === undefined ||
      (n.projectId === projectId &&
        (path === undefined || n.filePath === path || n.filePath.startsWith(path + "/"))),
  );
}

/**
 * Whether any collaboration, attached or draining, has unsaved changes, or a
 * notice holds text the user has not downloaded.
 */
export function anyUnsavedChanges(): boolean {
  return [...live].some(hasUnsavedChanges) || hasUnsavedNoticeText();
}

function findLive(
  projectId: string,
  filePath: string,
  shareToken: string | null,
): CollabState | undefined {
  const key = `${projectId}\n${filePath}\n${shareToken ?? ""}`;
  return [...live].find((s) => controls.get(s)?.key === key);
}

/**
 * Asks the server for the text of its recovery file written at `at` (D-202).
 * Resolves `{ error: "offline" }` when there is no collaboration for the file
 * or its socket is not the synced open one, and `{ error: "busy" }` while
 * another request of the collaboration is pending.
 */
export function requestRecoveryText(
  projectId: string,
  filePath: string,
  shareToken: string | null,
  at: number,
): Promise<RecoveryReply> {
  const state = findLive(projectId, filePath, shareToken);
  return state ? controls.get(state)!.recovery("get", at) : Promise.resolve({ error: "offline" });
}

/** Asks the server to delete its recovery file written at `at`. See requestRecoveryText. */
export function discardRecovery(
  projectId: string,
  filePath: string,
  shareToken: string | null,
  at: number,
): Promise<RecoveryReply> {
  const state = findLive(projectId, filePath, shareToken);
  return state ? controls.get(state)!.recovery("discard", at) : Promise.resolve({ error: "offline" });
}

// What the editor calls when it leaves a file. Edits made while the
// socket was down live only in the collaboration, so one with unsaved changes
// keeps running (detached from the UI) until the server has saved them, or
// until the same file is opened again and takes it over.
export function releaseCollaboration(state: CollabState): void {
  const c = controls.get(state);
  if (!c || c.isDestroyed() || draining.get(c.key) === state) return;
  flushCollaboration(state);
  if (!c.needsSave()) {
    state.destroy();
    return;
  }
  c.detach();
  draining.set(c.key, state);
  void drain(state, c.key, c.nextDrainGen());
}

// How often the drain loop rechecks for unsaved changes.
const DRAIN_CHECK_MS = 5000;

async function drain(state: CollabState, key: string, gen: number): Promise<void> {
  const c = controls.get(state);
  while (c && gen === c.drainGen()) {
    await whenSaved(state, DRAIN_CHECK_MS);
    if (gen !== c.drainGen()) return;
    if (!c.needsSave()) {
      if (draining.get(key) === state) draining.delete(key);
      state.destroy();
      return;
    }
  }
}

function onBeforeUnload(event: BeforeUnloadEvent): string | undefined {
  for (const state of [...live]) flushCollaboration(state);
  if (anyUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = UNLOAD_MESSAGE;
    return UNLOAD_MESSAGE;
  }
  return undefined;
}

let unloadGuardInstalled = false;

/** Installs the beforeunload handler while a collaboration lives or a notice holds text. */
function refreshUnloadGuard() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const want = live.size > 0 || hasUnsavedNoticeText();
  if (want === unloadGuardInstalled) return;
  if (want) {
    unloadGuardInstalled = true;
    window.addEventListener("beforeunload", onBeforeUnload);
  } else if (typeof window.removeEventListener === "function") {
    unloadGuardInstalled = false;
    window.removeEventListener("beforeunload", onBeforeUnload);
  }
}

subscribeCollabNotices(refreshUnloadGuard);

/**
 * A random id (32 hex digits). Not crypto.randomUUID, which is missing on
 * plain-http pages such as the dev server opened by its LAN address.
 */
function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function setupCollaboration(
  projectId: string,
  filePath: string,
  initialContent: string,
  onRemoteUpdate: (content: string) => void,
  onConnectionChange: (connected: boolean, peerCount: number) => void,
  onPresenceChange?: (users: PresenceUser[]) => void,
  shareToken?: string,
  /**
   * The server closed the document for being too large (code 1009); no
   * retry. `reason` is the server's close reason, which may be empty.
   */
  onTooLarge?: (reason: string) => void,
  /**
   * The text changed under this tab while it was away: the file changed
   * elsewhere and this tab had nothing unsaved, or edits made elsewhere were
   * merged with this tab's on reconnect. The editor binding (editor-binding.ts)
   * already shows the new text; the UI uses this to drop a pending HTTP save.
   */
  onReplaced?: (content: string) => void,
  /**
   * This tab's restore replaced text it had never seen (another writer's
   * change, a GitHub pull, an upload). The server keeps the replaced text in
   * the project's History.
   */
  onRestoredOver?: () => void,
  /**
   * The server refused this tab's large local change as too costly
   * MAX_COST_REFUSALS times in a row (close 1013), so the tab stopped
   * reconnecting. `text` is the tab's current text, to offer for download.
   * HTTP autosave stays off (collaborationSaves stays true).
   */
  onTooLargeToMerge?: (text: string) => void,
): CollabState {
  const key = `${projectId}\n${filePath}\n${shareToken ?? ""}`;
  const newUi: Ui = {
    onRemoteUpdate,
    onConnectionChange,
    onPresenceChange,
    onTooLarge,
    onTooLargeToMerge,
    onReplaced,
    onRestoredOver,
  };
  const existing = draining.get(key);
  if (existing) {
    // The same file is open again: take over the collaboration that still
    // holds its unsaved edits instead of starting a second one.
    draining.delete(key);
    controls.get(existing)!.attach(newUi, initialContent);
    return existing;
  }
  const ui: Ui = { ...newUi };
  // Bumped on every attach and detach, so a late attach callback can tell
  // whether it still belongs to the current UI.
  let attachGen = 0;
  const firstDoc = new Y.Doc();
  // Set by destroy(): a destroyed collaboration never reconnects or calls
  // back, or a late sync could push this file's text into another file.
  let destroyed = false;
  // Closed with 1008 or 1009: never reconnects.
  let stopped = false;
  // Stopped by repeated cost refusals: HTTP autosave stays off, since a
  // whole-file save of this tab's text could overwrite others' newer edits.
  let costStopped = false;
  // Consecutive closes (1013) with a large local send unacknowledged.
  let costRefusals = 0;
  // The seq of the largest-seq large local update sent on the current
  // socket, 0 if none.
  let largeSentSeq = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Closes since the last healthy state (a sync handled with nothing to
  // restore, or a restore accepted); each one doubles the reconnect delay.
  let closesInARow = 0;
  // Debounced send of local changes (see applyLocalChange).
  let sendTimer: ReturnType<typeof setTimeout> | null = null;
  // Whether a sync has been handled. Only the first sync is merged without
  // a matching lineage: a server that sends none must not be merged into on
  // a reconnect, or the text doubles.
  let hasSynced = false;
  // D-320: when this collaboration was set up (see PRESYNC_OWN_MS).
  const createdAt = Date.now();
  // Called after each handled sync (see textSource); cleared on destroy.
  const syncListeners = new Set<() => void>();
  // The id of the server's in-memory document this tab last synced with;
  // null before the first sync, or from a server that sends none. A sync
  // with another id comes from a document rebuilt from disk, which shares no
  // Yjs history with this tab's.
  let lineage: string | null = null;
  // The server's hash of the file's text as this tab last knew it on disk
  // (`diskHash`); null if unknown or not on disk. Sent with a restore as
  // `ref`, so the server can tell whether the restore replaces text this tab
  // never saw. Not updated by a sync this tab restores over, nor while a
  // restore awaits its answer: the restore is judged against the disk the
  // tab knew before.
  let diskRef: string | null = null;
  // D-321: when diskRef was last set to a string.
  let diskRefAt = 0;
  // Local changes so far, and the most of them the server has said are on
  // disk. This tab has unsaved edits exactly when localSeq > confirmedSeq;
  // unlike a Yjs state vector, this also counts deletions.
  let localSeq = 0;
  let confirmedSeq = 0;
  // Names this collaboration to the server across reconnects, so a sync can
  // report saves whose `saved` message was lost with a closed socket.
  const session = randomId();
  // The socket whose sync has been applied. Nothing is sent on a socket
  // before its sync: the old document's state sent into a rebuilt one would
  // double the text there.
  let syncedWs: WebSocket | null = null;
  // This tab's text was written over a rebuilt document and sent as a
  // restore, which the server applies only onto the state it was built on.
  // Until the answer (`restored`, or a new sync if refused), nothing else is
  // sent, and the server's edits wait in heldUpdates. Kept across a
  // reconnect: the server may or may not have applied it.
  let restorePending = false;
  let restoreSeq = 0;
  // The most of localSeq passed to the current socket.
  let deliveredSeq = 0;
  // D-203: whether the synced socket's server sends `applied`, and the highest
  // seq it has reported on that socket.
  let serverAcksApplied = false;
  let appliedSeq = 0;
  let coRestoredNotice: number | null = null;
  let heldCoRestore = false;
  // Bumped on every release and attach, so an older drain loop stops.
  let drainGen = 0;
  const heldUpdates: Uint8Array[] = [];
  // Gives up on a restore with no answer (RESTORE_TIMEOUT_MS); armed once the
  // restore has left the socket's buffer (restorePoll watches for that).
  let restoreTimer: ReturnType<typeof setTimeout> | null = null;
  let restorePoll: ReturnType<typeof setInterval> | null = null;
  // Restores refused in a row on the current socket (MAX_REFUSALS).
  let refusals = 0;
  // False when the server ignores this socket's updates (a read-only link).
  let canWrite = true;
  // Whether the UI callbacks are installed (false from detach to attach).
  let attached = true;
  // The notices this collaboration owns (D-201 rows 6 and 7).
  let saveFailedNotice: number | null = null;
  let pendingNotice: number | null = null;
  // The last presence list, replayed to a new UI on attach.
  let lastPresence: PresenceUser[] = [];
  // The recovery request awaiting its reply, if any.
  let recoveryPending: {
    at: number;
    resolve: (r: RecoveryReply) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  // whenSaved calls still waiting for the server to save local changes up
  // to `seq`.
  const saveWaiters: SaveWaiter[] = [];

  const state: CollabState = {
    doc: firstDoc,
    ytext: firstDoc.getText("content"),
    ws: null,
    connected: false,
    peerCount: 0,
    destroy: () => {
      if (destroyed) return;
      // A keystroke just before a file switch is still in the debounce;
      // it goes out ahead of the close.
      flushSend();
      destroyed = true;
      syncListeners.clear();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      clearRestoreTimer();
      if (state.ws) {
        state.ws.close();
        state.ws = null;
      }
      state.doc.destroy();
      live.delete(state);
      settleSaveWaiters();
      settleRecovery({ error: "offline" });
      clearPendingNotice();
      if (saveFailedNotice !== null) {
        const id = saveFailedNotice;
        saveFailedNotice = null;
        removeNotices((n) => n.id === id);
      }
      refreshUnloadGuard();
    },
  };
  live.add(state);
  refreshUnloadGuard();

  /** Posts a notice for this collaboration's file. */
  function post(
    kind: Parameters<typeof postNotice>[0]["kind"],
    reason: string,
    text: string | null,
    recoveryAt: number | null = null,
  ) {
    return postNotice({
      kind,
      projectId,
      filePath,
      shareToken: shareToken ?? null,
      reason,
      text,
      recoveryAt,
    });
  }

  /** The tab's text if it holds edits the server may lack, else null. */
  function unsavedText(): string | null {
    return canWrite && hasSynced && localSeq > confirmedSeq ? state.ytext.toString() : null;
  }

  /** D-204: another session restored over text this tab may have had. */
  function postCoRestored() {
    if (!attached) return;
    if (coRestoredNotice !== null) {
      const id = coRestoredNotice;
      if (getCollabNotices().some((n) => n.id === id)) return;
    }
    coRestoredNotice = post("coRestored", "", null).id;
  }

  function needsSaveNow(): boolean {
    return hasSynced && canWrite && !stopped && !destroyed && localSeq > confirmedSeq;
  }

  function clearPendingNotice() {
    if (pendingNotice === null) return;
    const id = pendingNotice;
    pendingNotice = null;
    removeNotices((n) => n.id === id);
  }

  /** Resolves the pending recovery request, if any. */
  function settleRecovery(reply: RecoveryReply) {
    if (!recoveryPending) return;
    const pending = recoveryPending;
    recoveryPending = null;
    clearTimeout(pending.timer);
    pending.resolve(reply);
  }

  /**
   * Sends `update` on `ws`, tagged with the local changes it includes; with
   * `base` (the state vector it was built on), as a restore, which also
   * carries `ref` (see diskRef) if known. Returns the message's length.
   */
  function sendUpdate(ws: WebSocket, update: Uint8Array, base?: Uint8Array): number {
    const message = JSON.stringify({
      type: "update",
      data: Array.from(update),
      seq: localSeq,
      ...(base ? { base: Array.from(base) } : {}),
      ...(base && diskRef !== null ? { ref: diskRef } : {}),
    });
    ws.send(message);
    if (!base) deliveredSeq = Math.max(deliveredSeq, localSeq);
    if (message.length >= LARGE_LOCAL_SEND_BYTES) largeSentSeq = Math.max(largeSentSeq, localSeq);
    return message.length;
  }

  /**
   * Sends this tab's state on the current socket. Not yet synced, offline,
   * or a restore awaits its answer: nothing is sent, and the next sync (or
   * `restored`) sends what the server lacks.
   */
  function sendNow() {
    const ws = state.ws;
    if (ws && ws === syncedWs && canWrite && !restorePending && ws.readyState === WebSocket.OPEN) {
      const send = perf?.begin("tp:yjs-send");
      const update = Y.encodeStateAsUpdate(state.doc);
      const bytes = sendUpdate(ws, update);
      send?.end({ bytes, updateBytes: update.length });
    }
  }

  // Debounce: batch rapid keystrokes into one WebSocket send. The document
  // and socket are read when it fires, as a sync may replace either first.
  function scheduleSend() {
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      sendNow();
    }, 50);
  }

  /** Sends a change still waiting for the debounce now. */
  function flushSend() {
    if (!sendTimer) return;
    clearTimeout(sendTimer);
    sendTimer = null;
    sendNow();
  }

  /** The large send, if any, is acknowledged up to `seq`: a healthy outcome. */
  function largeSendAcked(seq: number) {
    if (largeSentSeq > 0 && seq >= largeSentSeq) {
      largeSentSeq = 0;
      costRefusals = 0;
    }
  }

  function clearRestoreTimer() {
    if (restorePoll) {
      clearInterval(restorePoll);
      restorePoll = null;
    }
    if (restoreTimer) {
      clearTimeout(restoreTimer);
      restoreTimer = null;
    }
  }

  /**
   * Resolves the whenSaved calls that are decided: true once the server has
   * saved their changes, false once the collaboration has stopped.
   */
  function settleSaveWaiters() {
    for (const waiter of [...saveWaiters]) {
      if (confirmedSeq >= waiter.seq) finishSaveWaiter(waiter, true);
      else if (destroyed || stopped) finishSaveWaiter(waiter, false);
    }
  }

  function finishSaveWaiter(waiter: SaveWaiter, saved: boolean) {
    const i = saveWaiters.indexOf(waiter);
    if (i === -1) return;
    saveWaiters.splice(i, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(saved);
  }

  controls.set(state, {
    synced: () => hasSynced && !destroyed,
    onSync(listener) {
      if (destroyed) return () => {};
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    },
    saves: () => hasSynced && (!stopped || costStopped) && !destroyed,
    diskHash: () => (diskRef !== null ? { hash: diskRef, at: diskRefAt } : null),
    owns: () =>
      (!stopped || costStopped) && !destroyed && (hasSynced || Date.now() - createdAt < PRESYNC_OWN_MS),
    unsaved: () =>
      serverAcksApplied && state.ws !== null && state.ws === syncedWs
        ? hasSynced &&
          canWrite &&
          !stopped &&
          !destroyed &&
          localSeq > Math.max(confirmedSeq, appliedSeq)
        : hasSynced &&
      canWrite &&
      !stopped &&
      !destroyed &&
      localSeq > confirmedSeq &&
      !(
        state.ws !== null &&
        state.ws === syncedWs &&
        state.ws.readyState === WebSocket.OPEN &&
        !restorePending &&
        localSeq <= deliveredSeq &&
        state.ws.bufferedAmount === 0
      ),
    needsSave: () => hasSynced && canWrite && !stopped && !destroyed && localSeq > confirmedSeq,
    projectId,
    filePath,
    nextDrainGen: () => ++drainGen,
    drainGen: () => drainGen,
    isDestroyed: () => destroyed,
    key,
    recovery(op, at) {
      if (recoveryPending) return Promise.resolve({ error: "busy" });
      const ws = state.ws;
      if (!ws || ws !== syncedWs || ws.readyState !== WebSocket.OPEN) {
        return Promise.resolve({ error: "offline" });
      }
      return new Promise<RecoveryReply>((resolve) => {
        recoveryPending = {
          at,
          resolve,
          timer: setTimeout(() => settleRecovery({ error: "offline" }), RECOVERY_TIMEOUT_MS),
        };
        ws.send(JSON.stringify({ type: "recovery", op, at }));
      });
    },
    detach() {
      attached = false;
      attachGen++;
      ui.onRemoteUpdate = () => {};
      ui.onConnectionChange = () => {};
      ui.onPresenceChange = undefined;
      ui.onTooLarge = undefined;
      ui.onTooLargeToMerge = undefined;
      ui.onReplaced = undefined;
      ui.onRestoredOver = undefined;
    },
    attach(newUi, initialContent) {
      attached = true;
      Object.assign(ui, newUi);
      drainGen++;
      const gen = ++attachGen;
      clearPendingNotice();
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        closesInARow = 0;
        if (!destroyed && !state.ws) connect();
      }
      // After the caller has stored the returned state.
      setTimeout(() => {
        if (destroyed || gen !== attachGen) return;
        ui.onConnectionChange(state.connected, state.peerCount);
        ui.onPresenceChange?.(lastPresence);
        const text = state.ytext.toString();
        if (text !== initialContent) ui.onReplaced?.(text);
        ui.onRemoteUpdate(text);
      }, 0);
    },
    flush: flushSend,
    whenSaved(timeoutMs) {
      flushSend();
      const seq = localSeq;
      if (confirmedSeq >= seq) return Promise.resolve(true);
      if (destroyed || stopped) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const waiter: SaveWaiter = {
          seq,
          resolve,
          timer: setTimeout(() => finishSaveWaiter(waiter, false), timeoutMs),
        };
        saveWaiters.push(waiter);
      });
    },
  });

  // Every local write counts (the editor binding, undo and redo,
  // applyLocalChange); remote ones (applied with tr.local false) do not.
  function trackLocalChanges(doc: Y.Doc) {
    doc.on("update", (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, tr: Y.Transaction) => {
      if (destroyed || !tr.local) return;
      localSeq++;
      scheduleSend();
    });
  }
  trackLocalChanges(firstDoc);

  /**
   * Replaces the document with one built from the server's `update`, which
   * may share no history with this tab's: merging the two could keep both
   * copies of the text. If this tab has unsaved edits, or the file is gone
   * from disk (`missing`) and this tab has text, its text wins: it is written
   * into the new document, to be sent as a restore (`restore`). Otherwise the
   * server's text wins, and is returned in `replacedWith` if it differs from
   * this tab's.
   */
  function rebuildFrom(
    update: Uint8Array,
    missing: boolean,
  ): { restore: boolean; replacedWith: string | null } {
    const oldDoc = state.doc;
    const tabText = state.ytext.toString();
    const doc = new Y.Doc();
    // Every update that came from the server is applied with REMOTE_ORIGIN.
    Y.applyUpdate(doc, update, REMOTE_ORIGIN);
    const ytext = doc.getText("content");
    const serverText = ytext.toString();
    const unsaved = localSeq > confirmedSeq;
    // A file deleted or renamed elsewhere comes back with this tab's text,
    // rather than the editor emptying.
    const restore = canWrite && (unsaved || (missing && tabText !== ""));

    if (restore && tabText !== serverText) {
      doc.transact(() => replaceText(ytext, serverText, tabText));
      // No common history to merge with: whatever changed on the server's
      // side since this tab's last save is overwritten.
      console.warn(
        unsaved
          ? `The server's copy of ${filePath} was rebuilt while this tab had unsaved edits; this tab's text replaced it.`
          : `${filePath} is no longer on the server; this tab's text brings it back.`
      );
    }

    trackLocalChanges(doc);
    state.doc = doc;
    state.ytext = ytext;
    oldDoc.destroy();

    return { restore, replacedWith: !restore && tabText !== serverText ? serverText : null };
  }

  // No token needed in URL — the httpOnly auth cookie is automatically
  // sent with the WebSocket upgrade request by the browser.
  // Anonymous share-link sessions append shareToken=... so the server
  // can grant permission based on the link.
  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const baseUrl = `${wsProtocol}//${window.location.host}/ws/yjs/${projectId}/${encodeURIComponent(filePath)}`;
  const query = `v=${PROTOCOL_VERSION}&session=${session}`;
  const wsUrl = shareToken
    ? `${baseUrl}?${query}&shareToken=${encodeURIComponent(shareToken)}`
    : `${baseUrl}?${query}`;

  function connect() {
    if (destroyed) return;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    largeSentSeq = 0;
    perf?.mark("tp:ws-connect", { path: filePath });
    // From this socket's creation to its first sync (ended in onmessage).
    let firstSyncSpan = perf?.begin("tp:yjs-first-sync");

    ws.onopen = () => {
      if (destroyed) return;
      perf?.mark("tp:ws-open");
      state.connected = true;
      ui.onConnectionChange(true, state.peerCount);
    };

    ws.onmessage = (event) => {
      if (destroyed) return;
      const sync = perf?.begin("tp:yjs-sync");
      try {
        const msg = JSON.parse(event.data);

        if (msg.type === "sync") {
          const update = new Uint8Array(msg.data);
          // A second sync on this socket while a restore awaits its answer:
          // the server refused the restore (its document had moved on).
          const refused = restorePending && ws === syncedWs;
          clearRestoreTimer();
          refusals = refused ? refusals + 1 : 0;
          if (refusals >= MAX_REFUSALS) {
            // Others keep changing the document before a restore gets
            // there. Stop asking on this socket; a new one tries again
            // after the reconnect delay, which grows with each such close.
            sync?.end();
            ws.close(CLOSE_RESTORE_REFUSED, "restore refused repeatedly");
            return;
          }
          // This session's changes the server wrote to disk at some point,
          // perhaps acknowledged to a socket that closed first. True whatever
          // the lineage: a rebuilt document is built from the disk.
          if (typeof msg.savedSeq === "number") {
            confirmedSeq = Math.max(confirmedSeq, msg.savedSeq);
          }
          // A writer downgraded to read-only with edits the server lacks:
          // capture its text before the sync is merged or rebuilt from.
          const wasWriter = canWrite;
          const readOnlyText =
            hasSynced && wasWriter && msg.readOnly === true && localSeq > confirmedSeq
              ? state.ytext.toString()
              : null;
          canWrite = msg.readOnly !== true;
          const syncLineage: string | null = typeof msg.lineage === "string" ? msg.lineage : null;
          const firstSync = !hasSynced;
          // Merge only into the server document this tab last synced with
          // (never into one with no lineage, after the first sync), and not
          // while it may or may not hold a restore of this tab's text (a
          // refused restore's new sync, or a reconnect before the answer):
          // the histories might not match.
          const merge =
            !restorePending && (firstSync || (syncLineage !== null && syncLineage === lineage));
          restorePending = false;
          heldUpdates.length = 0;
          let restore = false;
          let replacedWith: string | null = null;
          if (merge) {
            const before = state.ytext.toString();
            // Yjs integrates the update before calling observers and rethrows their errors afterwards, so the handling below must still run.
            try {
              Y.applyUpdate(state.doc, update, REMOTE_ORIGIN);
            } catch (e) {
              // A malformed update throws before integrating anything; that
              // must not count as a handled sync. Rethrow unless the doc now
              // covers everything the update carried.
              const have = Y.decodeStateVector(Y.encodeStateVector(state.doc));
              const need = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));
              for (const [client, clock] of need) if ((have.get(client) ?? 0) < clock) throw e;
              console.error(e);
            }
            const merged = state.ytext.toString();
            // Edits made elsewhere while this tab was away. The merge keeps
            // this tab's own, so the editor can take the result.
            if (!firstSync && merged !== before) replacedWith = merged;
          } else {
            ({ restore, replacedWith } = rebuildFrom(update, msg.missing === true));
          }
          // The tab now holds the server's text, whose disk state it knows;
          // a restore keeps the old diskRef, to be judged against.
          if (!restore) {
            diskRef = typeof msg.diskHash === "string" ? msg.diskHash : null;
            if (diskRef !== null) diskRefAt = Date.now();
          }
          hasSynced = true;
          lineage = syncLineage;
          syncedWs = ws;
          serverAcksApplied = msg.ackApplied === true;
          appliedSeq = 0;
          // The editor binding (editor-binding.ts) rebinds to a new Y.Text, or
          // writes typing from before the first sync into it; anything it
          // writes is sent below.
          for (const listener of [...syncListeners]) {
            try {
              listener();
            } catch (e) {
              console.error(e);
            }
          }

          // Send what the server lacks: edits made while offline, or (after
          // a rebuild) this tab's text, as a restore. A restore is sent even
          // if the texts match, so that its seq is acknowledged.
          if (restore) {
            restorePending = true;
            restoreSeq = localSeq;
          } else {
            closesInARow = 0;
            clearPendingNotice();
            // Healthy sync with nothing to send.
            if (localSeq <= confirmedSeq) costRefusals = 0;
          }
          if (readOnlyText !== null) post("readOnly", "", readOnlyText);
          if (attached && Array.isArray(msg.recovery)) {
            for (const at of msg.recovery) {
              if (typeof at !== "number" || !Number.isFinite(at)) continue;
              const seenKey = `${key}\n${at}`;
              if (seenRecovery.has(seenKey)) continue;
              seenRecovery.add(seenKey);
              post("recovery", "", null, at);
            }
          }
          if (
            (restore || localSeq > confirmedSeq) &&
            canWrite &&
            ws.readyState === WebSocket.OPEN
          ) {
            if (sendTimer) {
              clearTimeout(sendTimer);
              sendTimer = null;
            }
            const serverState = Y.encodeStateVectorFromUpdate(update);
            const diff = Y.encodeStateAsUpdate(state.doc, serverState);
            sendUpdate(ws, diff, restore ? serverState : undefined);
            if (restore) {
              // An answer that never comes (lost, or a server-side error)
              // would leave the tab holding everything back for good.
              // The timeout starts once the restore has left: a large one on
              // a slow uplink can take longer than the timeout to upload.
              const pollStart = Date.now();
              restorePoll = setInterval(() => {
                if (!restorePending || state.ws !== ws || destroyed) {
                  clearRestoreTimer();
                  return;
                }
                if (ws.bufferedAmount !== 0 && Date.now() - pollStart < RESTORE_UPLOAD_MAX_MS) return;
                clearInterval(restorePoll!);
                restorePoll = null;
                restoreTimer = setTimeout(() => {
                  restoreTimer = null;
                  if (restorePending && state.ws === ws) {
                    ws.close(CLOSE_RESTORE_TIMED_OUT, "restore timed out");
                  }
                }, RESTORE_TIMEOUT_MS);
              }, RESTORE_SEND_POLL_MS);
            }
          }
          settleSaveWaiters();
          if (replacedWith !== null) ui.onReplaced?.(replacedWith);
          ui.onRemoteUpdate(state.ytext.toString());
          // The sync is handled, merged or rebuilt from; the span includes
          // the send of what the server lacked.
          if (sync) {
            sync.end({ bytes: event.data.length, first: !!firstSyncSpan });
            firstSyncSpan?.end();
            firstSyncSpan = undefined;
          }
          // A detached collaboration that lost write access has nothing
          // more to do: its text is in the notice.
          if (readOnlyText !== null && !attached) {
            if (draining.get(key) === state) draining.delete(key);
            state.destroy();
          }
        } else if (msg.type === "update") {
          const update = new Uint8Array(msg.data);
          if (restorePending) {
            // If the restore is refused, the new sync includes this. If it
            // is applied, this came first and added nothing (or the restore
            // would have been refused), so it applies after (`restored`).
            heldUpdates.push(update);
            if (msg.restore === true && msg.replaced === true) heldCoRestore = true;
          } else {
            try {
              Y.applyUpdate(state.doc, update, REMOTE_ORIGIN);
            } catch (e) {
              console.error(e);
            }
            ui.onRemoteUpdate(state.ytext.toString());
            if (msg.restore === true && msg.replaced === true) postCoRestored();
          }
        } else if (msg.type === "applied") {
          if (ws === syncedWs && typeof msg.seq === "number") {
            appliedSeq = Math.max(appliedSeq, msg.seq);
          }
        } else if (msg.type === "restored") {
          // The server applied the restore. Edits made since it was sent
          // were held back; send them now.
          clearRestoreTimer();
          restorePending = false;
          deliveredSeq = Math.max(deliveredSeq, restoreSeq);
          largeSendAcked(restoreSeq);
          refusals = 0;
          closesInARow = 0;
          clearPendingNotice();
          for (const update of heldUpdates.splice(0)) {
            try {
              Y.applyUpdate(state.doc, update, REMOTE_ORIGIN);
            } catch (e) {
              console.error(e);
            }
          }
          if (localSeq > restoreSeq) scheduleSend();
          ui.onRemoteUpdate(state.ytext.toString());
          if (heldCoRestore) postCoRestored();
          heldCoRestore = false;
          // It overwrote text this tab had not seen; the server put that
          // text in History.
          if (msg.replaced === true) {
            if (attached) ui.onRestoredOver?.();
            else post("restoredOver", "", null);
          }
        } else if (msg.type === "saved") {
          // The server wrote the document to disk (`diskHash`), with this
          // tab's changes up to msg.seq if it has any.
          if (typeof msg.lineage === "string" && msg.lineage === lineage) {
            if (typeof msg.seq === "number") {
              confirmedSeq = Math.max(confirmedSeq, msg.seq);
              perf?.mark("tp:yjs-saved", { seq: msg.seq, localSeq });
              largeSendAcked(msg.seq);
            }
            // While a restore awaits its answer this tab holds its own
            // text, not what was written.
            if (!restorePending && typeof msg.diskHash === "string") {
              diskRef = msg.diskHash;
              diskRefAt = Date.now();
            }
            if (saveFailedNotice !== null) {
              const id = saveFailedNotice;
              saveFailedNotice = null;
              removeNotices((n) => n.id === id);
            }
            settleSaveWaiters();
          }
        } else if (msg.type === "presence") {
          // Project-level presence: array of connected users
          const users: PresenceUser[] = msg.users ?? [];
          state.peerCount = users.length;
          lastPresence = users;
          ui.onConnectionChange(state.connected, users.length);
          ui.onPresenceChange?.(users);
        } else if (msg.type === "recovery") {
          if (recoveryPending && msg.at === recoveryPending.at) {
            if (typeof msg.text === "string") settleRecovery({ text: msg.text });
            else if (msg.gone === true) settleRecovery({ gone: true });
            else if (typeof msg.error === "string") settleRecovery({ error: String(msg.error) });
          }
        }
      } catch (e) {
        console.error(e);
        // Ignore malformed messages
      }
    };

    ws.onclose = (event) => {
      deliveredSeq = confirmedSeq;
      serverAcksApplied = false;
      heldCoRestore = false;
      // A 1013 refusing this tab's own frame as too costly, with a large
      // local send unacknowledged (D-120, D-133).
      const costRefusal =
        event.code === 1013 &&
        COST_REFUSAL_REASONS.has(event.reason) &&
        largeSentSeq > confirmedSeq;
      largeSentSeq = 0;
      if (destroyed) return;
      // Captured before anything is torn down.
      const closeText = unsavedText();
      clearRestoreTimer();
      settleRecovery({ error: "offline" });
      state.connected = false;
      state.ws = null;
      syncedWs = null;
      heldUpdates.length = 0;
      lastPresence = [];
      ui.onConnectionChange(false, 0);
      ui.onPresenceChange?.([]);

      // 1008 (policy violation) = server refused access, or this page runs
      // an older client than the server's; retrying won't help.
      if (event.code === 1008) {
        stopped = true;
        post("stopped", event.reason, closeText);
        settleSaveWaiters();
        return;
      }
      // 1009 (message too big) = the document is over the size limit; a
      // reconnect would be closed again.
      if (event.code === 1009) {
        stopped = true;
        settleSaveWaiters();
        if (attached) ui.onTooLarge?.(event.reason);
        else post("tooLarge", event.reason, closeText);
        return;
      }

      if (costRefusal) {
        costRefusals++;
        if (costRefusals >= MAX_COST_REFUSALS) {
          stopped = true;
          costStopped = true;
          settleSaveWaiters();
          if (attached) ui.onTooLargeToMerge?.(state.ytext.toString());
          else post("tooLargeToMerge", "", state.ytext.toString());
          return;
        }
      }

      // 1011: the server failed to save. One notice per collaboration.
      if (event.code === 1011) {
        if (saveFailedNotice === null) saveFailedNotice = post("saveFailed", event.reason, null).id;
        else updateNotice(saveFailedNotice, { reason: event.reason });
      }

      // Any other close reconnects: a drop, a restart, 1011 (a failed
      // save), 1013 (try again later: too many refused restores, or replies
      // piling up unread), or this client's own 4000/4001. The delay doubles
      // with each close until the tab is healthy again.
      const delay =
        Math.min(MAX_RECONNECT_MS, RECONNECT_MS * 2 ** closesInARow) * (0.8 + Math.random() * 0.4);
      closesInARow++;
      if (!attached && needsSaveNow() && closesInARow >= 2 && pendingNotice === null) {
        pendingNotice = post("pending", "", null).id;
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!destroyed && !state.ws) connect();
      }, delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  // Don't initialize ytext here — the server's sync message will provide
  // the authoritative content. If we also insert here, Yjs would merge
  // the two independent insertions and double the content.

  connect();

  return state;
}

/**
 * Edits `ytext`, whose text is `from`, into `to` with at most one delete and
 * one insert: the common prefix and suffix are kept. Neither boundary splits
 * a UTF-16 surrogate pair, which Yjs would encode as two broken characters.
 */
function replaceText(ytext: Y.Text, from: string, to: string) {
  const max = Math.min(from.length, to.length);
  let start = 0;
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(from.charCodeAt(start - 1))) start--;
  let end = 0;
  while (
    end < max - start &&
    from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)
  ) {
    end++;
  }
  if (end > 0 && isLowSurrogate(from.charCodeAt(from.length - end))) end--;

  const deleteLen = from.length - start - end;
  if (deleteLen > 0) ytext.delete(start, deleteLen);
  const insertText = to.slice(start, to.length - end);
  if (insertText.length > 0) ytext.insert(start, insertText);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Apply local changes using CodeMirror's ChangeSet for minimal CRDT diffs.
 * Instead of delete-all/insert-all, we apply only the changed ranges.
 * It only writes: the collaboration counts and sends the change (debounced,
 * 50ms, so rapid keystrokes batch into one update) from the doc's update
 * event.
 */
export function applyLocalChange(
  state: CollabState,
  changes: ChangeSet
) {
  const { doc, ytext } = state;

  const apply = perf?.begin("tp:yjs-local-apply");
  doc.transact(() => {
    let offset = 0;
    changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const deleteLen = toA - fromA;
      const adjustedPos = fromA + offset;

      if (deleteLen > 0) {
        ytext.delete(adjustedPos, deleteLen);
      }
      const insertText = inserted.toString();
      if (insertText.length > 0) {
        ytext.insert(adjustedPos, insertText);
      }

      offset += insertText.length - deleteLen;
    });
  });
  apply?.end();
}
