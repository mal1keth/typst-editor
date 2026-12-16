import { encodePresence } from "./wire.js";

// ── User info passed from the WS upgrade handler ──────────────────────
export interface WsUserInfo {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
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
  const data = encodePresence(users);

  for (const conn of presence.conns.keys()) {
    if (conn.readyState === 1) {
      conn.send(data);
    }
  }
}

/** Adds `ws` to the project's presence and tells every socket in it. */
export function joinPresence(projectId: string, ws: WebSocket, user: WsUserInfo | null): void {
  const presence = getOrCreatePresence(projectId);
  presence.conns.set(ws, user);
  broadcastPresence(projectId);
}

/** Removes `ws` from the project's presence and tells the sockets left. */
export function leavePresence(projectId: string, ws: WebSocket): void {
  const presence = projectPresence.get(projectId);
  if (!presence) return;
  presence.conns.delete(ws);
  if (presence.conns.size === 0) {
    projectPresence.delete(projectId);
  } else {
    broadcastPresence(projectId);
  }
}
