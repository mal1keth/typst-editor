import type { Env, Hono, Schema } from "hono";
import { createNodeWebSocket, type NodeWebSocket } from "@hono/node-ws";
import { getCookie } from "hono/cookie";
import { authorizeWsConnection, type WsAuthResult } from "./authorize.js";
import {
  handleYjsConnection,
  MAX_WS_MESSAGE_BYTES,
  WS_CLOSE_POLICY_VIOLATION,
  YJS_PROTOCOL_VERSION,
} from "./yjs-server.js";

export { MAX_WS_MESSAGE_BYTES, WS_CLOSE_POLICY_VIOLATION, YJS_PROTOCOL_VERSION };

/** Close reason for a socket from a page that runs an older client. */
const OUT_OF_DATE_REASON = "This page is out of date. Reload it to keep editing.";

/** Largest `sv` query value accepted, in characters. */
const MAX_SV_CHARS = 4096;
const LINEAGE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** The `lineage` and `sv` query values as a resume request; undefined if either is missing or malformed. */
function parseResume(lineage: string | undefined, sv: string | undefined) {
  if (lineage === undefined || sv === undefined) return undefined;
  if (!LINEAGE_RE.test(lineage) || sv.length > MAX_SV_CHARS || !BASE64URL_RE.test(sv)) return undefined;
  return { lineage, sv: new Uint8Array(Buffer.from(sv, "base64url")) };
}

/**
 * Register the Yjs collaboration WebSocket route on `app`.
 * Must be called before any SPA catch-all route is registered.
 *
 * A connection must speak the current protocol (`?v=`, YJS_PROTOCOL_VERSION)
 * and be authorized (see authorizeWsConnection). Otherwise it is closed with
 * 1008 in onOpen before anything is sent, and never reaches
 * handleYjsConnection, so no Y.Doc is created and no file is read.
 */
export function registerYjsRoute(
  app: Hono<Env, Schema, string>,
  upgradeWebSocket: NodeWebSocket["upgradeWebSocket"],
): void {
  app.get(
    "/ws/yjs/:projectId/:filePath{.+}",
    upgradeWebSocket(async (c) => {
      const projectId = c.req.param("projectId") ?? "";
      const filePath = c.req.param("filePath") ?? "";

      // Checked before authorization, which it saves. A page with the old
      // client would double the document's text on its next reconnect; 1008
      // stops it from reconnecting at all, until it is reloaded.
      if (c.req.query("v") !== YJS_PROTOCOL_VERSION) {
        return {
          onOpen(_evt, ws) {
            ws.close(WS_CLOSE_POLICY_VIOLATION, OUT_OF_DATE_REASON);
          },
        };
      }

      // Read token from httpOnly cookie (query param fallback for compat)
      const token = getCookie(c, "token") || c.req.query("token");
      const shareToken = c.req.query("shareToken");

      let auth: WsAuthResult | null;
      try {
        auth = await authorizeWsConnection({ projectId, filePath, token, shareToken });
      } catch (err) {
        console.error("WebSocket authorization failed:", err);
        auth = null;
      }

      if (!auth) {
        return {
          onOpen(_evt, ws) {
            ws.close(WS_CLOSE_POLICY_VIOLATION, "Unauthorized");
          },
        };
      }

      const { permission, userInfo } = auth;
      const session = c.req.query("session");
      const resume = parseResume(c.req.query("lineage"), c.req.query("sv"));
      return {
        onOpen(_evt, ws) {
          // ws.raw is the `ws` package's socket; handleYjsConnection is typed
          // against the global WebSocket, whose API it shares.
          const socket = ws.raw as unknown as WebSocket;
          handleYjsConnection(socket, projectId, filePath, permission, userInfo, session, resume);
        },
      };
    })
  );
}

/**
 * Create the Node WebSocket adapter for `app`, cap incoming message size at
 * MAX_WS_MESSAGE_BYTES, and register the Yjs route. Used by index.ts and tests.
 */
export function createYjsWebSocket(app: Hono<Env, Schema, string>): NodeWebSocket {
  const nodeWs = createNodeWebSocket({ app });
  // @hono/node-ws constructs its WebSocketServer with ws's default maxPayload
  // (100 MiB). ws reads options.maxPayload at upgrade time, so lowering it
  // here makes ws itself reject oversize frames/messages with close code 1009
  // before they are buffered in full or reach our handler.
  nodeWs.wss.options.maxPayload = MAX_WS_MESSAGE_BYTES;
  registerYjsRoute(app, nodeWs.upgradeWebSocket);
  return nodeWs;
}
