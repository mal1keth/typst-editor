// Structural checks on a writer's update, before anything is applied (D-028):
// a tab may only add structs under a client ID it owns, and only text.
import * as Y from "yjs";

export type UpdateRefusal = "foreign-client" | "non-text" | "unreadable";

export type CheckResult = { ok: true; claims: number[] } | { ok: false; reason: UpdateRefusal };

export interface CheckOptions {
  /** The name of the document's text root (the only root a writer may add to). */
  textKey: string;
  /** The session that owns a Yjs client ID, if any. */
  ownerOf(client: number): string | undefined;
  /** Whether the document's state vector has an entry for the client. */
  known(client: number): boolean;
  /** The sender's session. */
  session: string;
}

/**
 * Decodes `update` and checks every struct. `claims` are the client IDs the
 * sender newly claims: record them only after the update is applied. Delete
 * sets may refer to any client (ordinary editing deletes others' text).
 */
export function checkUpdate(update: Uint8Array, opts: CheckOptions): CheckResult {
  let structs: Array<Y.Item | Y.GC | Y.Skip | { id: { client: number } }>;
  try {
    structs = Y.decodeUpdate(update).structs;
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  const claims = new Set<number>();
  // Ownership first for every struct, then content: a foreign struct is
  // reported as such even beside non-text content.
  for (const s of structs) {
    const client = s.id.client;
    if (claims.has(client)) continue;
    const owner = opts.ownerOf(client);
    if (owner !== undefined) {
      if (owner !== opts.session) return { ok: false, reason: "foreign-client" };
    } else if (opts.known(client)) {
      return { ok: false, reason: "foreign-client" };
    } else {
      claims.add(client);
    }
  }
  for (const s of structs) {
    if (s instanceof Y.GC || s instanceof Y.Skip) continue;
    if (!(s instanceof Y.Item)) return { ok: false, reason: "non-text" };
    if (!(s.content instanceof Y.ContentString || s.content instanceof Y.ContentDeleted)) {
      return { ok: false, reason: "non-text" };
    }
    if (s.parentSub !== null && s.parentSub !== undefined) return { ok: false, reason: "non-text" };
    // A decoded item has a parent only when it has no origin and no right origin.
    const parent: unknown = s.parent;
    if (parent !== null && parent !== opts.textKey) return { ok: false, reason: "non-text" };
  }
  return { ok: true, claims: [...claims] };
}
