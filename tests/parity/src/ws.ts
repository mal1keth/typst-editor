// A raw protocol-v2 client for /ws/yjs, shared by every WebSocket parity test (both servers).
// It sends and records exactly what it is told to, with none of the web client's behaviour;
// src/web-client.ts drives the real client.
import { createHash } from "node:crypto";
import WebSocket from "ws";
import * as Y from "yjs";
import type { TestServer } from "./server.js";

/** A JSON message from the server: `sync`, `update`, `saved`, `restored`, `presence`. */
export interface ServerMsg {
  type: string;
  data?: number[];
  lineage?: string;
  diskHash?: string;
  savedSeq?: number;
  seq?: number;
  missing?: boolean;
  readOnly?: boolean;
  replaced?: boolean;
  users?: unknown[];
  [key: string]: unknown;
}

export interface ConnectOptions {
  /** The Cookie header, e.g. `token=<jwt>` (see auth.ts authCookie). */
  cookie?: string;
  /** `?shareToken=`. */
  shareToken?: string;
  /** `?session=`. */
  session?: string;
  /** `?v=`: "2" by default; null leaves it out. */
  v?: string | null;
  /** `?token=` (a JWT in the query string). */
  token?: string;
  /**
   * The whole URL path, used as given (the caller encodes it), instead of
   * `/ws/yjs/<projectId>/<encodeURIComponent(file)>`.
   */
  path?: string;
  /** Sent as `X-Real-IP` (the server's client IP). SWARM-PATCH(R3-C2): the D-094 per-IP reader rows need it. */
  realIp?: string;
}

export interface CloseInfo {
  code: number;
  reason: string;
}

export interface WsConn {
  readonly ws: WebSocket;
  /** Every message the server sent, in order of arrival. */
  readonly messages: ServerMsg[];
  /**
   * Resolves when the socket is closed. A refused upgrade (an HTTP status instead of 101)
   * and a connection error resolve as `{ code: 1006, reason: "HTTP <status>" or the error }`.
   */
  readonly closed: Promise<CloseInfo>;
  /**
   * The first message of `type` at index `after` (default 0) or later, already received or
   * arriving within `ms` (default 3000). Rejects on timeout, or if the socket closes first.
   */
  next(type: string, opts?: { after?: number; ms?: number }): Promise<ServerMsg>;
  /** How many messages of `type` arrived so far (every message if `type` is left out). */
  count(type?: string): number;
  /** Sends a JSON message. */
  send(msg: unknown): void;
  /** Sends text (a string) or a binary frame (a Buffer) as given. */
  sendRaw(data: string | Buffer): void;
  /** Stops reading from the socket, so what the server sends queues up. */
  pause(): void;
  resume(): void;
  /** Drops the connection without a closing handshake. */
  terminate(): void;
}

/** Opens a socket to the server's /ws/yjs route. Does not wait for the upgrade. */
export function connect(
  server: TestServer,
  projectId: string,
  file: string,
  opts: ConnectOptions = {},
): WsConn {
  const query: string[] = [];
  const v = opts.v === undefined ? "2" : opts.v;
  if (v !== null) query.push(`v=${encodeURIComponent(v)}`);
  if (opts.session !== undefined) query.push(`session=${encodeURIComponent(opts.session)}`);
  if (opts.shareToken !== undefined) query.push(`shareToken=${encodeURIComponent(opts.shareToken)}`);
  if (opts.token !== undefined) query.push(`token=${encodeURIComponent(opts.token)}`);
  const path = opts.path ?? `/ws/yjs/${projectId}/${encodeURIComponent(file)}`;
  const url = `${server.wsBase}${path}${query.length > 0 ? `?${query.join("&")}` : ""}`;
  const headers: Record<string, string> = opts.cookie === undefined ? {} : { Cookie: opts.cookie };
  if (opts.realIp !== undefined) headers["X-Real-IP"] = opts.realIp;
  const ws = new WebSocket(url, { headers });

  const messages: ServerMsg[] = [];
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
  ws.on("message", (data) => {
    const text = Buffer.isBuffer(data) ? data.toString("utf-8") : Buffer.concat(data as Buffer[]).toString("utf-8");
    try {
      messages.push(JSON.parse(text) as ServerMsg);
    } catch {
      messages.push({ type: "<unparsed>", text });
    }
    wake();
  });

  return {
    ws,
    messages,
    closed,
    next(type, o = {}) {
      const after = o.after ?? 0;
      const ms = o.ms ?? 3000;
      const find = () => {
        for (let i = after; i < messages.length; i++) if (messages[i].type === type) return messages[i];
        return undefined;
      };
      return new Promise<ServerMsg>((resolve, reject) => {
        const check = () => {
          const m = find();
          if (m) return finish(() => resolve(m));
          if (closeInfo) {
            const c = closeInfo;
            return finish(() => reject(new Error(`closed with ${c.code} "${c.reason}" before a ${type} message`)));
          }
        };
        const timer = setTimeout(
          () => finish(() => reject(new Error(`timeout: no ${type} message within ${ms} ms`))),
          ms,
        );
        const finish = (fn: () => void) => {
          clearTimeout(timer);
          waiting.delete(check);
          fn();
        };
        waiting.add(check);
        check();
      });
    },
    count: (type) => (type === undefined ? messages.length : messages.filter((m) => m.type === type).length),
    send: (msg) => ws.send(JSON.stringify(msg)),
    sendRaw: (data) => (typeof data === "string" ? ws.send(data) : ws.send(data, { binary: true })),
    pause: () => ws.pause(),
    resume: () => ws.resume(),
    terminate: () => ws.terminate(),
  };
}

/** A new Y.Doc holding the state a `sync` (or `update`) message carries. */
export function syncDoc(msg: ServerMsg): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(msg.data ?? []));
  return doc;
}

/** The file's text in `doc` (the Y.Text named "content"). */
export function docText(doc: Y.Doc): string {
  return doc.getText("content").toString();
}

/** The server's `diskHash`: SHA-1 of the UTF-8 text, in base64url. */
export function textHash(text: string): string {
  return createHash("sha1").update(text, "utf8").digest("base64url");
}

/** An `update` frame as the web client sends it: `base` makes it a restore, `ref` is the disk hash it knew. */
export function updateFrame(
  update: Uint8Array | number[],
  opts: { seq?: number; base?: Uint8Array | number[]; ref?: string } = {},
): string {
  const frame: Record<string, unknown> = { type: "update", data: Array.from(update) };
  if (opts.seq !== undefined) frame.seq = opts.seq;
  if (opts.base !== undefined) frame.base = Array.from(opts.base);
  if (opts.ref !== undefined) frame.ref = opts.ref;
  return JSON.stringify(frame);
}

/** The server's current text for a file, as a new socket's `sync` shows it. */
export async function serverText(
  server: TestServer,
  projectId: string,
  file: string,
  opts: ConnectOptions = {},
): Promise<string> {
  const conn = connect(server, projectId, file, opts);
  try {
    return docText(syncDoc(await conn.next("sync", { ms: 5000 })));
  } finally {
    conn.terminate();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Waits until `check` passes; throws `timeout: <label>` after `ms` (default 5000). */
export async function until(check: () => boolean | Promise<boolean>, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`);
    await sleep(20);
  }
}

/** Waits until `check` passes or `ms` (default 3000) runs out, so the assertion after it reports what it saw. */
export async function settle(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check()) && Date.now() < deadline) await sleep(20);
}
