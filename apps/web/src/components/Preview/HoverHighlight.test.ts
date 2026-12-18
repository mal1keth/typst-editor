import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INK } from "./glyphMask";
import { highlightCss, HoverHighlight, maskCss } from "./HoverHighlight";

function host() {
  const h = document.createElement("div");
  document.body.appendChild(h);
  return h;
}

describe("highlightCss", () => {
  it("is exact", () => {
    expect(highlightCss({ x: 1.5, y: 2, w: 30, h: 12 })).toBe(
      "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;mix-blend-mode:lighten;background-color:#f75c2f;left:calc(var(--pt) * 1.5);top:calc(var(--pt) * 2);width:calc(var(--pt) * 30);height:calc(var(--pt) * 12);",
    );
  });
});

describe("maskCss", () => {
  it("is exact", () => {
    expect(maskCss({ x: 1.5, y: 2, w: 30, h: 12 })).toBe(
      "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;left:calc(var(--pt) * 1.5);top:calc(var(--pt) * 2);width:calc(var(--pt) * 30);height:calc(var(--pt) * 12);",
    );
  });
});

describe("HoverHighlight", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("show adds one marked, hidden node", () => {
    const hl = new HoverHighlight();
    const h = host();
    hl.show({ page: 3, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    expect(h.children).toHaveLength(1);
    const el = h.children[0];
    expect(el.getAttribute("data-hover-highlight")).toBe("");
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(hl.page).toBe(3);
  });

  it("show on the same host reuses the node", () => {
    const hl = new HoverHighlight();
    const h = host();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    const first = h.children[0];
    hl.show({ page: 0, box: { x: 5, y: 6, w: 7, h: 8 } }, h);
    expect(h.children).toHaveLength(1);
    expect(h.children[0]).toBe(first);
  });

  it("show on another host moves it", () => {
    const hl = new HoverHighlight();
    const h1 = host();
    const h2 = host();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h1);
    hl.show({ page: 1, box: { x: 1, y: 2, w: 3, h: 4 } }, h2);
    expect(h1.querySelector("[data-hover-highlight]")).toBeNull();
    expect(h2.querySelectorAll("[data-hover-highlight]")).toHaveLength(1);
  });

  it("clear removes it and is idempotent", () => {
    const hl = new HoverHighlight();
    const h = host();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    hl.clear();
    expect(document.querySelector("[data-hover-highlight]")).toBeNull();
    expect(hl.page).toBeNull();
    expect(() => hl.clear()).not.toThrow();
  });
});

// jsdom has no canvas: stub getContext with a fake 2D context, and ImageData if it is missing.
describe("HoverHighlight glyph mask", () => {
  class FakeImageData {
    constructor(
      readonly data: Uint8ClampedArray,
      readonly width: number,
      readonly height: number,
    ) {}
  }
  const proto = HTMLCanvasElement.prototype;
  const realGetContext = proto.getContext;
  const hadImageData = "ImageData" in globalThis;
  let reads: number[][];
  let readFrom: (HTMLCanvasElement | null)[];
  let written: FakeImageData[];
  let failRead: boolean;

  // A white box with its first pixel black.
  const ctx = {
    getImageData(sx: number, sy: number, sw: number, sh: number) {
      if (failRead) throw new DOMException("tainted", "SecurityError");
      reads.push([sx, sy, sw, sh]);
      const data = new Uint8ClampedArray(sw * sh * 4).fill(255);
      data.set([0, 0, 0, 255], 0);
      return new ImageData(data, sw, sh);
    },
    putImageData(img: FakeImageData) {
      written.push(img);
    },
  };
  // The shared context, noting which canvas each read came from.
  const contextOf = (canvas: HTMLCanvasElement) => ({
    getImageData(sx: number, sy: number, sw: number, sh: number) {
      const img = ctx.getImageData(sx, sy, sw, sh);
      readFrom.push(canvas);
      return img;
    },
    putImageData: ctx.putImageData,
  });

  beforeEach(() => {
    document.body.innerHTML = "";
    reads = [];
    readFrom = [];
    written = [];
    failRead = false;
    proto.getContext = function (this: HTMLCanvasElement) {
      return contextOf(this);
    } as unknown as typeof proto.getContext;
    if (!hadImageData) {
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: FakeImageData });
    }
  });

  afterEach(() => {
    proto.getContext = realGetContext;
    if (!hadImageData) delete (globalThis as Record<string, unknown>).ImageData;
  });

  function pageHost() {
    const h = host();
    const wrapper = document.createElement("div");
    const page = document.createElement("canvas");
    page.width = 200;
    page.height = 100;
    wrapper.appendChild(page);
    h.appendChild(wrapper);
    return h;
  }

  function styleOf(css: string) {
    const el = document.createElement("div");
    el.style.cssText = css;
    return el.style.cssText;
  }

  it("draws a mask canvas over the box, snapped to page pixels", () => {
    const hl = new HoverHighlight(2);
    const h = pageHost();
    // 1.2..4.2 pt by 2..6 pt at 2 px/pt covers pixels 2..9 by 4..12.
    hl.show({ page: 1, box: { x: 1.2, y: 2, w: 3, h: 4 } }, h);
    expect(reads).toEqual([[2, 4, 7, 8]]);
    const marked = h.querySelectorAll("[data-hover-highlight]");
    expect(marked).toHaveLength(1);
    const el = marked[0] as HTMLCanvasElement;
    expect(el.localName).toBe("canvas");
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect([el.width, el.height]).toEqual([7, 8]);
    expect(el.style.cssText).toBe(styleOf(maskCss({ x: 1, y: 2, w: 3.5, h: 4 })));
    expect(el.style.getPropertyValue("mix-blend-mode")).toBe("");
    expect(hl.page).toBe(1);

    expect(written).toHaveLength(1);
    const { data } = written[0];
    expect(Array.from(data.slice(0, 4))).toEqual([...INK, 255]);
    expect(Array.from(data.slice(4, 8))).toEqual([255, 255, 255, 255]);
  });

  it("reuses the mask canvas on the same host", () => {
    const hl = new HoverHighlight(2);
    const h = pageHost();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    const first = h.querySelector("canvas[data-hover-highlight]");
    hl.show({ page: 0, box: { x: 5, y: 6, w: 7, h: 8 } }, h);
    expect(h.querySelectorAll("[data-hover-highlight]")).toHaveLength(1);
    expect(h.querySelector("canvas[data-hover-highlight]")).toBe(first);
  });

  // A 100 x 50 pt page: the base canvas at `basePpp`, and optionally an overlay at 4 px/pt
  // holding page pixels 40..240 x 20..120 (10..60 x 5..30 pt).
  function scaledHost(basePpp: number, withOverlay: boolean) {
    const h = host();
    const baseWrap = document.createElement("div");
    const base = document.createElement("canvas");
    base.width = 100 * basePpp;
    base.height = 50 * basePpp;
    base.dataset.pixelPerPt = String(basePpp);
    baseWrap.appendChild(base);
    h.appendChild(baseWrap);
    let overlay: HTMLCanvasElement | null = null;
    if (withOverlay) {
      const wrap = document.createElement("div");
      overlay = document.createElement("canvas");
      overlay.width = 200;
      overlay.height = 100;
      overlay.dataset.pixelPerPt = "4";
      overlay.dataset.overlay = "";
      overlay.dataset.windowX = "40";
      overlay.dataset.windowY = "20";
      wrap.appendChild(overlay);
      h.appendChild(wrap);
    }
    return { h, base, overlay };
  }

  it("reads the base canvas at its own scale", () => {
    const hl = new HoverHighlight();
    const { h, base } = scaledHost(3, false);
    // 1.2..4.2 pt by 2..6 pt at 3 px/pt covers pixels 3..13 by 6..18.
    hl.show({ page: 0, box: { x: 1.2, y: 2, w: 3, h: 4 } }, h);
    expect(reads).toEqual([[3, 6, 10, 12]]);
    expect(readFrom).toEqual([base]);
    const el = h.querySelector<HTMLCanvasElement>("canvas[data-hover-highlight]")!;
    expect(el.style.cssText).toBe(styleOf(maskCss({ x: 1, y: 2, w: 10 / 3, h: 4 })));
  });

  it("reads an overlay that holds the box, at its offset", () => {
    const hl = new HoverHighlight();
    const { h, overlay } = scaledHost(2, true);
    // 12.3..17.3 pt by 6..8 pt at 4 px/pt covers page pixels 49..70 by 24..32.
    hl.show({ page: 0, box: { x: 12.3, y: 6, w: 5, h: 2 } }, h);
    expect(reads).toEqual([[9, 4, 21, 8]]);
    expect(readFrom).toEqual([overlay]);
    const el = h.querySelector<HTMLCanvasElement>("canvas[data-hover-highlight]")!;
    expect(el.style.cssText).toBe(styleOf(maskCss({ x: 12.25, y: 6, w: 5.25, h: 2 })));
  });

  it("falls back to the base canvas for a box only partly inside the overlay", () => {
    const hl = new HoverHighlight();
    const { h, base } = scaledHost(2, true);
    // 55..65 pt runs past the overlay's 60 pt edge; at 2 px/pt that is base pixels 110..130 by 12..16.
    hl.show({ page: 0, box: { x: 55, y: 6, w: 10, h: 2 } }, h);
    expect(reads).toEqual([[110, 12, 20, 4]]);
    expect(readFrom).toEqual([base]);
  });

  it("falls back to the blended box when the page pixels can't be read", () => {
    const hl = new HoverHighlight(2);
    const h = pageHost();
    hl.show({ page: 0, box: { x: 1, y: 2, w: 3, h: 4 } }, h);
    const mask = h.querySelector<HTMLCanvasElement>("canvas[data-hover-highlight]");
    expect(mask).not.toBeNull();

    failRead = true;
    const box = { x: 5, y: 6, w: 7, h: 8 };
    hl.show({ page: 0, box }, h);
    const marked = h.querySelectorAll("[data-hover-highlight]");
    expect(marked).toHaveLength(1);
    const el = marked[0] as HTMLElement;
    expect(el.localName).toBe("div");
    expect(el.style.cssText).toBe(styleOf(highlightCss(box)));
    // The replaced mask canvas gives up its backing store.
    expect(mask?.isConnected).toBe(false);
    expect([mask?.width, mask?.height]).toEqual([0, 0]);
  });
});
