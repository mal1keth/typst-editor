/* eslint-disable @typescript-eslint/no-unused-vars -- stub until W-1/W-3 */
export interface PagePoint {
  page: number;
  x: number;
  y: number;
}

export function clientToPagePoint(_i: {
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
  padding: number;
  containerWidth: number;
  pixelPerPt: number;
  pages: { width: number; height: number }[];
  layout: { top: number; height: number }[];
}): PagePoint | null {
  throw new Error("not implemented");
}

export function pagePointToContent(_i: {
  page: number;
  x: number;
  y: number;
  padding: number;
  containerWidth: number;
  pixelPerPt: number;
  pages: { width: number; height: number }[];
  layout: { top: number; height: number }[];
}): { left: number; top: number } | null {
  throw new Error("not implemented");
}
