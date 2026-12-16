import * as Y from "yjs";
import type { ChangeSet } from "@codemirror/state";
import { perf } from "@/lib/perf";

export interface PresenceUser {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  anonymous?: boolean;
}

export interface CollabState {
  doc: Y.Doc;
  ytext: Y.Text;
  ws: WebSocket | null;
  connected: boolean;
  peerCount: number;
  destroy: () => void;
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
): CollabState {
  const doc = new Y.Doc();
  const ytext = doc.getText("content");
  // Set by destroy(): a destroyed collaboration never reconnects or calls
  // back, or a late sync could push this file's text into another file.
  let destroyed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const state: CollabState = {
    doc,
    ytext,
    ws: null,
    connected: false,
    peerCount: 0,
    destroy: () => {
      destroyed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (state.ws) {
        state.ws.close();
        state.ws = null;
      }
      doc.destroy();
    },
  };

  // No token needed in URL — the httpOnly auth cookie is automatically
  // sent with the WebSocket upgrade request by the browser.
  // Anonymous share-link sessions append ?shareToken=... so the server
  // can grant permission based on the link.
  const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const baseUrl = `${wsProtocol}//${window.location.host}/ws/yjs/${projectId}/${encodeURIComponent(filePath)}`;
  const wsUrl = shareToken
    ? `${baseUrl}?shareToken=${encodeURIComponent(shareToken)}`
    : baseUrl;

  function connect() {
    if (destroyed) return;
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    perf?.mark("tp:ws-connect", { path: filePath });
    let firstSync = perf?.begin("tp:yjs-first-sync");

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
          Y.applyUpdate(doc, update);
          onRemoteUpdate(ytext.toString());
          if (sync) {
            sync.end({ bytes: event.data.length, first: !!firstSync });
            firstSync?.end();
            firstSync = undefined;
          }
        } else if (msg.type === "update") {
          const update = new Uint8Array(msg.data);
          Y.applyUpdate(doc, update);
          onRemoteUpdate(ytext.toString());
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
      onConnectionChange(false, 0);
      onPresenceChange?.([]);

      // 1008 (policy violation) = server refused access; retrying won't help.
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

// Debounced send: batch rapid keystrokes into one WebSocket message
let collabSendTimer: ReturnType<typeof setTimeout> | null = null;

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
  const { doc, ytext, ws } = state;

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

  // Debounce: batch multiple keystrokes into one WebSocket send
  if (collabSendTimer) clearTimeout(collabSendTimer);
  collabSendTimer = setTimeout(() => {
    collabSendTimer = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const send = perf?.begin("tp:yjs-send");
      const update = Y.encodeStateAsUpdate(doc);
      const message = JSON.stringify({
        type: "update",
        data: Array.from(update),
      });
      ws.send(message);
      send?.end({ bytes: message.length, updateBytes: update.length });
    }
  }, 50);
}
