// Pure maths for the scale (canvas px per pt) preview pages are drawn at.
// A page is drawn at the device pixels it shows at: panel density times zoom
// times DPR. Above 100%, a page whose whole canvas would pass
// OVERLAY_MIN_PIXELS stays at its 100% scale, and a sharp overlay covers just
// the part of the page in view. Only a few pages stay rendered: the ones on
// screen, which are sharp, plus neighbours as cheap copies.

/** Cap for a visible page that isn't sharp; also the fallback for bad input and the staleToClear size key. */
export const BASE_PIXEL_PER_PT = 2;

/** Scale of the cheap copy kept for a page off screen. */
export const CHEAP_PIXEL_PER_PT = 1;

/** The lowest scale a page is drawn at. */
export const MIN_PIXEL_PER_PT = 1;

/** Above 100%, a whole-page canvas larger than this (in px) stays at its 100% scale under an overlay. */
export const OVERLAY_MIN_PIXELS = 4_000_000;

/** Cap for one canvas, whole page or overlay: about 16 MP (Safari's canvas area limit is 16,777,216). */
export const MAX_CANVAS_PIXELS = 16_000_000;

/** How long zoom, scroll and panel size must hold still before pages are redrawn. */
export const SETTLE_MS = 150;

/** Rendered pages kept in total; more only while more are on screen. */
export const KEEP_PAGES = 3;

/** Devices reporting this much memory or less (navigator.deviceMemory, in GB) get the lower limits of deviceLimits. */
export const LOW_MEMORY_GB = 4;

/** Which pages are sharp: every page on screen, or only the main one (covering most of the view). */
export type SharpMode = "visible" | "main";

/** The default sharp mode; the owner may switch it (see sharpPagesMode for the override). */
export const SHARP_PAGES: SharpMode = "visible";

interface PageSize {
  width: number;
  height: number;
}

/** A window on a page canvas, in device px on the canvas grid. */
export interface CanvasWindow {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Canvas size in px for a page (pt) drawn at `ppp`, rounded up. */
export function canvasSize(page: PageSize, ppp: number): PageSize {
  return { width: Math.ceil(page.width * ppp), height: Math.ceil(page.height * ppp) };
}

/**
 * Device px per pt for a page `pageWidth` pt wide shown in a panel
 * `containerWidth` CSS px wide, at `zoom` and `dpr`. Rounded up to
 * eighth-octave steps (about 9% apart; 1, 2, 4 and 8 are on the grid) so a
 * small resize or zoom change doesn't redraw, and at least MIN_PIXEL_PER_PT.
 */
export function renderScale(containerWidth: number, pageWidth: number, zoom: number, dpr: number): number {
  if (![containerWidth, pageWidth, zoom, dpr].every((n) => Number.isFinite(n) && n > 0)) return BASE_PIXEL_PER_PT;
  const x = (containerWidth / pageWidth) * zoom * dpr;
  return Math.max(MIN_PIXEL_PER_PT, 2 ** (Math.ceil(Math.log2(x) * 8 - 1e-9) / 8));
}

/** The largest scale, in steps of 0.01, whose canvas stays within `maxPixels`; 0 for bad input. */
export function maxScaleFor(page: PageSize, maxPixels = MAX_CANVAS_PIXELS): number {
  const { width: w, height: h } = page;
  if (![w, h, maxPixels].every((n) => Number.isFinite(n) && n > 0)) return 0;
  let s = Math.floor(Math.sqrt(maxPixels / (w * h)) * 100) / 100;
  while (s > 0 && Math.ceil(w * s) * Math.ceil(h * s) > maxPixels) s = Math.round(s * 100 - 1) / 100;
  return Math.max(0, s);
}

/**
 * The whole-page scale, from `s` (the scale at the current zoom) and `s1` (at
 * zoom 1): `s` at or below 100%, or while the canvas stays within
 * OVERLAY_MIN_PIXELS; otherwise `s1`. Either way at most the MAX_CANVAS_PIXELS
 * cap (no MIN_PIXEL_PER_PT floor there: a giant page may draw below 1).
 */
export function pageScale(page: PageSize, s: number, s1: number): number {
  const c = canvasSize(page, s);
  const scale = s <= s1 || c.width * c.height <= OVERLAY_MIN_PIXELS ? s : s1;
  const cap = maxScaleFor(page, MAX_CANVAS_PIXELS);
  return cap > 0 ? Math.min(scale, cap) : scale;
}

/** True when the whole page is drawn below `s`, so the part in view needs an overlay. */
export function needsOverlay(page: PageSize, s: number, s1: number): boolean {
  return pageScale(page, s, s1) < s;
}

/**
 * The overlay window for a page: the part of the page in view, grown by
 * `margin` of the view on each side, on the canvas grid at `ppp`. `view` and
 * `pageBox` are in unzoomed content px. Null when the page is out of view or
 * the window is over `maxPixels` even with no margin.
 */
export function overlayWindow(o: {
  view: { left: number; top: number; width: number; height: number };
  pageBox: { left: number; top: number; width: number };
  page: PageSize;
  ppp: number;
  margin: number;
  maxPixels?: number;
}): CanvasWindow | null {
  const { view, pageBox, page, ppp, margin } = o;
  const maxPixels = o.maxPixels ?? MAX_CANVAS_PIXELS;
  const nums = [
    view.left, view.top, view.width, view.height,
    pageBox.left, pageBox.top, pageBox.width,
    page.width, page.height, ppp, margin, maxPixels,
  ];
  if (!nums.every(Number.isFinite)) return null;
  if (pageBox.width <= 0 || page.width <= 0 || page.height <= 0 || ppp <= 0) return null;
  const pxPerPt = pageBox.width / page.width;
  const pageBottom = pageBox.top + page.height * pxPerPt;
  const left = Math.max(view.left, pageBox.left);
  const right = Math.min(view.left + view.width, pageBox.left + pageBox.width);
  const top = Math.max(view.top, pageBox.top);
  const bottom = Math.min(view.top + view.height, pageBottom);
  if (right <= left || bottom <= top) return null;

  const snap = (m: number): CanvasWindow => {
    const mx = (Math.max(0, m) * view.width) / pxPerPt;
    const my = (Math.max(0, m) * view.height) / pxPerPt;
    const x0 = Math.max(0, (left - pageBox.left) / pxPerPt - mx);
    const y0 = Math.max(0, (top - pageBox.top) / pxPerPt - my);
    const x1 = Math.min(page.width, (right - pageBox.left) / pxPerPt + mx);
    const y1 = Math.min(page.height, (bottom - pageBox.top) / pxPerPt + my);
    const x = Math.floor(x0 * ppp);
    const y = Math.floor(y0 * ppp);
    const r = Math.min(Math.ceil(x1 * ppp), Math.ceil(page.width * ppp));
    const b = Math.min(Math.ceil(y1 * ppp), Math.ceil(page.height * ppp));
    return { x, y, width: r - x, height: b - y };
  };
  const fits = (w: CanvasWindow) => w.width > 0 && w.height > 0 && w.width * w.height <= maxPixels;

  const win = snap(margin);
  if (fits(win)) return win;
  const tight = snap(0);
  return fits(tight) ? tight : null;
}

/** True when `inner` lies inside `outer`. */
export function containsWindow(outer: CanvasWindow, inner: CanvasWindow): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/**
 * Up to `count` off-screen pages: nearest first, leaning forward (the page
 * after the view, the one before, two after, two before, ...), skipping pages
 * outside the document and visible ones.
 */
export function aheadPages(visible: number[], pageCount: number, count: number): number[] {
  if (visible.length === 0) return [];
  const shown = new Set(visible);
  const lo = Math.min(...visible);
  const hi = Math.max(...visible);
  const out: number[] = [];
  for (let k = 1; out.length < count && (hi + k < pageCount || lo - k >= 0); k++) {
    for (const i of [hi + k, lo - k]) {
      if (out.length < count && i >= 0 && i < pageCount && !shown.has(i)) out.push(i);
    }
  }
  return out;
}

/**
 * The pages to keep rendered: the visible ones (ascending), then off-screen
 * pages up to `count` in all. With nothing visible, `fallback` and one page on
 * each side, at most `count` of them (the next page before the previous one).
 */
export function keepPages(visible: number[], pageCount: number, fallback: number, count = KEEP_PAGES): number[] {
  if (visible.length === 0) {
    const near = [fallback, fallback + 1, fallback - 1].filter((i) => i >= 0 && i < pageCount);
    return near.slice(0, Math.max(1, count)).sort((a, b) => a - b);
  }
  const shown = [...visible].sort((a, b) => a - b);
  return [...shown, ...aheadPages(shown, pageCount, Math.max(0, count - shown.length))];
}

/**
 * Limits for the device: with `deviceMemory` (GB) at most LOW_MEMORY_GB, keep 2
 * pages and cap the sharp scale at 2.5 px/pt; otherwise (including unknown)
 * the defaults.
 */
export function deviceLimits(deviceMemory: number | undefined): { keepPages: number; maxSharpScale: number } {
  const low =
    typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory > 0 && deviceMemory <= LOW_MEMORY_GB;
  return low ? { keepPages: 2, maxSharpScale: 2.5 } : { keepPages: KEEP_PAGES, maxSharpScale: Infinity };
}

/** The visible page with the most vertical overlap with `view` (ties to the lower index), or `fallback` with none visible. */
export function mainPage(
  view: { top: number; height: number },
  layout: { top: number; height: number }[],
  visible: number[],
  fallback: number,
): number {
  let best = fallback;
  let bestOverlap = -Infinity;
  for (const i of [...visible].sort((a, b) => a - b)) {
    const l = layout[i];
    if (!l) continue;
    const overlap = Math.max(0, Math.min(view.top + view.height, l.top + l.height) - Math.max(view.top, l.top));
    if (overlap > bestOverlap) {
      best = i;
      bestOverlap = overlap;
    }
  }
  return best;
}

/** The pages drawn sharp: every visible page, or just the main one. */
export function sharpPages(mode: SharpMode, visible: number[], main: number): Set<number> {
  return mode === "main" ? new Set([main]) : new Set(visible);
}

/** The sharp mode from a stored override ("visible" or "main"); anything else gives SHARP_PAGES. */
export function sharpPagesMode(stored: string | null): SharpMode {
  return stored === "visible" || stored === "main" ? stored : SHARP_PAGES;
}

/**
 * The scale a kept page is drawn at: a sharp page at its target, a visible page
 * that isn't sharp (only in "main" mode) at most base, a page off screen the
 * cheap copy. Zoomed out, the target is below these caps, so every page is crisp.
 */
export function desiredScale(target: number, kind: "sharp" | "visible" | "offscreen"): number {
  if (kind === "sharp") return target;
  return Math.min(target, kind === "visible" ? BASE_PIXEL_PER_PT : CHEAP_PIXEL_PER_PT);
}

/** CSS scale that fits a canvas drawn at `ppp` to a page div `containerWidth` wide. */
export function displayScale(containerWidth: number, ptWidth: number, ppp: number): number {
  return containerWidth / (ptWidth * ppp);
}
