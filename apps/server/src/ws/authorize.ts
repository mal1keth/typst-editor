import { eq, and } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { verifyToken } from "../lib/jwt.js";
import {
  InvalidPathError,
  isValidProjectId,
  resolveProjectPath,
} from "../lib/storage.js";
import type { WsUserInfo } from "./yjs-server.js";

export type WsPermission = "read" | "write" | "admin" | "owner";

export interface WsAuthResult {
  permission: WsPermission;
  userInfo: WsUserInfo | null;
}

const RANK: Record<WsPermission, number> = { read: 1, write: 2, admin: 3, owner: 4 };

function higher(a: WsPermission | null, b: WsPermission | null): WsPermission | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * Decide whether a Yjs WebSocket connection may open, and with what
 * permission. Returns null to deny. No access by default.
 *
 * Allowed when the project exists, the file path is safe, and either:
 *  - `token` is a valid JWT for the project owner ("owner") or a collaborator
 *    (their collaborator permission), or
 *  - `shareToken` is an active, unexpired, under-maxUses share link for this
 *    same project (the link's permission).
 * If both apply, the higher permission wins.
 *
 * Only validates and queries the database; never touches the filesystem.
 */
export async function authorizeWsConnection({
  projectId,
  filePath,
  token,
  shareToken,
}: {
  projectId: string;
  filePath: string;
  token?: string | null;
  shareToken?: string | null;
}): Promise<WsAuthResult | null> {
  if (!isValidProjectId(projectId)) return null;
  try {
    // Pure path computation (path.resolve); no filesystem access.
    resolveProjectPath(projectId, filePath);
  } catch (err) {
    if (err instanceof InvalidPathError) return null;
    throw err;
  }

  const project = await db.query.projects.findFirst({
    where: eq(schema.projects.id, projectId),
    columns: { id: true, ownerId: true },
  });
  if (!project) return null;

  let permission: WsPermission | null = null;
  let userInfo: WsUserInfo | null = null;

  if (token) {
    const payload = await verifyToken(token);
    if (payload?.userId) {
      const user = await db.query.users.findFirst({
        where: eq(schema.users.id, payload.userId),
        columns: { id: true, displayName: true, avatarUrl: true },
      });
      if (user) {
        userInfo = {
          userId: user.id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
        };
        if (project.ownerId === user.id) {
          permission = "owner";
        } else {
          const collab = await db.query.collaborators.findFirst({
            where: and(
              eq(schema.collaborators.projectId, projectId),
              eq(schema.collaborators.userId, user.id)
            ),
            columns: { permission: true },
          });
          if (collab) permission = collab.permission;
        }
      }
    }
  }

  if (shareToken) {
    const link = await db.query.shareLinks.findFirst({
      where: eq(schema.shareLinks.token, shareToken),
    });
    const validLink =
      link &&
      link.isActive &&
      link.projectId === projectId &&
      (!link.expiresAt || new Date(link.expiresAt) >= new Date()) &&
      (!link.maxUses || (link.useCount ?? 0) < link.maxUses);
    if (validLink) permission = higher(permission, link.permission);
  }

  if (!permission) return null;
  return { permission, userInfo };
}
