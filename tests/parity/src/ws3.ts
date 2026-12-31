// A raw protocol v3 client of /ws/yjs (binary frames, D-223), shared by the v3 parity rows. The codec is
// written from "Wire format v3" in docs/reconnect-duplication-2026-12-04.md; it uses no server code.
import * as Y from "yjs";
import type { TestServer } from "./server.js";
import { openSocket, type Socket, socketPath } from "./socket.js";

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

/** `next(kind)` is the first binary message of `kind`, or text message of type `kind`. */
export interface V3Conn extends Socket<V3Msg> {
  /** Binary messages received. */
  binaries(): V3Msg[];
  sendBinary(data: Uint8Array): void;
  sendText(data: string): void;
  close(code: number): void;
}

export interface V3Options {
  cookie?: string;
  shareToken?: string;
  session?: string;
  /** `?v=`: "3" by default. */
  v?: string;
  lineage?: string;
  sv?: string;
  /** X-Real-IP (loopback is a trusted proxy). */
  realIp?: string;
  autoPong?: boolean;
}

function readV3(data: Buffer, isBinary: boolean): V3Msg {
  if (!isBinary) {
    const text = data.toString("utf-8");
    let msg: { type: string; [k: string]: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      msg = { type: "<unparsed>", text };
    }
    // Text reaches a v3 tab only as binary frames; the web client ignores a JSON one, and shows the old text (#105).
    if (msg.type === "sync" || msg.type === "update") throw new Error(`the server sent a v3 socket a JSON ${msg.type} frame`);
    return { kind: "text", msg };
  }
  const s = split(data);
  if (s === null || (s.tag !== 1 && s.tag !== 2) || s.sections.length < 1) {
    throw new Error("the server sent a binary frame with a bad layout");
  }
  const headerText = Buffer.from(s.sections[0]).toString("utf-8");
  return {
    kind: s.tag === 1 ? "sync" : "update",
    header: JSON.parse(headerText) as Record<string, unknown>,
    headerText,
    update: s.sections[1] ?? new Uint8Array(0),
    ...(s.tag === 1 ? { stateVector: s.sections[2] } : {}),
  };
}

export function connectV3(server: TestServer, projectId: string, file: string, o: V3Options = {}): V3Conn {
  const { session, shareToken, lineage, sv, cookie, realIp, autoPong } = o;
  const query = { v: o.v ?? "3", session, shareToken, lineage, sv };
  const typeOf = (m: V3Msg) => (m.kind === "text" ? m.msg.type : m.kind);
  const s = openSocket(server, { path: socketPath(projectId, file), query, cookie, realIp, autoPong }, readV3, typeOf);
  return {
    ...s,
    binaries: () => s.messages.filter((m) => m.kind !== "text"),
    sendBinary: (data) => s.ws.send(data, { binary: true }),
    sendText: (data) => s.ws.send(data),
    close: (code) => s.ws.close(code),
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
