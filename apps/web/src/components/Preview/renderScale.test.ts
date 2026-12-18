import { describe, it, expect } from "vitest";
import {
  BASE_PIXEL_PER_PT,
  MAX_CANVAS_PIXELS,
  MIN_PIXEL_PER_PT,
  OVERLAY_MIN_PIXELS,
  canvasSize,
  containsWindow,
  displayScale,
  maxScaleFor,
  needsOverlay,
  overlayWindow,
  pageScale,
  renderScale,
} from "./renderScale";

const a4 = { width: 595.28, height: 841.89 };

function area(page: { width: number; height: number }, ppp: number): number {
  const c = canvasSize(page, ppp);
  return c.width * c.height;
}

describe("canvasSize", () => {
  it("rounds up", () => {
    expect(canvasSize(a4, 2)).toEqual({ width: 1191, height: 1684 });
    expect(canvasSize({ width: 300, height: 200 }, 2)).toEqual({ width: 600, height: 400 });
  });
});

describe("renderScale", () => {
  it("is 2 for a page shown at 1 CSS px per pt on DPR 2", () => {
    expect(renderScale(595.28, 595.28, 1, 2)).toBe(2);
  });

  it("includes the panel density", () => {
    // 900 / 595.28 * 2 = 3.02, up to 2^(13/8) = 3.08
    expect(renderScale(900, 595.28, 1, 2)).toBeCloseTo(2 ** (13 / 8), 12);
  });

  it("keeps 1, 2, 4 and 8 on the grid", () => {
    expect(renderScale(100, 100, 0.5, 2)).toBe(1);
    expect(renderScale(100, 100, 1, 2)).toBe(2);
    expect(renderScale(100, 100, 2, 2)).toBe(4);
    expect(renderScale(100, 100, 4, 2)).toBe(8);
  });

  it("floors at the minimum", () => {
    expect(renderScale(595.28, 595.28, 0.25, 2)).toBe(MIN_PIXEL_PER_PT);
    expect(renderScale(300, 595.28, 0.25, 1)).toBe(MIN_PIXEL_PER_PT);
  });

  it("doesn't change for a 1 px resize", () => {
    expect(renderScale(899, 595.28, 1, 2)).toBe(renderScale(900, 595.28, 1, 2));
  });

  it("never falls below the exact scale unless floored", () => {
    for (let w = 200; w <= 2400; w += 37) {
      for (const zoom of [0.25, 0.5, 0.9, 1, 1.1, 1.5, 2, 3.3, 5]) {
        for (const dpr of [1, 1.25, 2, 3]) {
          const x = (w / 595.28) * zoom * dpr;
          const s = renderScale(w, 595.28, zoom, dpr);
          expect(s).toBeGreaterThanOrEqual(Math.max(MIN_PIXEL_PER_PT, x) * (1 - 1e-9));
          // within one eighth-octave step
          if (x >= MIN_PIXEL_PER_PT) expect(s).toBeLessThan(x * 2 ** (1 / 8) * (1 + 1e-9));
        }
      }
    }
  });

  it("falls back to base on bad input", () => {
    for (const bad of [NaN, 0, -1, Infinity]) {
      expect(renderScale(bad, 595.28, 1, 2)).toBe(BASE_PIXEL_PER_PT);
      expect(renderScale(900, bad, 1, 2)).toBe(BASE_PIXEL_PER_PT);
      expect(renderScale(900, 595.28, bad, 2)).toBe(BASE_PIXEL_PER_PT);
      expect(renderScale(900, 595.28, 1, bad)).toBe(BASE_PIXEL_PER_PT);
    }
  });
});

describe("pageScale and needsOverlay", () => {
  it("draws the whole page at s at or below 100%", () => {
    expect(pageScale(a4, 2, 2)).toBe(2);
    expect(pageScale(a4, 1, 2)).toBe(1);
    // even when that canvas is over the overlay threshold
    expect(area(a4, 3.08)).toBeGreaterThan(OVERLAY_MIN_PIXELS);
    expect(pageScale(a4, 3.08, 3.08)).toBe(3.08);
    expect(needsOverlay(a4, 3.08, 3.08)).toBe(false);
  });

  it("draws the whole page at s above 100% while it stays small", () => {
    expect(area(a4, 2.38)).toBeLessThanOrEqual(OVERLAY_MIN_PIXELS);
    expect(pageScale(a4, 2.38, 2)).toBe(2.38);
    expect(needsOverlay(a4, 2.38, 2)).toBe(false);
  });

  it("keeps a big page at its 100% scale under an overlay", () => {
    expect(area(a4, 4)).toBeGreaterThan(OVERLAY_MIN_PIXELS);
    expect(pageScale(a4, 4, 2)).toBe(2);
    expect(needsOverlay(a4, 4, 2)).toBe(true);
  });
});

describe("maxScaleFor", () => {
  for (const page of [a4, { width: 100, height: 3000 }, { width: 3000, height: 3000 }]) {
    it(`keeps a ${page.width} x ${page.height} pt page within the cap`, () => {
      const s = maxScaleFor(page);
      expect(s).toBeGreaterThan(0);
      expect(area(page, s)).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
      // 0.01 more would not fit
      expect(area(page, s + 0.01)).toBeGreaterThan(MAX_CANVAS_PIXELS);
    });
  }

  it("is 0 for bad input", () => {
    expect(maxScaleFor({ width: 0, height: 100 })).toBe(0);
    expect(maxScaleFor({ width: NaN, height: 100 })).toBe(0);
  });
});

describe("pageScale pixel cap", () => {
  it("caps the whole page in a very wide panel and turns the overlay on at 100%", () => {
    const s1 = renderScale(3000, a4.width, 1, 2);
    expect(area(a4, s1)).toBeGreaterThan(MAX_CANVAS_PIXELS);
    const p = pageScale(a4, s1, s1);
    expect(p).toBeLessThanOrEqual(maxScaleFor(a4));
    expect(area(a4, p)).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
    expect(needsOverlay(a4, s1, s1)).toBe(true);
  });

  it("caps above 100% too", () => {
    expect(pageScale(a4, 16, 10)).toBe(maxScaleFor(a4));
  });

  it("has no minimum for a giant page", () => {
    const giant = { width: 5000, height: 5000 };
    const p = pageScale(giant, 1, 1);
    expect(p).toBeLessThan(MIN_PIXEL_PER_PT);
    expect(area(giant, p)).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
  });
});

describe("overlayWindow", () => {
  // A 300x200 pt page in a 600 px wide box at (24, 24): 2 px per pt, 400 px tall.
  const page = { width: 300, height: 200 };
  const pageBox = { left: 24, top: 24, width: 600 };
  const base = { pageBox, page, ppp: 4, margin: 0 };

  it("covers the whole page when it is all in view", () => {
    const view = { left: 0, top: 0, width: 700, height: 500 };
    expect(overlayWindow({ ...base, view })).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
  });

  it("covers the part in view", () => {
    // pt 50..150 x 25..75
    const view = { left: 124, top: 74, width: 200, height: 100 };
    expect(overlayWindow({ ...base, view })).toEqual({ x: 200, y: 100, width: 400, height: 200 });
  });

  it("grows by the margin", () => {
    // 0.1 * 200 px = 10 pt and 0.1 * 100 px = 5 pt more on each side: pt 40..160 x 20..80
    const view = { left: 124, top: 74, width: 200, height: 100 };
    expect(overlayWindow({ ...base, view, margin: 0.1 })).toEqual({ x: 160, y: 80, width: 480, height: 240 });
  });

  it("clamps to the page", () => {
    // in view: pt 0..38 x 0..13, plus 5 and 2.5 pt
    const view = { left: 0, top: 0, width: 100, height: 50 };
    expect(overlayWindow({ ...base, view, margin: 0.1 })).toEqual({ x: 0, y: 0, width: 172, height: 62 });
  });

  it("matches the page canvas for a whole A4 page at a fractional scale", () => {
    const s = 2 ** (13 / 8);
    const view = { left: 0, top: 0, width: 2000, height: 2000 };
    const win = overlayWindow({ view, pageBox: { left: 24, top: 24, width: 900 }, page: a4, ppp: s, margin: 0.1 });
    expect(win).toEqual({ x: 0, y: 0, ...canvasSize(a4, s) });
  });

  it("snaps outward to the canvas grid", () => {
    const s = 2 ** (13 / 8);
    const box = { left: 24, top: 24, width: 900 };
    const pxPerPt = 900 / a4.width;
    for (const [left, top, width, height] of [[100.3, 207.7, 333.3, 211.1], [500.5, 900.25, 400, 300.75]]) {
      const view = { left, top, width, height };
      const win = overlayWindow({ view, pageBox: box, page: a4, ppp: s, margin: 0 })!;
      const x0 = (left - 24) / pxPerPt;
      const x1 = (left + width - 24) / pxPerPt;
      const y0 = (top - 24) / pxPerPt;
      const y1 = (top + height - 24) / pxPerPt;
      expect(Number.isInteger(win.x) && Number.isInteger(win.width)).toBe(true);
      expect(win.x / s).toBeLessThanOrEqual(x0);
      expect((win.x + win.width) / s).toBeGreaterThanOrEqual(x1);
      expect(win.y / s).toBeLessThanOrEqual(y0);
      expect((win.y + win.height) / s).toBeGreaterThanOrEqual(y1);
      // less than one canvas px of slack on each side
      expect(x0 - win.x / s).toBeLessThan(1 / s);
      expect((win.x + win.width) / s - x1).toBeLessThan(1 / s);
    }
  });

  it("is null out of view", () => {
    expect(overlayWindow({ ...base, view: { left: 0, top: 500, width: 700, height: 500 } })).toBeNull();
    expect(overlayWindow({ ...base, view: { left: 624, top: 0, width: 100, height: 500 } })).toBeNull();
  });

  it("drops the margin when over the pixel cap, then gives up", () => {
    const view = { left: 124, top: 74, width: 200, height: 100 };
    // with margin 480 x 240 = 115200 px, without 400 x 200 = 80000 px
    expect(overlayWindow({ ...base, view, margin: 0.1, maxPixels: 100_000 })).toEqual({ x: 200, y: 100, width: 400, height: 200 });
    expect(overlayWindow({ ...base, view, margin: 0.1, maxPixels: 50_000 })).toBeNull();
  });

  it("is null on bad input", () => {
    const view = { left: 0, top: 0, width: 700, height: 500 };
    expect(overlayWindow({ ...base, view, ppp: NaN })).toBeNull();
    expect(overlayWindow({ ...base, view, ppp: 0 })).toBeNull();
    expect(overlayWindow({ ...base, view: { ...view, left: NaN } })).toBeNull();
    expect(overlayWindow({ ...base, view, page: { width: 0, height: 200 } })).toBeNull();
  });
});

describe("containsWindow", () => {
  const outer = { x: 10, y: 20, width: 100, height: 50 };

  it("is true for a window inside, edges included", () => {
    expect(containsWindow(outer, outer)).toBe(true);
    expect(containsWindow(outer, { x: 20, y: 30, width: 10, height: 10 })).toBe(true);
  });

  it("is false when any edge is outside", () => {
    expect(containsWindow(outer, { x: 9, y: 20, width: 10, height: 10 })).toBe(false);
    expect(containsWindow(outer, { x: 10, y: 19, width: 10, height: 10 })).toBe(false);
    expect(containsWindow(outer, { x: 10, y: 20, width: 101, height: 10 })).toBe(false);
    expect(containsWindow(outer, { x: 10, y: 20, width: 10, height: 51 })).toBe(false);
  });
});

describe("displayScale", () => {
  it("fits the canvas to the container width", () => {
    expect(displayScale(600, 300, 2)).toBe(1);
    expect(displayScale(600, 300, 4)).toBe(0.5);
    expect(displayScale(1200, 300, 2)).toBe(2);
  });
});
