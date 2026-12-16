import type { PresenceUser } from "./registry";

/**
 * The collaboration protocol this client speaks, sent as `?v=` on the socket
 * URL. Must match YJS_PROTOCOL_VERSION in apps/server/src/ws/wire.ts;
 * the server closes a socket with any other version with 1008.
 */
export const PROTOCOL_VERSION = "2";

/**
 * A message from the server, decoded: Yjs bytes as Uint8Array, optional
 * fields read with the same type checks the handlers always applied.
 */
export type ServerMessage =
  | {
      type: "sync";
      data: Uint8Array;
      savedSeq: number | undefined;
      readOnly: boolean;
      lineage: string | null;
      missing: boolean;
      diskHash: string | null;
    }
  | { type: "update"; data: Uint8Array }
  | { type: "restored"; replaced: boolean }
  | { type: "saved"; lineage: string | null; seq: number | undefined; diskHash: string | null }
  | { type: "presence"; users: PresenceUser[] };

/**
 * Decodes one frame from the server. Returns null for anything to ignore: a
 * frame that is not valid JSON, or has an unknown type.
 */
export function decodeServerMessage(data: unknown): ServerMessage | null {
  try {
    const msg = JSON.parse(data as string);
    if (msg === null || typeof msg !== "object") return null;
    if (msg.type === "sync") {
      return {
        type: "sync",
        data: new Uint8Array(msg.data),
        savedSeq: typeof msg.savedSeq === "number" ? msg.savedSeq : undefined,
        readOnly: msg.readOnly === true,
        lineage: typeof msg.lineage === "string" ? msg.lineage : null,
        missing: msg.missing === true,
        diskHash: typeof msg.diskHash === "string" ? msg.diskHash : null,
      };
    }
    if (msg.type === "update") return { type: "update", data: new Uint8Array(msg.data) };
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
 * Encodes an `update`, tagged with the local changes it includes (`seq`);
 * with `base` (the state vector it was built on), a restore, which may also
 * carry `ref`.
 */
export function encodeUpdate(m: {
  data: Uint8Array;
  seq: number;
  base?: Uint8Array;
  ref?: string;
}): string {
  return JSON.stringify({
    type: "update",
    data: Array.from(m.data),
    seq: m.seq,
    ...(m.base ? { base: Array.from(m.base) } : {}),
    ...(m.base && m.ref !== undefined ? { ref: m.ref } : {}),
  });
}

/** The size of a received frame, for the perf marks. */
export function frameSize(frame: unknown): number {
  return (frame as string).length;
}

/**
 * The query string of the socket URL: `v=` and `session=`, then the share
 * token of an anonymous share-link session, which the server grants
 * permission from.
 */
export function socketQuery(session: string, shareToken?: string): string {
  const query = `v=${PROTOCOL_VERSION}&session=${session}`;
  return shareToken ? `${query}&shareToken=${encodeURIComponent(shareToken)}` : query;
}
