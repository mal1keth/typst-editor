// Compile scheduling: how long to wait before a compile, and when to wait for typing to pause (pure).

/** Shortest wait before a compile that follows a keystroke. */
export const COMPILE_DELAY_MIN_MS = 30;
/** Longest wait before a compile. */
export const COMPILE_DELAY_MAX_MS = 250;
/** Share of the last compile's duration used as the wait. */
export const COMPILE_DELAY_FACTOR = 0.5;
/** Main-thread render-doc open time above which a commit waits for typing to pause. */
export const TYPING_WAIT_MIN_MAIN_THREAD_MS = 50;

/** Wait before the next compile: 0 for a first compile or an unknown cost, else half the last compile time within the min/max. */
export function compileDelay(lastCompileMs: number | null, first: boolean): number {
  if (first || lastCompileMs == null) return 0;
  return Math.min(
    COMPILE_DELAY_MAX_MS,
    Math.max(COMPILE_DELAY_MIN_MS, Math.round(lastCompileMs * COMPILE_DELAY_FACTOR)),
  );
}

/** Whether a commit should wait for typing to pause: only when the last main-thread commit was costly. */
export function shouldWaitForTyping(lastMainThreadMs: number | null): boolean {
  return lastMainThreadMs != null && lastMainThreadMs > TYPING_WAIT_MIN_MAIN_THREAD_MS;
}
