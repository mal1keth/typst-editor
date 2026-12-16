import type { PresenceUser } from "./registry";

/**
 * The collaboration protocol this client speaks, sent as `?v=` on the socket
 * URL. Must match YJS_PROTOCOL_VERSION in apps/server/src/ws/wire.ts;
 * the server closes a socket with any other version with 1008.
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
    }
  | { type: "update"; data: Uint8Array }
  | { type: "restored"; replaced: boolean }
  | { type: "saved"; lineage: string | null; seq: number | undefined; diskHash: string | null }
  | { type: "presence"; users: PresenceUser[] };

// Binary frames (v=3): `tag:u8`, then sections `(len:u32 big-endian, bytes)…`.
// tag 1 `sync`: [header, update, stateVector]; tag 2 `update`: [header, update]
// (relay) or, sent by this client, [header, update(, base)]. A header is a
// UTF-8 JSON object. saved, restored and presence stay JSON text frames.
const TAG_SYNC = 1;
const TAG_UPDATE = 2;

function splitFrame(bytes: Uint8Array): { tag: number; sections: Uint8Array[] } | null {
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
    };
  }
  if (tag === TAG_UPDATE && sections.length === 2) {
    if (!parseHeader(sections[0])) return null;
    return { type: "update", data: sections[1] };
  }
  return null;
}

/**
 * Decodes one frame from the server. Returns null for anything to ignore: a
 * binary frame with a wrong layout, a text frame that is not valid JSON, or
 * a frame with an unknown type.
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
    if (msg.type === "presence") return { type: "presence", users: msg.users ?? [] };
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
  const sections = m.base ? [header, m.data, m.base] : [header, m.data];
  let size = 1;
  for (const section of sections) size += 4 + section.byteLength;
  const frame = new Uint8Array(size);
  const view = new DataView(frame.buffer);
  frame[0] = TAG_UPDATE;
  let pos = 1;
  for (const section of sections) {
    view.setUint32(pos, section.byteLength);
    frame.set(section, pos + 4);
    pos += 4 + section.byteLength;
  }
  return frame;
}

/** The size of a received frame, for the perf marks. */
export function frameSize(frame: unknown): number {
  if (typeof frame === "string") return frame.length;
  if (frame instanceof ArrayBuffer) return frame.byteLength;
  return ArrayBuffer.isView(frame) ? frame.byteLength : 0;
}

/**
 * The query string of the socket URL: `v=` and `session=`, then the share
 * token of an anonymous share-link session, which the server grants
 * permission from.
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

/** Longest `sv` the URL carries; a longer one is left out (a full sync follows). */
const MAX_SV_CHARS = 4096;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
