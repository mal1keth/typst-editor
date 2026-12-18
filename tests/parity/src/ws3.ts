// A raw protocol v3 client of /ws/yjs (binary frames, D-223), shared by the v3 parity rows. The codec is
// written from "Wire format v3" in docs/reconnect-duplication-2026-12-04.md; it uses no server code.
import WebSocket from "ws";
import * as Y from "yjs";
import type { TestServer } from "./server.js";

/** A frame: one tag byte, then sections, each a u32 big-endian length and that many bytes. */
export function frame(tag: number, sections: Uint8Array[]): Buffer {
  const parts: Buffer[] = [Buffer.from([tag])];
  for (const s of sections) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(s.length, 0);
    parts.push(len, Buffer.from(s));
  }
  return Buffer.concat(parts);
}

/** The tag and sections of a frame; null on a bad layout (empty, a cut length, a section past the end). */
export function split(buf: Uint8Array): { tag: number; sections: Uint8Array[] } | null {
  if (buf.length < 1) return null;
  const sections: Uint8Array[] = [];
  let at = 1;
  while (at < buf.length) {
    if (at + 4 > buf.length) return null;
    const len = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, false);
    at += 4;
    if (at + len > buf.length) return null;
    sections.push(buf.subarray(at, at + len));
    at += len;
  }
  return { tag: buf[0], sections };
}

/** A header: a UTF-8 JSON object. */
export const hdr = (obj: unknown): Buffer => Buffer.from(JSON.stringify(obj), "utf8");

/** A client update frame: header `{seq}` (plus `ref` only with `base`), the update, and for a restore the base. */
export function updateV3(
  update: Uint8Array,
  opts: { seq: number; base?: Uint8Array; ref?: string },
): Buffer {
  if (opts.base === undefined) return frame(2, [hdr({ seq: opts.seq }), update]);
  const header: Record<string, unknown> = { seq: opts.seq };
  if (opts.ref !== undefined) header.ref = opts.ref;
  return frame(2, [hdr(header), update, opts.base]);
}

export const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");


export type V3Msg =
  | {
      kind: "sync" | "update";
      header: Record<string, unknown>;
      headerText: string;
      update: Uint8Array;
      stateVector?: Uint8Array;
    }
  | { kind: "text"; msg: { type: string; [k: string]: unknown } };

export interface V3Conn {
  readonly ws: WebSocket;
  readonly messages: V3Msg[];
  readonly closed: Promise<{ code: number; reason: string }>;
  /** The first binary message of `kind` or text message of type `kind`, at index `after` or later. */
  next(kind: string, opts?: { after?: number; ms?: number }): Promise<V3Msg>;
  /** Binary messages received. */
  binaries(): V3Msg[];
  sendBinary(data: Uint8Array): void;
  sendText(data: string): void;
  close(code: number): void;
  terminate(): void;
}

export interface V3Options {
  cookie?: string;
  shareToken?: string;
  session?: string;
  v?: string;
  lineage?: string;
  sv?: string;
  /** X-Real-IP (loopback is a trusted proxy). SWARM-PATCH(D13): the v3 rows need one address per client. */
  realIp?: string;
}

export function connectV3(server: TestServer, projectId: string, file: string, o: V3Options = {}): V3Conn {
  const q: string[] = [`v=${encodeURIComponent(o.v ?? "3")}`];
  if (o.session !== undefined) q.push(`session=${encodeURIComponent(o.session)}`);
  if (o.shareToken !== undefined) q.push(`shareToken=${encodeURIComponent(o.shareToken)}`);
  if (o.lineage !== undefined) q.push(`lineage=${encodeURIComponent(o.lineage)}`);
  if (o.sv !== undefined) q.push(`sv=${encodeURIComponent(o.sv)}`);
  const url = `${server.wsBase}/ws/yjs/${projectId}/${encodeURIComponent(file)}?${q.join("&")}`;
  const ws = new WebSocket(url, {
    headers: {
      ...(o.cookie === undefined ? {} : { Cookie: o.cookie }),
      ...(o.realIp === undefined ? {} : { "X-Real-IP": o.realIp }),
    },
  });
  const messages: V3Msg[] = [];
  const waiting = new Set<() => void>();
  let closeInfo: { code: number; reason: string } | null = null;
  const wake = () => {
    for (const w of [...waiting]) w();
  };
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    const done = (info: { code: number; reason: string }) => {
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
    const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
    if (!isBinary) {
      try {
        messages.push({ kind: "text", msg: JSON.parse(buf.toString("utf-8")) });
      } catch {
        messages.push({ kind: "text", msg: { type: "<unparsed>", text: buf.toString("utf-8") } });
      }
      wake();
      return;
    }
    const s = split(buf);
    if (s === null || (s.tag !== 1 && s.tag !== 2) || s.sections.length < 1) {
      throw new Error("the server sent a binary frame with a bad layout");
    }
    const headerText = Buffer.from(s.sections[0]).toString("utf-8");
    messages.push({
      kind: s.tag === 1 ? "sync" : "update",
      header: JSON.parse(headerText) as Record<string, unknown>,
      headerText,
      update: s.sections[1] ?? new Uint8Array(0),
      ...(s.tag === 1 ? { stateVector: s.sections[2] } : {}),
    });
    wake();
  });
  const matches = (m: V3Msg, kind: string) => (m.kind === "text" ? m.msg.type === kind : m.kind === kind);
  return {
    ws,
    messages,
    closed,
    next(kind, opts = {}) {
      const after = opts.after ?? 0;
      const ms = opts.ms ?? 3000;
      return new Promise<V3Msg>((resolve, reject) => {
        const finish = (fn: () => void) => {
          clearTimeout(timer);
          waiting.delete(check);
          fn();
        };
        const check = () => {
          for (let i = after; i < messages.length; i++) {
            const m = messages[i];
            if (matches(m, kind)) return finish(() => resolve(m));
          }
          if (closeInfo) {
            const c = closeInfo;
            return finish(() => reject(new Error(`closed with ${c.code} "${c.reason}" before a ${kind} message`)));
          }
        };
        const timer = setTimeout(() => finish(() => reject(new Error(`timeout: no ${kind} message within ${ms} ms`))), ms);
        waiting.add(check);
        check();
      });
    },
    binaries: () => messages.filter((m) => m.kind !== "text"),
    sendBinary: (data) => ws.send(data, { binary: true }),
    sendText: (data) => ws.send(data),
    close: (code) => ws.close(code),
    terminate: () => ws.terminate(),
  };
}

/** A document holding a sync or update message's update section. */
export const docOfSync = (m: Extract<V3Msg, { kind: "sync" | "update" }>): Y.Doc => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, m.update);
  return doc;
};

/** True once a text `saved` message with seq >= `seq` has arrived. */
export const savedUpTo3 = (c: V3Conn, seq: number): boolean =>
  c.messages.some((m) => m.kind === "text" && m.msg.type === "saved" && Number(m.msg.seq ?? 0) >= seq);
