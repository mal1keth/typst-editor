// Structural checks on a writer's update, before anything is applied (D-028,
// D-030): bounded structure, a tab may only add structs under a client ID it
// owns, and only text.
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

/** No struct or deleted range may end past this clock (D-030 items 2, 3). */
export const MAX_CLOCK = 2 ** 31;
/** Distinct struct clients one update may hold. */
export const MAX_STRUCT_CLIENTS = 4;
/** Sum of the lengths of one update's GC structs. */
export const MAX_GC_LENGTH = 8_388_608;
/** Deleted ranges one update may hold, over all clients. */
export const MAX_DELETE_RANGES = 100_000;

type DeleteSet = ReturnType<typeof Y.decodeUpdate>["ds"];

const UNREADABLE: CheckResult = { ok: false, reason: "unreadable" };

/**
 * Whether a delete set is well formed: per client, ranges strictly increasing
 * and not overlapping, every range ending at or before MAX_CLOCK, and at most
 * MAX_DELETE_RANGES ranges in all. Overlapping ranges cost ranges × structs
 * to apply.
 */
function deleteSetOk(ds: DeleteSet): boolean {
  let ranges = 0;
  for (const items of ds.clients.values()) {
    ranges += items.length;
    if (ranges > MAX_DELETE_RANGES) return false;
    let end = 0;
    for (const { clock, len } of items) {
      if (clock < end) return false;
      end = clock + len;
      if (end > MAX_CLOCK) return false;
    }
  }
  return true;
}

/**
 * Decodes `update` and checks every struct and the delete set. `claims` are
 * the client IDs the sender newly claims: record them only after the update
 * is applied, and only those the document then has. Delete sets may refer to
 * any client (ordinary editing deletes others' text).
 */
export function checkUpdate(update: Uint8Array, opts: CheckOptions): CheckResult {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return UNREADABLE;
  }
  const { structs, ds } = decoded;

  // Bounded structure first (D-030): no Skip (the web client never sends
  // one), no clock past MAX_CLOCK, few clients, bounded GC lengths.
  const clients = new Set<number>();
  let gcLength = 0;
  for (const s of structs) {
    if (s instanceof Y.Skip) return UNREADABLE;
    if (s.id.clock + s.length > MAX_CLOCK) return UNREADABLE;
    if (s instanceof Y.GC) {
      gcLength += s.length;
      if (gcLength > MAX_GC_LENGTH) return UNREADABLE;
    }
    clients.add(s.id.client);
    if (clients.size > MAX_STRUCT_CLIENTS) return UNREADABLE;
  }
  if (!deleteSetOk(ds)) return UNREADABLE;

  const claims = new Set<number>();
  // Ownership first for every struct, then content: a foreign struct is
  // reported as such even beside non-text content.
  for (const client of clients) {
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
    if (s instanceof Y.GC) continue;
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
