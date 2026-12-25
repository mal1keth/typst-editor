// Pure maths behind the preview zoom: limits, preset stops, wheel and pinch
// sensitivity, and the scroll offset that keeps a point fixed while zooming.

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 5;

/** Stops the zoom buttons and shortcuts step through, in percent. */
export const ZOOM_PRESETS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500] as const;

/**
 * Log-zoom per pixel of wheel deltaY. Chromium reports a trackpad pinch as
 * ctrl+wheel events with deltaY = -100 * ln(finger scale), and a full pinch
 * across a trackpad sums to roughly deltaY -100; ln(2) / 100 turns that into 2x.
 */
export const WHEEL_ZOOM_K = Math.LN2 / 100;

/**
 * Largest zoom change one wheel event may cause. A mouse-wheel notch
 * (deltaY ~100) hits this cap, so a notch is one ~12% step rather than the
 * 2x the pinch sensitivity alone would give.
 */
export const MAX_WHEEL_STEP = 1.12;

/** Safari pinch scale exponent, so a pinch feels the same as in Chromium. */
export const GESTURE_EXPONENT = 100 * WHEEL_ZOOM_K;

const LINE_HEIGHT_PX = 16;

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/**
 * The next preset stop above ("in") or below ("out") the zoom, compared at
 * the displayed whole percentage, so 137% goes to 150% / 125% and a zoom
 * shown as 100% goes to 110% / 90%.
 */
export function stepZoomPreset(zoom: number, direction: "in" | "out"): number {
  const shown = Math.round(zoom * 100);
  const stop = direction === "in"
    ? ZOOM_PRESETS.find(p => p > shown) ?? MAX_ZOOM * 100
    : ZOOM_PRESETS.findLast(p => p < shown) ?? MIN_ZOOM * 100;
  return stop / 100;
}

const FIT_MARGIN_PX = 8;

/** Fits that depend on the page; fitting the width is zoom 1. */
export type ZoomFit = "height" | "page";

/** The zoom at which a page `height` px tall at zoom 1 just fits the view; "page" also keeps its width in view. */
export function fitZoom(fit: ZoomFit, viewHeight: number, height: number): number {
  const zoom = clampZoom((viewHeight - 2 * FIT_MARGIN_PX) / height);
  return fit === "page" ? Math.min(1, zoom) : zoom;
}

/** Space left of the content below 100%, where it is centred in the view. */
export function centringInset(viewWidth: number, zoom: number): number {
  return Math.max(0, (viewWidth * (1 - zoom)) / 2);
}

/** Wheel deltaY in pixels, whatever the event's deltaMode. */
export function wheelDeltaPixels(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaMode === 1) return deltaY * LINE_HEIGHT_PX; // DOM_DELTA_LINE
  if (deltaMode === 2) return deltaY * pageHeight; // DOM_DELTA_PAGE
  return deltaY;
}

/** Multiplicative zoom change for one ctrl+wheel event (deltaY in pixels). */
export function wheelZoomFactor(deltaPx: number): number {
  const factor = Math.exp(-deltaPx * WHEEL_ZOOM_K);
  return Math.min(MAX_WHEEL_STEP, Math.max(1 / MAX_WHEEL_STEP, factor));
}

/** Zoom during a Safari pinch, from the zoom at gesture start and the event's cumulative scale. */
export function gestureZoom(startZoom: number, scale: number): number {
  return clampZoom(startZoom * scale ** GESTURE_EXPONENT);
}

/*
 * Anchoring, per axis. CSS zoom scales everything inside the zoomed wrapper,
 * its padding included, and the wrapper starts at the scroll origin, so the
 * unzoomed content point p sits at zoom * p in the scroll range: no separate
 * padding term is needed. `anchor` is px from the scroll container's visible
 * top/left edge.
 */

/** The unzoomed content point under the anchor. */
export function contentPointAt(scroll: number, anchor: number, zoom: number): number {
  return (scroll + anchor) / zoom;
}

/** The scroll offset that puts an unzoomed content point under the anchor. The browser clamps it to the scroll range. */
export function scrollToKeep(point: number, anchor: number, zoom: number): number {
  return point * zoom - anchor;
}

/** What the last zoom kept under its anchor, and the scroll the browser applied after it. */
export interface KeptPoint {
  /** Anchor, px from the scroll container's visible top-left. */
  x: number;
  y: number;
  /** Unzoomed content point kept under the anchor. */
  pointX: number;
  pointY: number;
  /** 1 if that zoom went in, -1 if out. */
  direction: 1 | -1;
  /** Scroll read back after the zoom (clamped and snapped by the browser). */
  left: number;
  top: number;
}

/** Anchor and current scroll for the zoom about to happen. */
export interface ZoomView {
  x: number;
  y: number;
  left: number;
  top: number;
}

/**
 * The content point to keep under the anchor for a zoom from `fromZoom` to
 * `toZoom`. While the anchor and scroll are unchanged since the last zoom and
 * the zoom keeps going the same way (one pinch, repeated clicks), the last point
 * is reused, so scroll the browser clamped or rounded doesn't make it drift.
 * Otherwise the point is read from the view: once a clamped zoom-out has left
 * the stored point off-screen of the pointer, zooming back in must anchor on
 * what is under the pointer now.
 */
export function pointToKeep(kept: KeptPoint | null, view: ZoomView, fromZoom: number, toZoom: number): Omit<KeptPoint, "left" | "top"> {
  const direction = toZoom > fromZoom ? 1 : -1;
  const reuse = kept !== null && kept.direction === direction
    && kept.x === view.x && kept.y === view.y && kept.left === view.left && kept.top === view.top;
  return {
    x: view.x,
    y: view.y,
    pointX: reuse ? kept.pointX : contentPointAt(view.left, view.x, fromZoom),
    pointY: reuse ? kept.pointY : contentPointAt(view.top, view.y, fromZoom),
    direction,
  };
}
