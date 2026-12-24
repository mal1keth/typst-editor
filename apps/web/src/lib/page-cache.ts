/** Pure helpers for the preview's page cache (no DOM access). */

/** A draw may attach only if its page div is still the live one and is still in the document. */
export function shouldAttach(a: { divAtStart: unknown; divNow: unknown; connected: boolean }): boolean {
  return a.divAtStart === a.divNow && a.connected;
}

/** Cached pages that must be cleared: one whose index no longer exists, or (unless wanted) another artifact's or a different page size. */
export function staleToClear(
  entries: Array<{ index: number; artifactId: number; width: number; height: number }>,
  current: { artifactId: number; pages: Array<{ width: number; height: number }> },
  wanted: Set<number>,
): number[] {
  const out: number[] = [];
  for (const e of entries) {
    const p = current.pages[e.index];
    const sizeDiffers = !!p && (p.width !== e.width || p.height !== e.height);
    // A wanted page keeps its canvas until the redraw replaces it, even if its size changed.
    if (!p || (!wanted.has(e.index) && (e.artifactId !== current.artifactId || sizeDiffers))) out.push(e.index);
  }
  return out;
}
