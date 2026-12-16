// What each session's saves are known to be on disk (see savedSeqs below).
// Lives apart from the documents so it outlives them.

/**
 * For each document key, each session's changes known to be on disk:
 * session → highest seq written. A session is one tab's collaboration on one
 * file, across its reconnects. Kept when the document is dropped from memory,
 * so a tab whose socket closed before its `saved` message learns it from its
 * next sync; lost on a restart. Both levels list the least recently updated
 * entry first: at most maxSavedSeqsDocs documents, each with at most
 * MAX_SAVED_SESSIONS_PER_DOC sessions.
 */
const savedSeqs = new Map<string, Map<string, number>>();
const MAX_SAVED_SESSIONS_PER_DOC = 100;
/** Changed only by tests. */
let maxSavedSeqsDocs = 10_000;

/** Records that `session`'s changes up to `seq` are on disk. */
export function recordSaved(key: string, session: string, seq: number): void {
  let saved = savedSeqs.get(key);
  if (!saved) {
    saved = new Map();
    savedSeqs.set(key, saved);
  }
  const previous = saved.get(session);
  if (previous !== undefined && previous >= seq) return;
  // Deleted and set again, so both maps stay in order of last update.
  saved.delete(session);
  saved.set(session, seq);
  dropOldest(saved, MAX_SAVED_SESSIONS_PER_DOC);
  savedSeqs.delete(key);
  savedSeqs.set(key, saved);
  dropOldest(savedSeqs, maxSavedSeqsDocs);
}

/** Drops `map`'s first (least recently updated) entries beyond `max`. */
function dropOldest(map: Map<string, unknown>, max: number): void {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}

/** Test-only: lower the number of documents savedSeqs remembers (10,000 by default). */
export function _setSavedSeqsDocLimitForTests(max: number): void {
  maxSavedSeqsDocs = max;
}

/** `session`'s highest seq known to be on disk for document `key`, if any. */
export function savedSeqOf(key: string, session: string): number | undefined {
  return savedSeqs.get(key)?.get(session);
}

/** Forgets every session's saves (a crash, in tests). */
export function clearSavedSeqs(): void {
  savedSeqs.clear();
}
