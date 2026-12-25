/** The hover highlight (docs/preview-hover-decisions.md H-006): one imperative DOM node, at most one live. */
import type { TextBox } from "@/lib/jump";
import { glyphMask, INK } from "./glyphMask";
import type { HoverHit } from "./hoverController";

export function highlightCss(box: TextBox): string {
  return (
    "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;mix-blend-mode:lighten;" +
    "background-color:#f75c2f;" +
    `left:calc(var(--pt) * ${String(box.x)});top:calc(var(--pt) * ${String(box.y)});` +
    `width:calc(var(--pt) * ${String(box.w)});height:calc(var(--pt) * ${String(box.h)});`
  );
}

/** Style for the glyph mask canvas; `rect` is in pt, snapped to whole page-canvas pixels. */
export function maskCss(rect: TextBox): string {
  return (
    "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;" +
    `left:calc(var(--pt) * ${String(rect.x)});top:calc(var(--pt) * ${String(rect.y)});` +
    `width:calc(var(--pt) * ${String(rect.w)});height:calc(var(--pt) * ${String(rect.h)});`
  );
}

export class HoverHighlight {
  private el: HTMLDivElement | HTMLCanvasElement | null = null;
  private host: HTMLElement | null = null;
  private pageIdx: number | null = null;
  private readonly pixelPerPt: number;

  /** Fallback scale for a page canvas that doesn't say its own (`data-pixel-per-pt`). */
  constructor(pixelPerPt = 2) {
    this.pixelPerPt = pixelPerPt;
  }

  get page(): number | null {
    return this.el ? this.pageIdx : null;
  }

  /** Paints only the glyphs in the box red; falls back to a blended rectangle when the page pixels can't be read. */
  show(hit: HoverHit, host: HTMLElement): void {
    if (!this.showMask(hit.box, host)) {
      this.mount(host, "div").style.cssText = highlightCss(hit.box);
    }
    this.pageIdx = hit.page;
  }

  clear(): void {
    if (this.el instanceof HTMLCanvasElement) {
      this.el.width = 0;
      this.el.height = 0;
    }
    this.el?.remove();
    this.el = null;
    this.host = null;
    this.pageIdx = null;
  }

  /**
   * Covers the box with an opaque copy of its page pixels, glyphs recoloured. Opaque because the
   * overlay is resampled separately from the page canvas, so any transparency lets the page's dark
   * edge pixels show through at the boundaries.
   */
  private showMask(box: TextBox, host: HTMLElement): boolean {
    try {
      const source = this.source(box, host);
      if (!source || typeof ImageData === "undefined") return false;
      // sx..ex, sy..ey are on the page grid at ppp; the canvas holds ox..ox+width, oy..oy+height of it.
      const { canvas, ppp, ox, oy } = source;
      const sx = Math.max(ox, Math.floor(box.x * ppp));
      const sy = Math.max(oy, Math.floor(box.y * ppp));
      const ex = Math.min(ox + canvas.width, Math.ceil((box.x + box.w) * ppp));
      const ey = Math.min(oy + canvas.height, Math.ceil((box.y + box.h) * ppp));
      const w = ex - sx;
      const h = ey - sy;
      if (w <= 0 || h <= 0) return false;
      // Throws a SecurityError if the page canvas is ever tainted.
      const src = canvas.getContext("2d")?.getImageData(sx - ox, sy - oy, w, h);
      if (!src) return false;
      const img = new ImageData(glyphMask(src.data, INK), w, h);
      const el = this.mount(host, "canvas");
      el.width = w;
      el.height = h;
      const ctx = el.getContext("2d");
      if (!ctx) return false;
      ctx.putImageData(img, 0, 0);
      el.style.cssText = maskCss({ x: sx / ppp, y: sy / ppp, w: w / ppp, h: h / ppp });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The canvas the box shows on: the sharp overlay when its window holds the box's whole pixel
   * rect, otherwise the base page canvas. Each is read at the scale it was drawn at.
   */
  private source(box: TextBox, host: HTMLElement): { canvas: HTMLCanvasElement; ppp: number; ox: number; oy: number } | null {
    const overlay = host.querySelector<HTMLCanvasElement>("canvas[data-overlay]:not([data-hover-highlight])");
    if (overlay) {
      const ppp = Number(overlay.dataset.pixelPerPt) || this.pixelPerPt;
      const ox = Number(overlay.dataset.windowX);
      const oy = Number(overlay.dataset.windowY);
      if (
        Number.isFinite(ox) &&
        Number.isFinite(oy) &&
        Math.floor(box.x * ppp) >= ox &&
        Math.floor(box.y * ppp) >= oy &&
        Math.ceil((box.x + box.w) * ppp) <= ox + overlay.width &&
        Math.ceil((box.y + box.h) * ppp) <= oy + overlay.height
      ) {
        return { canvas: overlay, ppp, ox, oy };
      }
    }
    const base = host.querySelector<HTMLCanvasElement>("canvas:not([data-hover-highlight]):not([data-overlay])");
    if (!base) return null;
    return { canvas: base, ppp: Number(base.dataset.pixelPerPt) || this.pixelPerPt, ox: 0, oy: 0 };
  }

  /** The live node if it is on `host` and of this kind, otherwise a fresh one replacing it. */
  private mount<K extends "div" | "canvas">(host: HTMLElement, tag: K): HTMLElementTagNameMap[K] {
    const el = this.el;
    if (el && this.host === host && el.localName === tag) return el as HTMLElementTagNameMap[K];
    this.clear();
    const fresh = document.createElement(tag);
    fresh.setAttribute("data-hover-highlight", "");
    fresh.setAttribute("aria-hidden", "true");
    host.appendChild(fresh);
    this.el = fresh;
    this.host = host;
    return fresh;
  }
}
