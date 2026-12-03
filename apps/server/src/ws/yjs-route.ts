import type { Hono } from "hono";
import { createNodeWebSocket, type NodeWebSocket } from "@hono/node-ws";
import { getCookie } from "hono/cookie";
import { authorizeWsConnection, type WsAuthResult } from "./authorize.js";
import { handleYjsConnection, MAX_WS_MESSAGE_BYTES } from "./yjs-server.js";

export { MAX_WS_MESSAGE_BYTES };

/** WebSocket close code for "policy violation" (RFC 6455). */
export const WS_CLOSE_POLICY_VIOLATION = 1008;

/**
 * Register the Yjs collaboration WebSocket route on `app`.
 * Must be called before any SPA catch-all route is registered.
 *
 * Every connection is authorized first (see authorizeWsConnection). A denied
 * connection is closed with 1008 in onOpen before anything is sent, and never
 * reaches handleYjsConnection, so no Y.Doc is created and no file is read.
 */
export function registerYjsRoute(
  app: Hono<any, any, any>,
  upgradeWebSocket: NodeWebSocket["upgradeWebSocket"],
): void {
  app.get(
    "/ws/yjs/:projectId/:filePath{.+}",
    upgradeWebSocket(async (c) => {
      const projectId = c.req.param("projectId") ?? "";
      const filePath = c.req.param("filePath") ?? "";

      // Read token from httpOnly cookie (query param fallback for compat)
      const token = getCookie(c, "token") || c.req.query("token");
      const shareToken = c.req.query("shareToken");

      let auth: WsAuthResult | null = null;
      try {
        auth = await authorizeWsConnection({ projectId, filePath, token, shareToken });
      } catch (err) {
        console.error("WebSocket authorization failed:", err);
        auth = null;
      }

      if (!auth) {
        return {
          onOpen(_evt: any, ws: any) {
            ws.close(WS_CLOSE_POLICY_VIOLATION, "Unauthorized");
          },
        };
      }

      const { permission, userInfo } = auth;
      return {
        onOpen(_evt: any, ws: any) {
          handleYjsConnection(ws.raw, projectId, filePath, permission, userInfo);
        },
      };
    })
  );
}

/**
 * Create the Node WebSocket adapter for `app`, cap incoming message size at
 * MAX_WS_MESSAGE_BYTES, and register the Yjs route. Used by index.ts and tests.
 */
export function createYjsWebSocket(app: Hono<any, any, any>): NodeWebSocket {
  const nodeWs = createNodeWebSocket({ app });
  // @hono/node-ws constructs its WebSocketServer with ws's default maxPayload
  // (100 MiB). ws reads options.maxPayload at upgrade time, so lowering it
  // here makes ws itself reject oversize frames/messages with close code 1009
  // before they are buffered in full or reach our handler.
  nodeWs.wss.options.maxPayload = MAX_WS_MESSAGE_BYTES;
  registerYjsRoute(app, nodeWs.upgradeWebSocket);
  return nodeWs;
}
