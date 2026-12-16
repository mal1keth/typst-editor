import * as Y from "yjs";
import type { ChangeSet } from "@codemirror/state";
import { perf } from "@/lib/perf";
import {
  controls,
  installUnloadGuard,
  register,
  takeDraining,
  unregisterLive,
  type CollabState,
  type PresenceUser,
  type SaveWaiter,
  type Ui,
} from "./registry";
import { decodeServerMessage, encodeUpdate, frameSize, socketQuery } from "./wire";
import { randomId, replaceText } from "./text";

export {
  anyUnsavedChanges,
  collaborationSaves,
  discardCollaborations,
  flushCollaboration,
  hasUnsavedChanges,
  releaseCollaboration,
  textSource,
  whenProjectSaved,
  whenSaved,
} from "./registry";
export type { CollabState, PresenceUser } from "./registry";

/**
 * Delay before the first reconnect after a close. Doubled after each close
 * that did not get back to a healthy state (see closesInARow), up to
 * MAX_RECONNECT_MS, with ±20 % jitter so tabs dropped together do not all
 * come back at once.
 */
const RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 30_000;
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
/** A diff sync arrived that this tab cannot merge; the next connect asks for a full one. */
const CLOSE_NEED_FULL_SYNC = 4002;
/** How often to check whether a sent restore has left the socket's buffer. */
const RESTORE_SEND_POLL_MS = 250;
// A half-open connection never drains its buffer, so stop waiting for it.
const RESTORE_UPLOAD_MAX_MS = 60_000;

/**
 * Origin of this tab's own edits (applyLocalChange). Every local transaction
 * is sent and counted whatever its origin, except RESTORE_ORIGIN; nothing
 * applied from the server is sent, and neither is a local write tagged
 * REMOTE_ORIGIN.
 */
export const LOCAL_ORIGIN = { origin: "local" };
/**
 * Origin of everything applied from the server or rebuilt from it, so no
 * Y.UndoManager (whose default tracked origin is null) mistakes them for this
 * tab's edits.
 */
export const REMOTE_ORIGIN = { origin: "remote" };
/** This tab's text written over a rebuilt document; sent only inside the restore. */
export const RESTORE_ORIGIN = { origin: "restore" };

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
): CollabState {
  const key = `${projectId}\n${filePath}\n${shareToken ?? ""}`;
  const newUi: Ui = {
    onRemoteUpdate,
    onConnectionChange,
    onPresenceChange,
    onTooLarge,
    onReplaced,
    onRestoredOver,
  };
  installUnloadGuard();
  const existing = takeDraining(key);
  if (existing) {
    // The same file is open again: take over the collaboration that still
    // holds its unsaved edits instead of starting a second one.
    controls.get(existing)!.attach(newUi, initialContent);
    return existing;
  }
  const ui: Ui = { ...newUi };
  // Bumped on every attach and detach, so a late attach callback can tell
  // whether it still belongs to the current UI.
  let attachGen = 0;
  const firstDoc = new Y.Doc();
  // Updates not applied from the server since the latest of (a handled sync,
  // a send); sent merged.
  const queue: Uint8Array[] = [];
  // Every local write is queued and counted once, whatever its origin (the
  // editor binding, undo and redo, applyLocalChange), except RESTORE_ORIGIN
  // (sent only inside the restore). Updates applied from the server
  // (tr.local false, or REMOTE_ORIGIN) are not.
  const onDocUpdate = (u: Uint8Array, origin: unknown, _doc: Y.Doc, tr: Y.Transaction) => {
    if (destroyed || !tr.local || origin === REMOTE_ORIGIN || origin === RESTORE_ORIGIN) return;
    queue.push(u);
    localSeq++;
    scheduleSend();
  };
  firstDoc.on("update", onDocUpdate);
  // Set by destroy(): a destroyed collaboration never reconnects or calls
  // back, or a late sync could push this file's text into another file.
  let destroyed = false;
  // Closed with 1008 or 1009: never reconnects.
  let stopped = false;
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
  // True while the sync handler runs its listeners and what follows: sendNow
  // keeps the queue, so nothing goes out ahead of the restore.
  let handlingSync = false;
  let restoreSeq = 0;
  // The most of localSeq passed to the current socket.
  let deliveredSeq = 0;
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
      state.doc.off("update", onDocUpdate);
      state.doc.destroy();
      unregisterLive(state);
      settleSaveWaiters();
    },
  };

  /**
   * Sends `update` on `ws`, tagged with the local changes it includes; with
   * `base` (the state vector it was built on), as a restore, which also
   * carries `ref` (see diskRef) if known. Returns the message's length.
   */
  function sendUpdate(ws: WebSocket, update: Uint8Array, base?: Uint8Array): number {
    const message = encodeUpdate({
      data: update,
      seq: localSeq,
      base,
      ref: diskRef ?? undefined,
    });
    ws.send(message);
    if (!base) deliveredSeq = Math.max(deliveredSeq, localSeq);
    return message.byteLength;
  }

  /**
   * Sends the queued local changes on the current socket. Not yet synced,
   * offline, or a restore awaits its answer: nothing is sent (the queue is
   * kept), and the next sync (or `restored`) sends what the server lacks.
   */
  function sendNow() {
    if (handlingSync) return;
    const ws = state.ws;
    if (ws && ws === syncedWs && !restorePending && ws.readyState === WebSocket.OPEN) {
      if (queue.length === 0) return;
      const send = perf?.begin("tp:yjs-send");
      const update = Y.mergeUpdates(queue);
      queue.length = 0;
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

  register(state, {
    synced: () => hasSynced && !destroyed,
    onSync(listener) {
      if (destroyed) return () => {};
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    },
    saves: () => hasSynced && !stopped && !destroyed,
    unsaved: () =>
      hasSynced &&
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
    detach() {
      attachGen++;
      ui.onRemoteUpdate = () => {};
      ui.onConnectionChange = () => {};
      ui.onPresenceChange = undefined;
      ui.onTooLarge = undefined;
      ui.onReplaced = undefined;
      ui.onRestoredOver = undefined;
    },
    attach(newUi, initialContent) {
      Object.assign(ui, newUi);
      drainGen++;
      const gen = ++attachGen;
      // After the caller has stored the returned state.
      setTimeout(() => {
        if (destroyed || gen !== attachGen) return;
        ui.onConnectionChange(state.connected, state.peerCount);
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
      doc.transact(() => replaceText(ytext, serverText, tabText), RESTORE_ORIGIN);
      // No common history to merge with: whatever changed on the server's
      // side since this tab's last save is overwritten.
      console.warn(
        unsaved
          ? `The server's copy of ${filePath} was rebuilt while this tab had unsaved edits; this tab's text replaced it.`
          : `${filePath} is no longer on the server; this tab's text brings it back.`
      );
    }

    oldDoc.off("update", onDocUpdate);
    doc.on("update", onDocUpdate);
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
  // Whether the next sync would be merged into this tab's document; false
  // after a diff this tab could not merge (4002), until a full sync is handled.
  let resumeAllowed = true;
  function currentUrl(): string {
    const resume =
      resumeAllowed && hasSynced && lineage !== null && !restorePending
        ? { lineage, sv: Y.encodeStateVector(state.doc) }
        : undefined;
    return `${baseUrl}?${socketQuery(session, shareToken, resume)}`;
  }

  function connect() {
    if (destroyed) return;
    const ws = new WebSocket(currentUrl());
    ws.binaryType = "arraybuffer";
    state.ws = ws;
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
        const msg = decodeServerMessage(event.data);
        if (!msg) return;

        if (msg.type === "sync") {
          const update = msg.data;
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
          if (msg.savedSeq !== undefined) {
            confirmedSeq = Math.max(confirmedSeq, msg.savedSeq);
          }
          canWrite = !msg.readOnly;
          const syncLineage: string | null = msg.lineage;
          const firstSync = !hasSynced;
          // Merge only into the server document this tab last synced with
          // (never into one with no lineage, after the first sync), and not
          // while it may or may not hold a restore of this tab's text (a
          // refused restore's new sync, or a reconnect before the answer):
          // the histories might not match.
          const merge =
            !restorePending && (firstSync || (syncLineage !== null && syncLineage === lineage));
          if (!msg.full && !merge) {
            // A diff only makes sense merged into the document it was built
            // against; ask for a full sync on the next socket.
            resumeAllowed = false;
            sync?.end();
            ws.close(CLOSE_NEED_FULL_SYNC, "need full sync");
            return;
          }
          try {
            resumeAllowed = true;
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
              ({ restore, replacedWith } = rebuildFrom(update, msg.missing));
            }
            // The tab now holds the server's text, whose disk state it knows;
            // a restore keeps the old diskRef, to be judged against.
            if (!restore) diskRef = msg.diskHash;
            hasSynced = true;
            lineage = syncLineage;
            syncedWs = ws;
            // Listener writes and synchronous flushes must not go out before the
            // restore decided below: the send is held until this handler is done.
            handlingSync = true;
            try {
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
              // The diff or restore below carries every local change so far,
              // including this sync's own writes above and the listeners'.
              queue.length = 0;

              // Send what the server lacks: edits made while offline, or (after
              // a rebuild) this tab's text, as a restore. A restore is sent even
              // if the texts match, so that its seq is acknowledged.
              if (restore) {
                restorePending = true;
                restoreSeq = localSeq;
              } else {
                closesInARow = 0;
              }
              if ((restore || localSeq > confirmedSeq) && ws.readyState === WebSocket.OPEN) {
                if (sendTimer) {
                  clearTimeout(sendTimer);
                  sendTimer = null;
                }
                const serverState = msg.stateVector;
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
                sync.end({ bytes: frameSize(event.data), first: !!firstSyncSpan });
                firstSyncSpan?.end();
                firstSyncSpan = undefined;
              }
            } finally {
              handlingSync = false;
              if (queue.length > 0) scheduleSend();
            }
          } catch (e) {
            // Whatever failed, this tab cannot trust what it holds of this
            // sync: close so the next socket asks for a full one, which
            // recomputes the merge or restore from scratch.
            console.error(e);
            if (syncedWs === ws) syncedWs = null;
            resumeAllowed = false;
            sync?.end();
            ws.close(CLOSE_NEED_FULL_SYNC, "sync failed");
          }
        } else if (msg.type === "update") {
          const update = msg.data;
          if (ws !== syncedWs) {
            // Not this tab's synced socket (a sync failed on it, or none has
            // arrived yet): the next sync carries everything.
          } else if (restorePending) {
            // If the restore is refused, the new sync includes this. If it
            // is applied, this came first and added nothing (or the restore
            // would have been refused), so it applies after (`restored`).
            heldUpdates.push(update);
          } else {
            try {
              Y.applyUpdate(state.doc, update, REMOTE_ORIGIN);
            } catch (e) {
              console.error(e);
            }
            ui.onRemoteUpdate(state.ytext.toString());
          }
        } else if (msg.type === "restored") {
          // The server applied the restore. Edits made since it was sent
          // were held back; send them now.
          clearRestoreTimer();
          restorePending = false;
          deliveredSeq = Math.max(deliveredSeq, restoreSeq);
          refusals = 0;
          closesInARow = 0;
          for (const update of heldUpdates.splice(0)) {
            try {
              Y.applyUpdate(state.doc, update, REMOTE_ORIGIN);
            } catch (e) {
              console.error(e);
            }
          }
          if (queue.length > 0) scheduleSend();
          ui.onRemoteUpdate(state.ytext.toString());
          // It overwrote text this tab had not seen; the server put that
          // text in History.
          if (msg.replaced) ui.onRestoredOver?.();
        } else if (msg.type === "saved") {
          // The server wrote the document to disk (`diskHash`), with this
          // tab's changes up to msg.seq if it has any.
          if (msg.lineage !== null && msg.lineage === lineage) {
            if (msg.seq !== undefined) {
              confirmedSeq = Math.max(confirmedSeq, msg.seq);
              perf?.mark("tp:yjs-saved", { seq: msg.seq, localSeq });
            }
            // While a restore awaits its answer this tab holds its own
            // text, not what was written.
            if (!restorePending && msg.diskHash !== null) diskRef = msg.diskHash;
            settleSaveWaiters();
          }
        } else if (msg.type === "presence") {
          // Project-level presence: array of connected users
          const users: PresenceUser[] = msg.users;
          state.peerCount = users.length;
          ui.onConnectionChange(state.connected, users.length);
          ui.onPresenceChange?.(users);
        }
      } catch (e) {
        console.error(e);
        // Ignore malformed messages
      }
    };

    ws.onclose = (event) => {
      deliveredSeq = confirmedSeq;
      if (destroyed) return;
      clearRestoreTimer();
      state.connected = false;
      state.ws = null;
      syncedWs = null;
      heldUpdates.length = 0;
      ui.onConnectionChange(false, 0);
      ui.onPresenceChange?.([]);

      // 1008 (policy violation) = server refused access, or this page runs
      // an older client than the server's; retrying won't help.
      if (event.code === 1008) {
        stopped = true;
        settleSaveWaiters();
        return;
      }
      // 1009 (message too big) = the document is over the size limit; a
      // reconnect would be closed again.
      if (event.code === 1009) {
        stopped = true;
        settleSaveWaiters();
        ui.onTooLarge?.(event.reason);
        return;
      }

      // Any other close reconnects: a drop, a restart, 1011 (a failed
      // save), 1013 (try again later: too many refused restores, or replies
      // piling up unread), or this client's own 4000/4001/4002. The delay doubles
      // with each close until the tab is healthy again.
      const delay =
        Math.min(MAX_RECONNECT_MS, RECONNECT_MS * 2 ** closesInARow) * (0.8 + Math.random() * 0.4);
      closesInARow++;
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
  }, LOCAL_ORIGIN);
  apply?.end();
}
