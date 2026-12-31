// A recorded WebSocket: what the server sent, in order, and waits on it. ws.ts reads it as flat messages, ws3.ts as frames.
import WebSocket from "ws";
import { beforeStop, type TestServer } from "./server.js";

export interface CloseInfo {
  code: number;
  reason: string;
}

export interface Socket<Msg> {
  readonly ws: WebSocket;
  /** Every message the server sent, in order of arrival. */
  readonly messages: Msg[];
  /**
   * Resolves when the socket is closed. A refused upgrade (an HTTP status instead of 101)
   * and a connection error resolve as `{ code: 1006, reason: "HTTP <status>" or the error }`.
   */
  readonly closed: Promise<CloseInfo>;
  /**
   * The first message of `type` at index `after` (default 0) or later, already received or
   * arriving within `ms` (default 3000). Rejects on timeout, or if the socket closes first.
   */
  next(type: string, opts?: { after?: number; ms?: number }): Promise<Msg>;
  /** Drops the connection without a closing handshake. */
  terminate(): void;
}

export interface SocketOptions {
  path: string;
  query: Record<string, string | undefined>;
  cookie?: string;
  /** Sent as `X-Real-IP` (the server's client IP; loopback is a trusted proxy). */
  realIp?: string;
  /** false: answers no ping, as a computer that lost its connection. */
  autoPong?: boolean;
}

/** The path of a file's socket. */
export const socketPath = (projectId: string, file: string) => `/ws/yjs/${projectId}/${encodeURIComponent(file)}`;

/** Opens a socket; does not wait for the upgrade. `read` turns a frame into a message, `typeOf` names it for next(). */
export function openSocket<Msg>(
  server: TestServer,
  opts: SocketOptions,
  read: (data: Buffer, isBinary: boolean) => Msg,
  typeOf: (msg: Msg) => string,
): Socket<Msg> {
  const query = Object.entries(opts.query).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${encodeURIComponent(v)}`]));
  const url = `${server.wsBase}${opts.path}${query.length > 0 ? `?${query.join("&")}` : ""}`;
  const headers: Record<string, string> = opts.cookie === undefined ? {} : { Cookie: opts.cookie };
  if (opts.realIp !== undefined) headers["X-Real-IP"] = opts.realIp;
  const ws = new WebSocket(url, { headers, autoPong: opts.autoPong ?? true });
  ws.on("close", beforeStop(() => ws.terminate()));

  const messages: Msg[] = [];
  const waiting = new Set<() => void>();
  let closeInfo: CloseInfo | null = null;
  const wake = () => {
    for (const w of [...waiting]) w();
  };
  const closed = new Promise<CloseInfo>((resolve) => {
    const done = (info: CloseInfo) => {
      if (closeInfo) return;
      closeInfo = info;
      resolve(info);
      wake();
    };
    ws.on("close", (code, reason) => done({ code, reason: reason.toString("utf-8") }));
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done({ code: 1006, reason: `HTTP ${res.statusCode}` });
    });
    ws.on("error", (err) => done({ code: 1006, reason: String(err.message) }));
  });
  ws.on("message", (data, isBinary) => {
    messages.push(read(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]), isBinary));
    wake();
  });

  return {
    ws,
    messages,
    closed,
    next(type, { after = 0, ms = 3000 } = {}) {
      return new Promise<Msg>((resolve, reject) => {
        const finish = (fn: () => void) => {
          clearTimeout(timer);
          waiting.delete(check);
          fn();
        };
        const check = () => {
          for (let i = after; i < messages.length; i++) {
            const m = messages[i];
            if (typeOf(m) === type) return finish(() => resolve(m));
          }
          if (closeInfo) {
            const c = closeInfo;
            return finish(() => reject(new Error(`closed with ${c.code} "${c.reason}" before a ${type} message`)));
          }
        };
        const timer = setTimeout(() => finish(() => reject(new Error(`timeout: no ${type} message within ${ms} ms`))), ms);
        waiting.add(check);
        check();
      });
    },
    terminate: () => ws.terminate(),
  };
}
