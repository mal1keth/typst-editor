// A raw protocol-v2 client for /ws/yjs, shared by every WebSocket parity test.
// It sends and records exactly what it is told to, with none of the web client's behaviour;
// src/web-client.ts drives the real client.
import { createHash } from "node:crypto";
import * as Y from "yjs";
import type { TestServer } from "./server.js";
import { openSocket, type Socket, socketPath } from "./socket.js";
import { sleep } from "./util.js";

export type { CloseInfo } from "./socket.js";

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
  /** Sent as `X-Real-IP` (the server's client IP). */
  realIp?: string;
}

export interface WsConn extends Socket<ServerMsg> {
  /** How many messages of `type` arrived so far (every message if `type` is left out). */
  count(type?: string): number;
  /** Sends a JSON message. */
  send(msg: unknown): void;
  /** Sends text (a string) or a binary frame (a Buffer) as given. */
  sendRaw(data: string | Buffer): void;
  /** Stops reading from the socket, so what the server sends queues up. */
  pause(): void;
  resume(): void;
}

/** Opens a socket to the server's /ws/yjs route. Does not wait for the upgrade. */
export function connect(server: TestServer, projectId: string, file: string, opts: ConnectOptions = {}): WsConn {
  const { session, shareToken, token, cookie, realIp } = opts;
  const v = opts.v === undefined ? "2" : (opts.v ?? undefined);
  const read = (data: Buffer): ServerMsg => {
    const text = data.toString("utf-8");
    try {
      return JSON.parse(text) as ServerMsg;
    } catch {
      return { type: "<unparsed>", text };
    }
  };
  const query = { v, session, shareToken, token };
  const s = openSocket(server, { path: opts.path ?? socketPath(projectId, file), query, cookie, realIp }, read, (m) => m.type);
  return {
    ...s,
    count: (type) => (type === undefined ? s.messages.length : s.messages.filter((m) => m.type === type).length),
    send: (msg) => s.ws.send(JSON.stringify(msg)),
    sendRaw: (data) => (typeof data === "string" ? s.ws.send(data) : s.ws.send(data, { binary: true })),
    pause: () => s.ws.pause(),
    resume: () => s.ws.resume(),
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

/** Inserts `text` at `at` in the socket's doc and sends the change as one update frame. */
export function insertAndSend(conn: WsConn, doc: Y.Doc, at: number, text: string, opts: { seq?: number } = {}): void {
  const before = Y.encodeStateVector(doc);
  doc.getText("content").insert(at, text);
  conn.sendRaw(updateFrame(Y.encodeStateAsUpdate(doc, before), opts));
}

/** Whether the server has said it saved the socket's updates up to `seq`. */
export const savedUpTo = (c: WsConn, seq: number) => c.messages.some((m) => m.type === "saved" && (m.seq ?? 0) >= seq);

/** `updates` merged `per` at a time. */
export function grouped(updates: Uint8Array[], per: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < updates.length; i += per) out.push(Y.mergeUpdates(updates.slice(i, i + per)));
  return out;
}

/** The restore message that turns the synced text into `text`, as the web client diffs it. */
export function restoreOf(sync: ServerMsg, text: string, seq: number) {
  const doc = syncDoc(sync);
  const base = Y.encodeStateVector(doc);
  const ytext = doc.getText("content");
  const old = ytext.toString();
  let start = 0;
  while (start < old.length && start < text.length && old[start] === text[start]) start++;
  let end = 0;
  while (end < old.length - start && end < text.length - start && old.at(-1 - end) === text.at(-1 - end)) end++;
  ytext.delete(start, old.length - start - end);
  ytext.insert(start, text.slice(start, text.length - end));
  return { type: "update", base: Array.from(base), data: Array.from(Y.encodeStateAsUpdate(doc, base)), seq };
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
