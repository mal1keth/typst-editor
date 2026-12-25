/**
 * Calls `retry` once: after a pause that grows with the failures so far (2 s up to 30 s), or at once when the browser
 * is online again or the page comes to the front. Returns a function that calls it off.
 */
export function retryLater(failures: number, retry: () => void): () => void {
  const cancel = () => {
    clearTimeout(timer);
    window.removeEventListener("online", now);
    document.removeEventListener("visibilitychange", whenShown);
  };
  const now = () => {
    cancel();
    retry();
  };
  const whenShown = () => {
    if (!document.hidden) now();
  };
  const timer = setTimeout(now, Math.min(1000 * 2 ** failures, 30_000));
  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", whenShown);
  return cancel;
}
