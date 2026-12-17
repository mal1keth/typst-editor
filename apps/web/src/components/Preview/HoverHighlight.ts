/** The hover highlight (docs/swarm/preview-hover H-006): one imperative DOM node, at most one live. */
import type { TextBox } from "@/lib/jump";
import type { HoverHit } from "./hoverController";

export function highlightCss(box: TextBox): string {
  return (
    "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;mix-blend-mode:lighten;" +
    "background-color:#f75c2f;" +
    `left:calc(var(--pt) * ${String(box.x)});top:calc(var(--pt) * ${String(box.y)});` +
    `width:calc(var(--pt) * ${String(box.w)});height:calc(var(--pt) * ${String(box.h)});`
  );
}

export class HoverHighlight {
  private el: HTMLDivElement | null = null;
  private host: HTMLElement | null = null;
  private pageIdx: number | null = null;

  get page(): number | null {
    return this.el ? this.pageIdx : null;
  }

  show(hit: HoverHit, host: HTMLElement): void {
    if (this.el && this.host === host) {
      this.el.style.cssText = highlightCss(hit.box);
    } else {
      this.clear();
      const el = document.createElement("div");
      el.setAttribute("data-hover-highlight", "");
      el.setAttribute("aria-hidden", "true");
      el.style.cssText = highlightCss(hit.box);
      host.appendChild(el);
      this.el = el;
      this.host = host;
    }
    this.pageIdx = hit.page;
  }

  clear(): void {
    this.el?.remove();
    this.el = null;
    this.host = null;
    this.pageIdx = null;
  }
}
