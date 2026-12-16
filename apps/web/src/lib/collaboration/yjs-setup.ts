import * as Y from "yjs";
import type { ChangeSet } from "@codemirror/state";
import { perf } from "@/lib/perf";

/**
 * The collaboration protocol this client speaks, sent as `?v=` on the socket
 * URL. Must match YJS_PROTOCOL_VERSION in apps/server/src/ws/yjs-server.ts;
 * the server closes a socket with any other version with 1008.
 */
const PROTOCOL_VERSION = "2";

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

/** Called by applyLocalChange after it changed a collaboration's text. */
const localChangeHandlers = new WeakMap<CollabState, () => void>();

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
   * merged with this tab's on reconnect. The editor is not bound to the
   * Y.Text, so it must be reset to `content` or the next keystroke lands in
   * the wrong place.
   */
  onReplaced?: (content: string) => void,
): CollabState {
  const firstDoc = new Y.Doc();
  // Set by destroy(): a destroyed collaboration never reconnects or calls
  // back, or a late sync could push this file's text into another file.
  let destroyed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Debounced send of local changes (see applyLocalChange).
  let sendTimer: ReturnType<typeof setTimeout> | null = null;
  // The id of the server's in-memory document this tab last synced with;
  // null before the first sync. A sync with another id comes from a document
  // rebuilt from disk, which shares no Yjs history with this tab's.
  let lineage: string | null = null;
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
  const heldUpdates: Uint8Array[] = [];
  // False when the server ignores this socket's updates (a read-only link).
  let canWrite = true;

  const state: CollabState = {
    doc: firstDoc,
    ytext: firstDoc.getText("content"),
    ws: null,
    connected: false,
    peerCount: 0,
    destroy: () => {
      destroyed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (sendTimer) {
        clearTimeout(sendTimer);
        sendTimer = null;
      }
      if (state.ws) {
        state.ws.close();
        state.ws = null;
      }
      state.doc.destroy();
    },
  };

  /**
   * Sends `update` on `ws`, tagged with the local changes it includes; with
   * `base` (the state vector it was built on), as a restore. Returns the
   * message's length.
   */
  function sendUpdate(ws: WebSocket, update: Uint8Array, base?: Uint8Array): number {
    const message = JSON.stringify({
      type: "update",
      data: Array.from(update),
      seq: localSeq,
      ...(base ? { base: Array.from(base) } : {}),
    });
    ws.send(message);
    return message.length;
  }

  // Debounce: batch rapid keystrokes into one WebSocket send. The document
  // and socket are read when it fires, as a sync may replace either first.
  function scheduleSend() {
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      const ws = state.ws;
      // Not yet synced, offline, or a restore awaits its answer: sent then.
      if (ws && ws === syncedWs && !restorePending && ws.readyState === WebSocket.OPEN) {
        const send = perf?.begin("tp:yjs-send");
        const update = Y.encodeStateAsUpdate(state.doc);
        const bytes = sendUpdate(ws, update);
        send?.end({ bytes, updateBytes: update.length });
      }
    }, 50);
  }

  localChangeHandlers.set(state, () => {
    localSeq++;
    scheduleSend();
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
    Y.applyUpdate(doc, update);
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
    perf?.mark("tp:ws-connect", { path: filePath });
    // From this socket's creation to its first sync (ended in onmessage).
    let firstSyncSpan = perf?.begin("tp:yjs-first-sync");

    ws.onopen = () => {
      if (destroyed) return;
      perf?.mark("tp:ws-open");
      state.connected = true;
      onConnectionChange(true, state.peerCount);
    };

    ws.onmessage = (event) => {
      if (destroyed) return;
      const sync = perf?.begin("tp:yjs-sync");
      try {
        const msg = JSON.parse(event.data);

        if (msg.type === "sync") {
          const update = new Uint8Array(msg.data);
          // This session's changes the server wrote to disk at some point,
          // perhaps acknowledged to a socket that closed first. True whatever
          // the lineage: a rebuilt document is built from the disk.
          if (typeof msg.savedSeq === "number") {
            confirmedSeq = Math.max(confirmedSeq, msg.savedSeq);
          }
          canWrite = msg.readOnly !== true;
          const syncLineage: string | null = typeof msg.lineage === "string" ? msg.lineage : null;
          const firstSync = lineage === null;
          // Merge only into the server document this tab last synced with,
          // and not while it may or may not hold a restore of this tab's
          // text (a refused restore's new sync, or a reconnect before the
          // answer): the histories might not match.
          const merge = !restorePending && (firstSync || syncLineage === lineage);
          restorePending = false;
          heldUpdates.length = 0;
          let restore = false;
          let replacedWith: string | null = null;
          if (merge) {
            const before = state.ytext.toString();
            Y.applyUpdate(state.doc, update);
            const merged = state.ytext.toString();
            // Edits made elsewhere while this tab was away. The merge keeps
            // this tab's own, so the editor can take the result.
            if (!firstSync && merged !== before) replacedWith = merged;
          } else {
            ({ restore, replacedWith } = rebuildFrom(update, msg.missing === true));
          }
          lineage = syncLineage;
          syncedWs = ws;

          // Send what the server lacks: edits made while offline, or (after
          // a rebuild) this tab's text, as a restore. A restore is sent even
          // if the texts match, so that its seq is acknowledged.
          if (restore) {
            restorePending = true;
            restoreSeq = localSeq;
          }
          if ((restore || localSeq > confirmedSeq) && ws.readyState === WebSocket.OPEN) {
            if (sendTimer) {
              clearTimeout(sendTimer);
              sendTimer = null;
            }
            const serverState = Y.encodeStateVectorFromUpdate(update);
            const diff = Y.encodeStateAsUpdate(state.doc, serverState);
            sendUpdate(ws, diff, restore ? serverState : undefined);
          }
          if (replacedWith !== null) onReplaced?.(replacedWith);
          onRemoteUpdate(state.ytext.toString());
          // The sync is handled, merged or rebuilt from; the span includes
          // the send of what the server lacked.
          if (sync) {
            sync.end({ bytes: event.data.length, first: !!firstSyncSpan });
            firstSyncSpan?.end();
            firstSyncSpan = undefined;
          }
        } else if (msg.type === "update") {
          const update = new Uint8Array(msg.data);
          if (restorePending) {
            // If the restore is refused, the new sync includes this. If it
            // is applied, this came first and added nothing (or the restore
            // would have been refused), so it applies after (`restored`).
            heldUpdates.push(update);
          } else {
            Y.applyUpdate(state.doc, update);
            onRemoteUpdate(state.ytext.toString());
          }
        } else if (msg.type === "restored") {
          // The server applied the restore. Edits made since it was sent
          // were held back; send them now.
          restorePending = false;
          for (const update of heldUpdates.splice(0)) Y.applyUpdate(state.doc, update);
          if (localSeq > restoreSeq) scheduleSend();
          onRemoteUpdate(state.ytext.toString());
        } else if (msg.type === "saved") {
          // The server wrote this tab's changes up to msg.seq to disk.
          if (msg.lineage === lineage && typeof msg.seq === "number") {
            confirmedSeq = Math.max(confirmedSeq, msg.seq);
          }
        } else if (msg.type === "presence") {
          // Project-level presence: array of connected users
          const users: PresenceUser[] = msg.users ?? [];
          state.peerCount = users.length;
          onConnectionChange(state.connected, users.length);
          onPresenceChange?.(users);
        }
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onclose = (event) => {
      if (destroyed) return;
      state.connected = false;
      state.ws = null;
      syncedWs = null;
      heldUpdates.length = 0;
      onConnectionChange(false, 0);
      onPresenceChange?.([]);

      // 1008 (policy violation) = server refused access, or this page runs
      // an older client than the server's; retrying won't help.
      if (event.code === 1008) return;
      // 1009 (message too big) = the document is over the size limit; a
      // reconnect would be closed again.
      if (event.code === 1009) {
        onTooLarge?.(event.reason);
        return;
      }

      // Reconnect after 2s
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!destroyed && !state.ws) connect();
      }, 2000);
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
 * The state encoding + WebSocket send is debounced (50ms) so rapid
 * keystrokes are batched into a single update.
 */
export function applyLocalChange(
  state: CollabState,
  changes: ChangeSet
) {
  const { doc, ytext } = state;
  let changed = false;

  const apply = perf?.begin("tp:yjs-local-apply");
  doc.transact(() => {
    let offset = 0;
    changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const deleteLen = toA - fromA;
      const adjustedPos = fromA + offset;

      if (deleteLen > 0) {
        ytext.delete(adjustedPos, deleteLen);
        changed = true;
      }
      const insertText = inserted.toString();
      if (insertText.length > 0) {
        ytext.insert(adjustedPos, insertText);
        changed = true;
      }

      offset += insertText.length - deleteLen;
    });
  });
  apply?.end();

  if (changed) localChangeHandlers.get(state)?.();
}
