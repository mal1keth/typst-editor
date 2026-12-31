export interface PagePoint {
  page: number;
  x: number;
  y: number;
}

interface PageGeometry {
  pages: { width: number; height: number }[];
  layout: { top: number; height: number }[];
  padding: number;
  containerWidth: number;
}

function allFinite(...ns: number[]): boolean {
  return ns.every((n) => Number.isFinite(n));
}

export function clientToPagePoint(
  i: {
    clientX: number;
    clientY: number;
    rectLeft: number;
    rectTop: number;
    clientLeft: number;
    clientTop: number;
    clientWidth: number;
    clientHeight: number;
    scrollLeft: number;
    scrollTop: number;
    zoom: number;
  } & PageGeometry,
): PagePoint | null {
  if (
    !allFinite(
      i.clientX,
      i.clientY,
      i.rectLeft,
      i.rectTop,
      i.clientLeft,
      i.clientTop,
      i.clientWidth,
      i.clientHeight,
      i.scrollLeft,
      i.scrollTop,
      i.zoom,
      i.padding,
      i.containerWidth,
    )
  ) {
    return null;
  }
  if (i.zoom <= 0 || i.containerWidth <= 0) return null;
  const vx = i.clientX - i.rectLeft - i.clientLeft;
  const vy = i.clientY - i.rectTop - i.clientTop;
  if (vx < 0 || vy < 0 || vx >= i.clientWidth || vy >= i.clientHeight) return null;
  const cx = (i.scrollLeft + vx) / i.zoom;
  const cy = (i.scrollTop + vy) / i.zoom;
  if (cx < i.padding || cx >= i.padding + i.containerWidth) return null;
  const n = Math.min(i.pages.length, i.layout.length);
  for (let p = 0; p < n; p++) {
    const l = i.layout[p];
    if (!allFinite(l.top, l.height)) continue;
    if (cy < l.top || cy >= l.top + l.height) continue;
    const { width, height } = i.pages[p];
    if (!allFinite(width, height) || width <= 0) return null;
    // px per pt on this page
    const s = i.containerWidth / width;
    const x = (cx - i.padding) / s;
    const y = (cy - l.top) / s;
    if (!allFinite(x, y) || x < 0 || x > width || y < 0 || y > height) return null;
    return { page: p, x, y };
  }
  return null;
}

/** A height in the unzoomed content as a page and a part of that page, which a change of the width doesn't move. */
export function placeAt(layout: readonly { top: number; height: number }[], y: number): { page: number; part: number } {
  const page = Math.max(0, layout.findLastIndex((l) => l.top <= y));
  return { page, part: (y - layout[page].top) / layout[page].height };
}

/** The reverse of placeAt; the last page stands for one that is gone. */
export function heightOf(layout: readonly { top: number; height: number }[], { page, part }: { page: number; part: number }): number {
  const l = layout[Math.min(page, layout.length - 1)];
  return l.top + part * l.height;
}

export function pagePointToContent(
  i: { page: number; x: number; y: number } & PageGeometry,
): { left: number; top: number } | null {
  if (!allFinite(i.page, i.x, i.y, i.padding, i.containerWidth)) return null;
  const page = i.pages[i.page];
  const l = i.layout[i.page];
  if (!page || !l || !allFinite(page.width, l.top) || page.width <= 0) return null;
  const s = i.containerWidth / page.width;
  const left = i.padding + i.x * s;
  const top = l.top + i.y * s;
  if (!allFinite(left, top)) return null;
  return { left, top };
}
