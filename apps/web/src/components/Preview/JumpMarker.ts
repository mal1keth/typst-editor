/** The code -> preview jump marker (specs/W-marker.md "MARKER"): one imperative DOM node, at most one live. */

export const MARKER_SHOW_MS = 1200;
export const MARKER_REMOVE_MS = 1500;
const SAME_POINT_EPS = 0.01;

const BASE_STYLE =
  "position:absolute;z-index:1;pointer-events:none;forced-color-adjust:none;" +
  "left:calc(var(--pt) * var(--x));" +
  "top:calc(var(--pt) * (var(--y) + 2));" +
  "width:max(calc(var(--pt) * 24), 18px);" +
  "height:max(calc(var(--pt) * 2), 2px);" +
  "border-radius:calc(var(--pt) * 0.5);" +
  "background-color:var(--accent);" +
  "box-shadow:0 0 0 max(calc(var(--pt) * 0.75), 1px) #ffffff;" +
  "transform-origin:0 50%;";
const HIDDEN_STYLE = "opacity:0;transform:scaleX(0.3);transition:opacity 300ms linear, transform 0s linear 300ms;";
const SHOWN_STYLE = "opacity:1;transform:none;transition:opacity 120ms linear, transform 180ms var(--ease-ui);";

export function markerCss(shown: boolean): string {
  return BASE_STYLE + (shown ? SHOWN_STYLE : HIDDEN_STYLE);
}

export function samePoint(a: { page: number; x: number; y: number }, b: { page: number; x: number; y: number }): boolean {
  return a.page === b.page && Math.abs(a.x - b.x) <= SAME_POINT_EPS && Math.abs(a.y - b.y) <= SAME_POINT_EPS;
}

export class JumpMarker {
  private el: HTMLDivElement | null = null;
  private point: { page: number; x: number; y: number } | null = null;
  private host: HTMLElement | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private removeTimer: ReturnType<typeof setTimeout> | null = null;

  /** The page index the live marker belongs to, or null. */
  get page(): number | null {
    return this.el ? (this.point?.page ?? null) : null;
  }

  /** Show the marker at a point in `host` (the page's div). */
  show(point: { page: number; x: number; y: number }, host: HTMLElement): void {
    this.clearTimers();
    if (this.el && this.point && this.host === host && samePoint(this.point, point)) {
      this.el.style.cssText = markerCss(true) + this.vars(this.point);
      this.ensureLast();
    } else {
      this.drop();
      const el = document.createElement("div");
      el.setAttribute("data-jump-marker", "");
      el.setAttribute("data-theme", "light");
      el.setAttribute("aria-hidden", "true");
      el.style.cssText = markerCss(false) + this.vars(point);
      host.appendChild(el);
      void el.offsetWidth;
      el.style.cssText = markerCss(true) + this.vars(point);
      this.el = el;
      this.point = { ...point };
      this.host = host;
    }
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (this.el && this.point) this.el.style.cssText = markerCss(false) + this.vars(this.point);
    }, MARKER_SHOW_MS);
    this.removeTimer = setTimeout(() => this.drop(), MARKER_REMOVE_MS);
  }

  /** Make the marker the last child of its page div again (after a canvas attach wiped it). */
  ensureLast(): void {
    if (this.el && this.host && this.host.lastChild !== this.el) this.host.appendChild(this.el);
  }

  /** The host page div for the live marker's page changed or went away. */
  hostIs(host: HTMLElement | undefined): boolean {
    return !!this.el && this.host === host;
  }

  drop(): void {
    this.clearTimers();
    this.el?.remove();
    this.el = null;
    this.point = null;
    this.host = null;
  }

  private vars(p: { x: number; y: number }): string {
    return `--x:${p.x};--y:${p.y};`;
  }

  private clearTimers(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    if (this.removeTimer) clearTimeout(this.removeTimer);
    this.hideTimer = this.removeTimer = null;
  }
}
