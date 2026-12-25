/** Hover hit-test controller (docs/preview-hover-decisions.md H-005). Pure: no DOM. */
import type { TextBox } from "@/lib/jump";

export const MISS_RADIUS_PT = 2;
export interface HoverPoint { page: number; x: number; y: number }
export interface HoverHit { page: number; box: TextBox }
export interface HoverController {
  move(p: HoverPoint | null): void;
  clear(): void;
  clearPage(page: number): void;
  readonly current: HoverHit | null;
}

function inBox(b: TextBox, x: number, y: number): boolean {
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

export function createHoverController(opts: {
  hitTest: (page: number, x: number, y: number) => Promise<TextBox | null>;
  onChange: (hit: HoverHit | null) => void;
}): HoverController {
  let current: HoverHit | null = null;
  let lastMiss: HoverPoint | null = null;
  let pending: HoverPoint | null = null;
  let inFlight: HoverPoint | null = null;
  let epoch = 0;

  const drop = () => {
    if (current) {
      current = null;
      opts.onChange(null);
    }
  };

  const request = (p: HoverPoint) => {
    inFlight = p;
    const sent = epoch;
    const settle = (box: TextBox | null) => {
      inFlight = null;
      if (pending) {
        const next = pending;
        pending = null;
        apply(next);
        return;
      }
      if (sent !== epoch) return; // invalidated by clear
      if (box && inBox(box, p.x, p.y)) {
        current = { page: p.page, box };
        opts.onChange(current);
      } else {
        lastMiss = p;
      }
    };
    let promise: Promise<TextBox | null>;
    try {
      promise = opts.hitTest(p.page, p.x, p.y);
    } catch {
      promise = Promise.resolve(null);
    }
    promise.then(settle, () => settle(null));
  };

  const apply = (p: HoverPoint) => {
    if (current && current.page === p.page && inBox(current.box, p.x, p.y)) return;
    drop();
    if (lastMiss && lastMiss.page === p.page && Math.hypot(p.x - lastMiss.x, p.y - lastMiss.y) <= MISS_RADIUS_PT) return;
    request(p);
  };

  const clear = () => {
    pending = null;
    lastMiss = null;
    epoch++; // a stale in-flight result is ignored when it settles
    drop();
  };

  return {
    move(p) {
      if (!p) {
        clear();
        return;
      }
      if (inFlight) {
        if (current && current.page === p.page && inBox(current.box, p.x, p.y)) return;
        drop();
        pending = p;
        return;
      }
      apply(p);
    },
    clear,
    clearPage(page) {
      if (current?.page === page || pending?.page === page || inFlight?.page === page) clear();
    },
    get current() {
      return current;
    },
  };
}
