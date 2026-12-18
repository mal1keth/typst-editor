import { describe, it, expect } from "vitest";
import { clientToPagePoint, pagePointToContent } from "./previewPoint";

// Fixture: two 300x200 pt pages, containerWidth 600, padding 24.
// s = 600/300 = 2 px per pt; layout tops 24 and 440, heights 400.
const pages = [
  { width: 300, height: 200 },
  { width: 300, height: 200 },
];
const layout = [
  { top: 24, height: 400 },
  { top: 440, height: 400 },
];
const base = {
  clientX: 0,
  clientY: 0,
  rectLeft: 100,
  rectTop: 50,
  clientLeft: 0,
  clientTop: 0,
  clientWidth: 700,
  clientHeight: 500,
  scrollLeft: 0,
  scrollTop: 0,
  zoom: 1,
  padding: 24,
  containerWidth: 600,
  pages,
  layout,
};

describe("clientToPagePoint", () => {
  it("maps a click on page 0 at zoom 1", () => {
    // vx = 274-100 = 174 -> cx = 174, x = (174-24)/2 = 75
    // vy = 174-50 = 124 -> cy = 124, y = (124-24)/2 = 50
    const p = clientToPagePoint({ ...base, clientX: 124 + 150, clientY: 50 + 24 + 100 });
    expect(p).toEqual({ page: 0, x: 75, y: 50 });
  });

  it("maps a click on page 1", () => {
    // scrollTop 300, vy 200 -> cy 500 -> y = (500-440)/2 = 30 ; vx 84 -> x = (84-24)/2 = 30
    const p = clientToPagePoint({ ...base, scrollTop: 300, clientX: 184, clientY: 250 });
    expect(p).toEqual({ page: 1, x: 30, y: 30 });
  });

  it("accounts for zoom and scroll", () => {
    // zoom 2, scrollLeft 100, scrollTop 600; vx 200, vy 300
    // cx = 300/2 = 150, cy = 900/2 = 450 -> page 1: x = 126/2 = 63, y = 10/2 = 5
    const p = clientToPagePoint({
      ...base,
      zoom: 2,
      scrollLeft: 100,
      scrollTop: 600,
      clientX: 300,
      clientY: 350,
    });
    expect(p).toEqual({ page: 1, x: 63, y: 5 });
  });

  it("accounts for container borders", () => {
    // clientLeft 5, clientTop 7: vx = 274-100-5 = 169, vy = 174-50-7 = 117
    // x = (169-24)/2 = 72.5, y = (117-24)/2 = 46.5
    const p = clientToPagePoint({
      ...base,
      clientLeft: 5,
      clientTop: 7,
      clientX: 274,
      clientY: 174,
    });
    expect(p).toEqual({ page: 0, x: 72.5, y: 46.5 });
  });

  it("returns null in the gap between pages", () => {
    // cy = 430 is between 424 (end of page 0) and 440
    expect(clientToPagePoint({ ...base, clientX: 274, clientY: 480 })).toBeNull();
  });

  it("returns null in the left padding", () => {
    // cx = 10 < padding 24
    expect(clientToPagePoint({ ...base, clientX: 110, clientY: 174 })).toBeNull();
  });

  it("returns null right of the page", () => {
    // cx = 650 >= 24 + 600
    expect(clientToPagePoint({ ...base, clientX: 750, clientY: 174 })).toBeNull();
  });

  it("returns null on the scrollbar (vx >= clientWidth)", () => {
    // vx = 700
    expect(clientToPagePoint({ ...base, clientX: 800, clientY: 174 })).toBeNull();
  });

  it("returns null outside the viewport vertically and above/left of it", () => {
    expect(clientToPagePoint({ ...base, clientX: 274, clientY: 550 })).toBeNull(); // vy = 500
    expect(clientToPagePoint({ ...base, clientX: 99, clientY: 174 })).toBeNull(); // vx = -1
    expect(clientToPagePoint({ ...base, clientX: 274, clientY: 49 })).toBeNull(); // vy = -1
  });

  it("scales with containerWidth 300 (s = 1)", () => {
    // s = 300/300 = 1; cx range [24, 324); cx = 174 -> x = 150/1 = 150
    // cy = 124 -> y = (124-24)/1 = 100
    const p = clientToPagePoint({
      ...base,
      containerWidth: 300,
      layout: [
        { top: 24, height: 200 },
        { top: 240, height: 200 },
      ],
      clientX: 274,
      clientY: 174,
    });
    expect(p).toEqual({ page: 0, x: 150, y: 100 });
    // cx = 324 is outside now
    expect(
      clientToPagePoint({
        ...base,
        containerWidth: 300,
        layout: [
          { top: 24, height: 200 },
          { top: 240, height: 200 },
        ],
        clientX: 424,
        clientY: 174,
      }),
    ).toBeNull();
  });

  it("returns null for non-finite input", () => {
    expect(clientToPagePoint({ ...base, clientX: NaN, clientY: 174 })).toBeNull();
    expect(clientToPagePoint({ ...base, clientX: Infinity, clientY: 174 })).toBeNull();
    expect(clientToPagePoint({ ...base, clientX: 274, clientY: NaN })).toBeNull();
    expect(clientToPagePoint({ ...base, clientX: 274, clientY: 174, scrollTop: NaN })).toBeNull();
  });
});

describe("pagePointToContent", () => {
  const geo = { padding: 24, containerWidth: 600, pages, layout };

  it("maps page points to unzoomed content px", () => {
    // left = 24 + 75*2 = 174, top = 24 + 50*2 = 124
    expect(pagePointToContent({ ...geo, page: 0, x: 75, y: 50 })).toEqual({ left: 174, top: 124 });
    // page 1: left = 24 + 60 = 84, top = 440 + 60 = 500
    expect(pagePointToContent({ ...geo, page: 1, x: 30, y: 30 })).toEqual({ left: 84, top: 500 });
  });

  it("applies the scale s", () => {
    // s = 1: left = 24 + 150*1 = 174
    expect(
      pagePointToContent({ ...geo, containerWidth: 300, page: 0, x: 150, y: 100 }),
    ).toEqual({ left: 174, top: 124 });
  });

  it("returns null for an unknown page", () => {
    expect(pagePointToContent({ ...geo, page: 2, x: 1, y: 1 })).toBeNull();
    expect(pagePointToContent({ ...geo, page: -1, x: 1, y: 1 })).toBeNull();
  });
});

describe("pagePointToContent inverts clientToPagePoint", () => {
  function rng(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  for (const zoom of [0.25, 1, 3]) {
    it(`round-trips 50 random points at zoom ${zoom}`, () => {
      const rand = rng(1234 + zoom * 100);
      for (let n = 0; n < 50; n++) {
        const page = rand() < 0.5 ? 0 : 1;
        const x = 0.001 + rand() * 299.998;
        const y = 0.001 + rand() * 199.998;
        const c = pagePointToContent({
          page,
          x,
          y,
          padding: 24,
          containerWidth: 600,
          pages,
          layout,
        });
        expect(c).not.toBeNull();
        const p = clientToPagePoint({
          ...base,
          clientWidth: 100000,
          clientHeight: 100000,
          zoom,
          clientX: 100 + c!.left * zoom,
          clientY: 50 + c!.top * zoom,
        });
        expect(p).not.toBeNull();
        expect(p!.page).toBe(page);
        expect(Math.abs(p!.x - x)).toBeLessThan(1e-9);
        expect(Math.abs(p!.y - y)).toBeLessThan(1e-9);
      }
    });
  }
});

describe("a page with a non-integer pt width", () => {
  // A4: 595.28 x 841.89 pt, containerWidth 600, so s = 600/595.28 px per pt.
  const a4 = [{ width: 595.28, height: 841.89 }];
  const s = 600 / 595.28;
  const a4Layout = [{ top: 24, height: 841.89 * s }];
  const geo = { padding: 24, containerWidth: 600, pages: a4, layout: a4Layout };

  it("maps a click at the right edge to the page width", () => {
    // cx = 623.9999, just inside the page div: x = 599.9999 / s
    const p = clientToPagePoint({ ...base, ...geo, clientX: 100 + 623.9999, clientY: 50 + 24 + 100 });
    expect(p).not.toBeNull();
    expect(p!.page).toBe(0);
    expect(p!.x).toBeCloseTo(595.28, 3);
    expect(p!.y).toBeCloseTo(100 / s, 9);
  });

  it("round-trips", () => {
    for (const [x, y] of [[0.5, 0.5], [297.64, 420.945], [595, 841]]) {
      const c = pagePointToContent({ ...geo, page: 0, x, y });
      expect(c).not.toBeNull();
      const p = clientToPagePoint({
        ...base,
        ...geo,
        clientWidth: 100000,
        clientHeight: 100000,
        clientX: 100 + c!.left,
        clientY: 50 + c!.top,
      });
      expect(p).not.toBeNull();
      expect(Math.abs(p!.x - x)).toBeLessThan(1e-9);
      expect(Math.abs(p!.y - y)).toBeLessThan(1e-9);
    }
  });
});
