// The collaboration wire codec: every message that crosses the socket is
// decoded or encoded here, so the format lives in one place. This file
// imports nothing from yjs-server.ts.

// ── Protocol version ──────────────────────────────────────────────────
/**
 * The collaboration protocol the web client must speak, sent as `?v=` on the
 * socket URL (yjs-route.ts refuses any other). Version 2 added the `session`
 * query parameter, the document's lineage and `savedSeq` to `sync`, `seq` to
 * `update`, and the `saved` message; a client without them would double the
 * text when it reconnects to a rebuilt document. The web client has its own
 * copy of this number (collaboration/wire.ts).
 */
export const YJS_PROTOCOL_VERSION = "2";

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
  | { type: "awareness"; message: unknown };

/**
 * Decodes one frame from a client. Returns null for anything to ignore: a
 * frame that is not valid JSON, has an unknown type, or an `update` whose
 * `data` (or `base`, if present) is not an array of bytes.
 */
export function decodeClientMessage(data: unknown): ClientMessage | null {
  try {
    const msg = JSON.parse(String(data));
    if (msg.type === "update") {
      // Byte arrays only (`new Uint8Array(n)` of a number n allocates n bytes).
      if (!Array.isArray(msg.data) || (msg.base !== undefined && !Array.isArray(msg.base))) {
        return null;
      }
      return {
        type: "update",
        data: new Uint8Array(msg.data),
        seq: typeof msg.seq === "number" ? msg.seq : undefined,
        base: msg.base !== undefined ? new Uint8Array(msg.base) : undefined,
        ref: typeof msg.ref === "string" ? msg.ref : undefined,
      };
    }
    if (msg.type === "awareness") return { type: "awareness", message: msg };
    return null;
  } catch {
    return null;
  }
}

/**
 * The document's whole state, and what a socket needs to know to use it.
 * Fields that are false or absent are left out of the message.
 */
export function encodeSync(m: {
  data: Uint8Array;
  lineage: string;
  /** The text on disk as the document knows it. */
  diskHash: string | undefined;
  /** This session's changes known to be on disk, from earlier sockets. */
  savedSeq: number | undefined;
  /** The file was not on disk when this socket opened. */
  missing: boolean;
  /** This socket's updates are ignored, so it must not wait on one. */
  readOnly: boolean;
}): string {
  return JSON.stringify({
    type: "sync",
    data: Array.from(m.data),
    lineage: m.lineage,
    diskHash: m.diskHash,
    savedSeq: m.savedSeq,
    missing: m.missing || undefined,
    readOnly: m.readOnly || undefined,
  });
}

/** What integrated of another socket's update, for the sockets on the file. */
export function encodeUpdate(data: Uint8Array): string {
  return JSON.stringify({ type: "update", data: Array.from(data) });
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
