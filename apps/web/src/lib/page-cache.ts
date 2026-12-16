/** Pure helpers for the preview's page cache (no DOM access). */

const MIB = 1024 * 1024;

/** A draw may attach only if its page div is still the live one and is still in the document. */
export function shouldAttach(a: { divAtStart: unknown; divNow: unknown; connected: boolean }): boolean {
  return a.divAtStart === a.divNow && a.connected;
}

export function scaleFor(containerWidth: number, canvasWidth: number): number {
  return containerWidth / canvasWidth;
}

/** Byte cap for cached canvases: lower on touch, narrow, or low-memory devices. */
export function cacheByteCap(env: { coarsePointer: boolean; viewportWidth: number; deviceMemory?: number }): number {
  const small = env.coarsePointer || env.viewportWidth < 768 || (env.deviceMemory !== undefined && env.deviceMemory <= 4);
  return (small ? 32 : 64) * MIB;
}

/** Indices to evict: least recently seen first, never a wanted page, until both caps hold. */
export function pickEvictions(
  entries: Array<{ index: number; bytes: number; lastSeen: number }>,
  wanted: Set<number>,
  caps: { maxPages: number; maxBytes: number },
): number[] {
  let count = entries.length;
  let total = 0;
  for (const e of entries) total += e.bytes;
  const out: number[] = [];
  const candidates = entries.filter((e) => !wanted.has(e.index)).sort((a, b) => a.lastSeen - b.lastSeen);
  for (const e of candidates) {
    if (count <= caps.maxPages && total <= caps.maxBytes) break;
    out.push(e.index);
    count -= 1;
    total -= e.bytes;
  }
  return out;
}

/** Cached pages that must be cleared: another artifact's (unless wanted), or a different page size. */
export function staleToClear(
  entries: Array<{ index: number; artifactId: number; width: number; height: number }>,
  current: { artifactId: number; pages: Array<{ width: number; height: number }> },
  wanted: Set<number>,
): number[] {
  const out: number[] = [];
  for (const e of entries) {
    const p = current.pages[e.index];
    const sizeDiffers = !p || p.width !== e.width || p.height !== e.height;
    if ((e.artifactId !== current.artifactId && !wanted.has(e.index)) || sizeDiffers) out.push(e.index);
  }
  return out;
}
