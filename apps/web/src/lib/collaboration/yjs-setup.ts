import * as Y from "yjs";
import type { ChangeSet } from "@codemirror/state";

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
   * The text was replaced by the server's: the file changed elsewhere while
   * the server had no copy of this tab's document, and this tab had nothing
   * unsaved. The editor is not bound to the Y.Text, so it must be reset to
   * `content` or the next keystroke lands in the wrong place.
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

  /** Sends `update` on `ws`, tagged with the local changes it includes. */
  function sendUpdate(ws: WebSocket, update: Uint8Array) {
    ws.send(
      JSON.stringify({
        type: "update",
        data: Array.from(update),
        seq: localSeq,
      })
    );
  }

  localChangeHandlers.set(state, () => {
    localSeq++;
    // Debounce: batch rapid keystrokes into one WebSocket send. The document
    // and socket are read when it fires, as a sync may replace either first.
    if (sendTimer) clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      sendTimer = null;
      const ws = state.ws;
      // Not yet synced (or offline): the next sync sends it instead.
      if (ws && ws === syncedWs && ws.readyState === WebSocket.OPEN) {
        sendUpdate(ws, Y.encodeStateAsUpdate(state.doc));
      }
    }, 50);
  });

  /**
   * Replaces the document with one built from the server's `update`, which
   * comes from a document this tab has never synced with: merging the two
   * would keep both copies of the text. With unsaved local edits this tab's
   * text wins and is written into the new document; otherwise the server's
   * text wins, and is returned if it differs from this tab's (for
   * onReplaced). Returns null if the tab's text stands.
   */
  function rebuildFrom(update: Uint8Array): string | null {
    const oldDoc = state.doc;
    const tabText = state.ytext.toString();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    const ytext = doc.getText("content");
    const serverText = ytext.toString();
    const keepTabText = localSeq > confirmedSeq;

    if (keepTabText && tabText !== serverText) {
      doc.transact(() => replaceText(ytext, serverText, tabText));
      // No common history to merge with: whatever changed on the server's
      // side since this tab's last save is overwritten.
      console.warn(
        `The server's copy of ${filePath} was rebuilt while this tab had unsaved edits; this tab's text replaced it.`
      );
    }

    state.doc = doc;
    state.ytext = ytext;
    oldDoc.destroy();

    return !keepTabText && tabText !== serverText ? serverText : null;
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

    ws.onopen = () => {
      if (destroyed) return;
      state.connected = true;
      onConnectionChange(true, state.peerCount);
    };

    ws.onmessage = (event) => {
      if (destroyed) return;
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
          const syncLineage: string | null = typeof msg.lineage === "string" ? msg.lineage : null;
          let replacedWith: string | null = null;
          if (lineage === null || syncLineage === lineage) {
            // The first sync, or the same server document after a short
            // drop: the histories match, so merge.
            Y.applyUpdate(state.doc, update);
          } else {
            replacedWith = rebuildFrom(update);
          }
          lineage = syncLineage;
          syncedWs = ws;

          // Send what the server lacks: edits made while offline, or (after
          // a rebuild) this tab's text.
          if (localSeq > confirmedSeq && ws.readyState === WebSocket.OPEN) {
            if (sendTimer) {
              clearTimeout(sendTimer);
              sendTimer = null;
            }
            sendUpdate(ws, Y.encodeStateAsUpdate(state.doc, Y.encodeStateVectorFromUpdate(update)));
          }
          if (replacedWith !== null) onReplaced?.(replacedWith);
          onRemoteUpdate(state.ytext.toString());
        } else if (msg.type === "update") {
          const update = new Uint8Array(msg.data);
          Y.applyUpdate(state.doc, update);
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

  if (changed) localChangeHandlers.get(state)?.();
}
