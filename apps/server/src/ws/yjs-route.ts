import type { Hono } from "hono";
import type { NodeWebSocket } from "@hono/node-ws";
import { getCookie } from "hono/cookie";
import { eq, and } from "drizzle-orm";
import { db, schema } from "../db/index.js";
import { verifyToken } from "../lib/jwt.js";
import { handleYjsConnection, type WsUserInfo } from "./yjs-server.js";

/**
 * Register the Yjs collaboration WebSocket route on `app`.
 * Must be called before any SPA catch-all route is registered.
 */
export function registerYjsRoute(
  app: Hono<any, any, any>,
  upgradeWebSocket: NodeWebSocket["upgradeWebSocket"],
): void {
  app.get(
    "/ws/yjs/:projectId/:filePath{.+}",
    upgradeWebSocket(async (c) => {
      const projectId = c.req.param("projectId")!;
      const filePath = c.req.param("filePath")!;

      // Read token from httpOnly cookie (query param fallback for compat)
      const token = getCookie(c, "token") || c.req.query("token");
      const shareToken = c.req.query("shareToken");

      let permission = "read";
      let userInfo: WsUserInfo | null = null;
      let authenticated = false;

      if (token) {
        const payload = await verifyToken(token);
        if (payload) {
          authenticated = true;
          // Resolve user info for presence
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
          }

          // Check if owner
          const project = await db.query.projects.findFirst({
            where: eq(schema.projects.id, projectId),
          });

          if (project?.ownerId === payload.userId) {
            permission = "owner";
          } else {
            // Check collaborator permission
            const collab = await db.query.collaborators.findFirst({
              where: and(
                eq(schema.collaborators.projectId, projectId),
                eq(schema.collaborators.userId, payload.userId)
              ),
            });
            permission = collab?.permission || "read";
          }
        }
      }

      // If no auth (or auth gave no project access), fall back to share token.
      // Anonymous + valid share token grants the link's permission for that project.
      if (!authenticated && shareToken) {
        const link = await db.query.shareLinks.findFirst({
          where: eq(schema.shareLinks.token, shareToken),
        });
        const validLink =
          link &&
          link.isActive &&
          link.projectId === projectId &&
          (!link.expiresAt || new Date(link.expiresAt) >= new Date()) &&
          (!link.maxUses || (link.useCount ?? 0) < link.maxUses);

        if (validLink) {
          permission = link.permission;
        }
      }

      return {
        onOpen(_evt: any, ws: any) {
          handleYjsConnection(ws.raw, projectId, filePath, permission, userInfo);
        },
      };
    })
  );
}
