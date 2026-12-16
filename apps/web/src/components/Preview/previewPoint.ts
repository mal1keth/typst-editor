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
  pixelPerPt: number;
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
      i.pixelPerPt,
    )
  ) {
    return null;
  }
  if (i.zoom <= 0 || i.pixelPerPt <= 0 || i.containerWidth <= 0) return null;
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
    if (!allFinite(width, height)) return null;
    const cw = Math.ceil(width * i.pixelPerPt);
    if (cw <= 0) return null;
    const s = i.containerWidth / cw;
    const x = (cx - i.padding) / s / i.pixelPerPt;
    const y = (cy - l.top) / s / i.pixelPerPt;
    if (!allFinite(x, y) || x < 0 || x > width || y < 0 || y > height) return null;
    return { page: p, x, y };
  }
  return null;
}

export function pagePointToContent(
  i: { page: number; x: number; y: number } & PageGeometry,
): { left: number; top: number } | null {
  if (!allFinite(i.page, i.x, i.y, i.padding, i.containerWidth, i.pixelPerPt)) return null;
  const page = i.pages[i.page];
  const l = i.layout[i.page];
  if (!page || !l || !allFinite(page.width, l.top)) return null;
  const cw = Math.ceil(page.width * i.pixelPerPt);
  if (cw <= 0) return null;
  const s = i.containerWidth / cw;
  const left = i.padding + i.x * i.pixelPerPt * s;
  const top = l.top + i.y * i.pixelPerPt * s;
  if (!allFinite(left, top)) return null;
  return { left, top };
}
