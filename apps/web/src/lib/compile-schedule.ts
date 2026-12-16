// Compile scheduling: how long to wait before a compile (pure).

/** Shortest wait before a compile that follows a keystroke. */
export const COMPILE_DELAY_MIN_MS = 30;
/** Longest wait before a compile. */
export const COMPILE_DELAY_MAX_MS = 250;
/** Share of the last compile's duration used as the wait. */
export const COMPILE_DELAY_FACTOR = 0.5;

/** Wait before the next compile: 0 for a first compile or an unknown cost, else half the last compile time within the min/max. */
export function compileDelay(lastCompileMs: number | null, first: boolean): number {
  if (first || lastCompileMs == null) return 0;
  return Math.min(
    COMPILE_DELAY_MAX_MS,
    Math.max(COMPILE_DELAY_MIN_MS, Math.round(lastCompileMs * COMPILE_DELAY_FACTOR)),
  );
}

/** What to do after a compiler trap: the worker is always replaced; an automatic recompile happens for the first two traps in a row. */
export function trapAction(recoveriesSoFar: number): { resetWorker: true; autoRecompile: boolean } {
  return { resetWorker: true, autoRecompile: recoveriesSoFar < 2 };
}
