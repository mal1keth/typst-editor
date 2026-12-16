// The collaboration wire codec: every message that crosses the socket is
// decoded or encoded here, so the format lives in one place. This file
// imports nothing from yjs-server.ts.

// ── Protocol version ──────────────────────────────────────────────────
/**
 * The collaboration protocol the web client must speak, sent as `?v=` on the
 * socket URL (yjs-route.ts refuses any other). Version 3 sends every Yjs byte
 * in a binary frame (see the frame layout below). Version 2 added the `session`
 * query parameter, the document's lineage and `savedSeq` to `sync`, `seq` to
 * `update`, and the `saved` message; a client without them would double the
 * text when it reconnects to a rebuilt document. The web client has its own
 * copy of this number (collaboration/wire.ts).
 */
export const YJS_PROTOCOL_VERSION = "3";

// ── Incoming message size limit ───────────────────────────────────────
/** Largest incoming WebSocket message accepted (8 MiB). */
export const MAX_WS_MESSAGE_BYTES = 8 * 1024 * 1024;
/** WebSocket close code for "message too big" (RFC 6455). */
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
/** WebSocket close code for "policy violation" (RFC 6455). */
export const WS_CLOSE_POLICY_VIOLATION = 1008;
/** WebSocket close code for "internal error" (RFC 6455). */
export const WS_CLOSE_INTERNAL_ERROR = 1011;
/**
 * WebSocket close code for "try again later" (IANA registry). The client
 * reconnects, with backoff. Sent to a socket that would make the server queue
 * too many full syncs (see sendSync and the refused restores).
 */
export const WS_CLOSE_TRY_AGAIN_LATER = 1013;

export function messageByteLength(data: unknown): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (Array.isArray(data)) {
    return data.reduce((n: number, part) => n + messageByteLength(part), 0);
  }
  return 0;
}

/** A user in a `presence` message. */
export interface PresenceUserInfo {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
  anonymous?: boolean;
}

// ── Binary frames (v=3) ───────────────────────────────────────────────
// `tag:u8`, then sections `(len:u32 big-endian, bytes)…`, no trailing bytes.
// tag 1 `sync` (server to client): [header, update, stateVector]
// tag 2 `update` (client to server): [header, update] or [header, update, base]
// tag 2 `update` (relay, server to client): [header = "{}", update]
// A header is a UTF-8 JSON object.
const TAG_SYNC = 1;
const TAG_UPDATE = 2;

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data) && data.every((p) => ArrayBuffer.isView(p) || p instanceof ArrayBuffer)) {
    return Buffer.concat(data.map((p) => toBytes(p) as Uint8Array));
  }
  return null;
}

function encodeFrame(tag: number, sections: Uint8Array[]): Buffer {
  const parts: Buffer[] = [Buffer.from([tag])];
  for (const section of sections) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(section.byteLength);
    parts.push(len, Buffer.from(section.buffer, section.byteOffset, section.byteLength));
  }
  return Buffer.concat(parts);
}

/** Splits a frame into its tag and sections; null if the layout is wrong. */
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

/** A message from a client, decoded. Yjs bytes are Uint8Array. */
export type ClientMessage =
  | {
      type: "update";
      data: Uint8Array;
      /** The sender's change counter after the changes in `data`. */
      seq?: number;
      /** Set for a restore: the state vector it was built on. */
      base?: Uint8Array;
      /** A restore's disk hash as its tab last knew it. */
      ref?: string;
    }
  /** `message` is the whole parsed message, relayed as it came. */
  | { type: "awareness"; message: unknown }
  /** A frame that a writer must not send (bad layout or header, a text `update`). */
  | { type: "unreadable" };

/**
 * Decodes one frame from a client. Returns null for anything to ignore (a
 * text frame that is not JSON or has an unknown type); `unreadable` for a
 * binary frame that is not a valid `update` and for a text `update`.
 */
export function decodeClientMessage(data: unknown): ClientMessage | null {
  if (typeof data !== "string") {
    const bytes = toBytes(data);
    if (!bytes) return { type: "unreadable" };
    const frame = splitFrame(bytes);
    if (
      !frame ||
      frame.tag !== TAG_UPDATE ||
      (frame.sections.length !== 2 && frame.sections.length !== 3)
    ) {
      return { type: "unreadable" };
    }
    const header = parseHeader(frame.sections[0]);
    if (!header) return { type: "unreadable" };
    // D-023 apply-or-close: a writer's update carries its change counter.
    if (typeof header.seq !== "number" || !Number.isInteger(header.seq) || header.seq < 0) {
      return { type: "unreadable" };
    }
    const base = frame.sections[2];
    return {
      type: "update",
      data: frame.sections[1],
      seq: header.seq,
      base,
      ref: typeof header.ref === "string" ? header.ref : undefined,
    };
  }
  try {
    const msg = JSON.parse(data);
    if (msg.type === "awareness") return { type: "awareness", message: msg };
    if (msg.type === "update") return { type: "unreadable" };
    return null;
  } catch {
    return null;
  }
}

/**
 * The document's whole state, and what a socket needs to know to use it.
 * Fields that are false or absent are left out of the header.
 */
export function encodeSync(m: {
  data: Uint8Array;
  stateVector: Uint8Array;
  lineage: string;
  /** False: `data` is only what the socket's state vector lacked (state-vector sync). */
  full: boolean;
  /** The text on disk as the document knows it. */
  diskHash: string | undefined;
  /** This session's changes known to be on disk, from earlier sockets. */
  savedSeq: number | undefined;
  /** The file was not on disk when this socket opened. */
  missing: boolean;
  /** This socket's updates are ignored, so it must not wait on one. */
  readOnly: boolean;
}): Buffer {
  const header = JSON.stringify({
    lineage: m.lineage,
    full: m.full,
    diskHash: m.diskHash,
    savedSeq: m.savedSeq,
    missing: m.missing || undefined,
    readOnly: m.readOnly || undefined,
  });
  return encodeFrame(TAG_SYNC, [Buffer.from(header), m.data, m.stateVector]);
}

/** What integrated of another socket's update, for the sockets on the file. */
export function encodeUpdate(data: Uint8Array): Buffer {
  return encodeFrame(TAG_UPDATE, [Buffer.from("{}"), data]);
}

/** Which text is on disk and, if `seq` is given, that a session's changes up to it are. */
export function encodeSaved(m: {
  lineage: string;
  diskHash: string | undefined;
  seq: number | undefined;
}): string {
  return JSON.stringify({ type: "saved", lineage: m.lineage, diskHash: m.diskHash, seq: m.seq });
}

/** The answer to an accepted restore. */
export function encodeRestored(replaced: boolean): string {
  return JSON.stringify({ type: "restored", replaced });
}

export function encodePresence(users: PresenceUserInfo[]): string {
  return JSON.stringify({ type: "presence", users });
}

/** An awareness message, relayed as the sender's parsed message. */
export function encodeAwareness(message: unknown): string {
  return JSON.stringify(message);
}
