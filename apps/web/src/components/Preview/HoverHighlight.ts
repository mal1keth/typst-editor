/** The hover highlight (docs/swarm/preview-hover H-006): one imperative DOM node, at most one live. */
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

  /** `pixelPerPt` must match the page canvases' backing store, so the mask lines up pixel for pixel. */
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
      const page = host.querySelector<HTMLCanvasElement>("canvas:not([data-hover-highlight])");
      if (!page || typeof ImageData === "undefined") return false;
      const ppp = this.pixelPerPt;
      const sx = Math.max(0, Math.floor(box.x * ppp));
      const sy = Math.max(0, Math.floor(box.y * ppp));
      const ex = Math.min(page.width, Math.ceil((box.x + box.w) * ppp));
      const ey = Math.min(page.height, Math.ceil((box.y + box.h) * ppp));
      const w = ex - sx;
      const h = ey - sy;
      if (w <= 0 || h <= 0) return false;
      // Throws a SecurityError if the page canvas is ever tainted.
      const src = page.getContext("2d")?.getImageData(sx, sy, w, h);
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
