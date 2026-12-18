/** Glyph mask for the hover highlight: an opaque copy of a box of page pixels with the glyphs recoloured. Pure: no DOM. */

export const INK = [0xf7, 0x5c, 0x2f] as const;

/** Differences up to this per channel count as background (anti-aliasing noise, near-equal fills). */
const NOISE = 8;

/**
 * RGBA in, RGBA out, opaque everywhere. Coverage c is how far a pixel is from the box's background,
 * scaled so the strongest ink in the box is 1. Background pixels (c = 0) are copied unchanged;
 * every other pixel becomes bg + (ink − bg)·c, so anti-aliased edges blend into ink, not black.
 * Nothing is transparent because the overlay canvas is resampled separately from the page canvas:
 * through any transparent or partly transparent pixel, the page's dark edge pixels show at every
 * boundary (as a grey rim or speckles). An opaque copy of the box hides the page completely there.
 * The background is the most common colour, not the lightest, so a coloured fill reads as
 * background and light text on a dark fill still counts as ink. Source alpha is ignored: the page
 * canvas is opaque.
 */
export function glyphMask(
  src: Uint8ClampedArray,
  ink: readonly [number, number, number],
): Uint8ClampedArray<ArrayBuffer> {
  const n = src.length >> 2;
  const out = new Uint8ClampedArray(src.length);
  if (n === 0) return out;

  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const key = (src[o] << 16) | (src[o + 1] << 8) | src[o + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let bg = 0;
  let best = -1;
  for (const [key, count] of counts) {
    if (count > best || (count === best && lightness(key) > lightness(bg))) {
      bg = key;
      best = count;
    }
  }
  const bgR = bg >> 16;
  const bgG = (bg >> 8) & 0xff;
  const bgB = bg & 0xff;

  const dist = new Uint8Array(n);
  let dmax = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const d = Math.max(Math.abs(src[o] - bgR), Math.abs(src[o + 1] - bgG), Math.abs(src[o + 2] - bgB));
    dist[i] = d;
    if (d > dmax) dmax = d;
  }

  const span = dmax - NOISE;
  const bgRgb = [bgR, bgG, bgB];
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const c = span > 0 ? Math.min(Math.max(dist[i] - NOISE, 0), span) / span : 0;
    for (let k = 0; k < 3; k++) out[o + k] = c > 0 ? Math.round(bgRgb[k] + (ink[k] - bgRgb[k]) * c) : src[o + k];
    out[o + 3] = 255;
  }
  return out;
}

function lightness(rgb: number): number {
  return (rgb >> 16) + ((rgb >> 8) & 0xff) + (rgb & 0xff);
}
