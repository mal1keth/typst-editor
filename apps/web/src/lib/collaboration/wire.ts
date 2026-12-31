import { base64url } from "@/lib/base64url";
import type { Position, Selection } from "./cursors";
import type { PresenceUser } from "./registry";

/**
 * The collaboration protocol this client speaks, sent as `?v=` on the socket
 * URL (D-211: the Rust server accepts 2 and 3; this client speaks only 3).
 * The server closes a socket with a version it does not speak with 1008.
 */
export const PROTOCOL_VERSION = "3";

/**
 * A message from the server, decoded: Yjs bytes as Uint8Array, optional
 * fields read with the same type checks the handlers always applied.
 */
export type ServerMessage =
  | {
      type: "sync";
      data: Uint8Array;
      /** `Y.encodeStateVector` of the server's document when it sent this. */
      stateVector: Uint8Array;
      savedSeq: number | undefined;
      readOnly: boolean;
      /** False: `data` is a diff against the state vector this tab sent in the URL. */
      full: boolean;
      lineage: string | null;
      missing: boolean;
      diskHash: string | null;
      /** D-203: the server sends `applied` on this socket. */
      ackApplied: boolean;
      /** D-202: the server's recovery file times (unix ms), unchecked; null if absent. */
      recovery: unknown[] | null;
    }
  | {
      type: "update";
      data: Uint8Array;
      /** D-204: the relay of what a restore integrated, and whether it replaced text. */
      restore: boolean;
      replaced: boolean;
    }
  | { type: "restored"; replaced: boolean }
  | { type: "saved"; lineage: string | null; seq: number | undefined; diskHash: string | null }
  | { type: "applied"; seq: number | undefined }
  | { type: "presence"; users: PresenceUser[] }
  /** D-502: another socket's cursor (null: it shows none), with the server's word for who that is. */
  | { type: "awareness"; from: number; userId: string | null; name: string; selection: Selection | null }
  /** D-502: whether someone else has the file open, and the `from` whose cursor is gone. */
  | { type: "peers"; others: boolean; left: number | undefined }
  /** D-540: this thread's comments changed; null: any may have. */
  | { type: "comments"; thread: number | null }
  | {
      type: "recovery";
      at: unknown;
      text: string | undefined;
      gone: boolean;
      error: string | undefined;
    };

// Binary frames (v=3): `tag:u8`, then sections `(len:u32 big-endian, bytes)…`.
// tag 1 `sync`: [header, update, stateVector]; tag 2 `update`: [header, update]
// (relay) or, sent by this client, [header, update(, base)]. A header is a
// UTF-8 JSON object. saved, applied, restored, presence, awareness,
// peers, comments and recovery stay JSON text frames.
export const TAG_SYNC = 1;
export const TAG_UPDATE = 2;

/**
 * Splits a binary frame into its tag and sections; null for an empty frame,
 * a truncated length, or a section length past the end.
 */
export function splitFrame(bytes: Uint8Array): { tag: number; sections: Uint8Array[] } | null {
  if (bytes.byteLength < 1) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sections: Uint8Array[] = [];
  let pos = 1;
  while (pos < bytes.byteLength) {
    if (pos + 4 > bytes.byteLength) return null;
    const len = view.getUint32(pos);
    pos += 4;
    if (len > bytes.byteLength - pos) return null;
    sections.push(bytes.subarray(pos, pos + len));
    pos += len;
  }
  return { tag: bytes[0], sections };
}

/** Encodes a binary frame: `tag`, then each section with its u32 big-endian length. */
export function encodeFrame(tag: number, sections: Uint8Array[]): Uint8Array {
  let size = 1;
  for (const section of sections) size += 4 + section.byteLength;
  const frame = new Uint8Array(size);
  const view = new DataView(frame.buffer);
  frame[0] = tag;
  let pos = 1;
  for (const section of sections) {
    view.setUint32(pos, section.byteLength);
    frame.set(section, pos + 4);
    pos += 4 + section.byteLength;
  }
  return frame;
}

function parseHeader(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (header === null || typeof header !== "object" || Array.isArray(header)) return null;
    return header as Record<string, unknown>;
  } catch {
    return null;
  }
}

function decodeBinary(data: ArrayBuffer | ArrayBufferView): ServerMessage | null {
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const frame = splitFrame(bytes);
  if (!frame) return null;
  const { tag, sections } = frame;
  if (tag === TAG_SYNC && sections.length === 3) {
    const header = parseHeader(sections[0]);
    if (!header) return null;
    return {
      type: "sync",
      data: sections[1],
      stateVector: sections[2],
      savedSeq: typeof header.savedSeq === "number" ? header.savedSeq : undefined,
      readOnly: header.readOnly === true,
      full: header.full !== false,
      lineage: typeof header.lineage === "string" ? header.lineage : null,
      missing: header.missing === true,
      diskHash: typeof header.diskHash === "string" ? header.diskHash : null,
      ackApplied: header.ackApplied === true,
      recovery: Array.isArray(header.recovery) ? header.recovery : null,
    };
  }
  if (tag === TAG_UPDATE && sections.length === 2) {
    const header = parseHeader(sections[0]);
    if (!header) return null;
    return {
      type: "update",
      data: sections[1],
      restore: header.restore === true,
      replaced: header.replaced === true,
    };
  }
  return null;
}

/**
 * A longer awareness message is ignored. The server takes back only the cursors it could keep (3 KiB of UTF-8,
 * MAX_KEPT_CURSOR), so this must stay a third of that at most.
 */
const MAX_AWARENESS_CHARS = 1024;

/** A position another client sent, or undefined if it is not one. */
function position(v: unknown): Position | undefined {
  if (v === null) return null;
  const id = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  return Array.isArray(v) && v.length === 2 && id(v[0]) && id(v[1]) ? [v[0], v[1]] : undefined;
}

/**
 * Decodes one frame from the server. Returns null for anything to ignore: a
 * binary frame with a wrong layout, a text frame that is not valid JSON, or
 * a frame with an unknown type (a JSON `sync` or `update` is v2's, never v3's).
 */
export function decodeServerMessage(data: unknown): ServerMessage | null {
  if (typeof data !== "string") {
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return decodeBinary(data);
    return null;
  }
  try {
    const msg = JSON.parse(data);
    if (msg === null || typeof msg !== "object") return null;
    if (msg.type === "restored") return { type: "restored", replaced: msg.replaced === true };
    if (msg.type === "saved") {
      return {
        type: "saved",
        lineage: typeof msg.lineage === "string" ? msg.lineage : null,
        seq: typeof msg.seq === "number" ? msg.seq : undefined,
        diskHash: typeof msg.diskHash === "string" ? msg.diskHash : null,
      };
    }
    if (msg.type === "applied") {
      return { type: "applied", seq: typeof msg.seq === "number" ? msg.seq : undefined };
    }
    if (msg.type === "presence") return { type: "presence", users: msg.users ?? [] };
    if (msg.type === "peers") {
      return { type: "peers", others: msg.others === true, left: typeof msg.left === "number" ? msg.left : undefined };
    }
    if (msg.type === "awareness") {
      if (data.length > MAX_AWARENESS_CHARS || typeof msg.from !== "number") return null;
      let selection: Selection | null = null;
      if (msg.selection !== null) {
        const [anchor, head] = [position(msg.selection?.anchor), position(msg.selection?.head)];
        if (anchor === undefined || head === undefined) return null;
        selection = { anchor, head };
      }
      return {
        type: "awareness",
        from: msg.from,
        userId: typeof msg.userId === "string" ? msg.userId : null,
        name: String(msg.name),
        selection,
      };
    }
    if (msg.type === "comments") return { type: "comments", thread: typeof msg.thread === "number" ? msg.thread : null };
    if (msg.type === "recovery") {
      return {
        type: "recovery",
        at: msg.at,
        text: typeof msg.text === "string" ? msg.text : undefined,
        gone: msg.gone === true,
        error: typeof msg.error === "string" ? msg.error : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Encodes an `update` frame, tagged with the local changes it includes
 * (`seq`); with `base` (the state vector it was built on), a restore, which
 * may also carry `ref`.
 */
export function encodeUpdate(m: {
  data: Uint8Array;
  seq: number;
  base?: Uint8Array;
  ref?: string;
}): Uint8Array {
  const header = new TextEncoder().encode(
    JSON.stringify({ seq: m.seq, ...(m.base && m.ref !== undefined ? { ref: m.ref } : {}) }),
  );
  return encodeFrame(TAG_UPDATE, m.base ? [header, m.data, m.base] : [header, m.data]);
}

/** The size of a received frame, for the perf marks. */
export function frameSize(frame: unknown): number {
  if (typeof frame === "string") return frame.length;
  if (frame instanceof ArrayBuffer) return frame.byteLength;
  return ArrayBuffer.isView(frame) ? frame.byteLength : 0;
}

/** Longest `sv` the URL carries; a longer one is left out (a full sync follows). */
export const MAX_SV_CHARS = 4096;

/**
 * The query string of the socket URL: `v=` and `session=`, then the share
 * token of an anonymous share-link session, which the server grants
 * permission from, then (`resume`) the lineage and state vector this tab
 * would merge a diff sync into.
 */
export function socketQuery(
  session: string,
  shareToken?: string,
  resume?: { lineage: string; sv: Uint8Array },
): string {
  let query = `v=${PROTOCOL_VERSION}&session=${session}`;
  if (shareToken) query += `&shareToken=${encodeURIComponent(shareToken)}`;
  if (resume) {
    const sv = base64url(resume.sv);
    if (sv.length <= MAX_SV_CHARS) query += `&lineage=${encodeURIComponent(resume.lineage)}&sv=${sv}`;
  }
  return query;
}
