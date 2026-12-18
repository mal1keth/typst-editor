import { describe, expect, it, vi } from "vitest";
import type { TextBox } from "@/lib/jump";
import { createHoverController, MISS_RADIUS_PT, type HoverHit } from "./hoverController";

const B: TextBox = { x: 10, y: 10, w: 20, h: 10 };

interface Req {
  page: number;
  x: number;
  y: number;
  resolve: (b: TextBox | null) => void;
  reject: (e: unknown) => void;
}

function setup() {
  const reqs: Req[] = [];
  const hitTest = vi.fn((page: number, x: number, y: number) => {
    return new Promise<TextBox | null>((resolve, reject) => {
      reqs.push({ page, x, y, resolve, reject });
    });
  });
  const onChange = vi.fn<(hit: HoverHit | null) => void>();
  const c = createHoverController({ hitTest, onChange });
  return { c, hitTest, onChange, reqs };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

async function withHit() {
  const s = setup();
  s.c.move({ page: 0, x: 15, y: 15 });
  s.reqs[0].resolve(B);
  await flush();
  s.onChange.mockClear();
  s.hitTest.mockClear();
  return s;
}

describe("hoverController", () => {
  it("exports the miss radius", () => {
    expect(MISS_RADIUS_PT).toBe(2);
  });

  it("requests, then sets current and notifies", async () => {
    const { c, hitTest, onChange, reqs } = setup();
    c.move({ page: 0, x: 15, y: 15 });
    expect(hitTest).toHaveBeenCalledTimes(1);
    expect(hitTest).toHaveBeenCalledWith(0, 15, 15);
    reqs[0].resolve(B);
    await flush();
    expect(c.current).toEqual({ page: 0, box: B });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ page: 0, box: B });
  });

  it("moves inside the box, edges included, do nothing", async () => {
    const { c, hitTest, onChange } = await withHit();
    c.move({ page: 0, x: 12, y: 12 });
    c.move({ page: 0, x: 10, y: 10 });
    c.move({ page: 0, x: 30, y: 20 });
    expect(hitTest).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("leaving the box clears at once and requests", async () => {
    const { c, hitTest, onChange } = await withHit();
    c.move({ page: 0, x: 40, y: 15 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null);
    expect(c.current).toBeNull();
    expect(hitTest).toHaveBeenCalledWith(0, 40, 15);
  });

  it("allows one request in flight, latest pending wins", async () => {
    const { c, hitTest, onChange, reqs } = setup();
    c.move({ page: 0, x: 15, y: 15 }); // a
    c.move({ page: 0, x: 100, y: 100 }); // b
    c.move({ page: 0, x: 15.5, y: 15.5 }); // c
    expect(hitTest).toHaveBeenCalledTimes(1);
    reqs[0].resolve(B); // contains a
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(hitTest).toHaveBeenCalledTimes(2);
    expect(hitTest).toHaveBeenLastCalledWith(0, 15.5, 15.5);
    expect(hitTest).not.toHaveBeenCalledWith(0, 100, 100);
    reqs[1].resolve(B);
    await flush();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ page: 0, box: B });
  });

  it("a miss suppresses requests within the radius on that page", async () => {
    const { c, hitTest, onChange, reqs } = setup();
    c.move({ page: 0, x: 50, y: 50 });
    reqs[0].resolve(null);
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    c.move({ page: 0, x: 51, y: 51 });
    expect(hitTest).toHaveBeenCalledTimes(1);
    c.move({ page: 0, x: 52.5, y: 50 });
    expect(hitTest).toHaveBeenCalledTimes(2);
    reqs[1].resolve(null);
    await flush();
    c.move({ page: 1, x: 52.5, y: 50 });
    expect(hitTest).toHaveBeenCalledTimes(3);
  });

  it("same point on another page is requested after a miss", async () => {
    const { c, hitTest, reqs } = setup();
    c.move({ page: 0, x: 50, y: 50 });
    reqs[0].resolve(null);
    await flush();
    c.move({ page: 1, x: 50, y: 50 });
    expect(hitTest).toHaveBeenCalledTimes(2);
  });

  it("a box not containing the point is a miss", async () => {
    const { c, hitTest, onChange, reqs } = setup();
    c.move({ page: 0, x: 50, y: 50 });
    reqs[0].resolve(B);
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(c.current).toBeNull();
    c.move({ page: 0, x: 51, y: 51 });
    expect(hitTest).toHaveBeenCalledTimes(1);
  });

  it("a rejection is a miss and later far moves call again", async () => {
    const { c, hitTest, onChange, reqs } = setup();
    c.move({ page: 0, x: 50, y: 50 });
    reqs[0].reject(new Error("x"));
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    c.move({ page: 0, x: 51, y: 51 });
    expect(hitTest).toHaveBeenCalledTimes(1);
    c.move({ page: 0, x: 80, y: 80 });
    expect(hitTest).toHaveBeenCalledTimes(2);
  });

  it("clear invalidates the in-flight result and notifies only when set", async () => {
    const { c, onChange, reqs } = setup();
    c.move({ page: 0, x: 15, y: 15 });
    c.clear();
    reqs[0].resolve(B);
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    expect(c.current).toBeNull();
    c.clear();
    expect(onChange).not.toHaveBeenCalled();

    const s = await withHit();
    s.c.clear();
    expect(s.onChange).toHaveBeenCalledTimes(1);
    expect(s.onChange).toHaveBeenCalledWith(null);
  });

  it("clear forgets the last miss", async () => {
    const { c, hitTest, reqs } = setup();
    c.move({ page: 0, x: 50, y: 50 });
    reqs[0].resolve(null);
    await flush();
    c.clear();
    c.move({ page: 0, x: 50.5, y: 50 });
    expect(hitTest).toHaveBeenCalledTimes(2);
  });

  it("clearPage only affects its page", async () => {
    const a = await withHit();
    a.c.clearPage(1);
    expect(a.onChange).not.toHaveBeenCalled();
    expect(a.c.current).not.toBeNull();
    a.c.clearPage(0);
    expect(a.onChange).toHaveBeenCalledTimes(1);
    expect(a.onChange).toHaveBeenCalledWith(null);

    const b = setup();
    b.c.move({ page: 0, x: 15, y: 15 });
    b.c.clearPage(0);
    b.reqs[0].resolve(B);
    await flush();
    expect(b.onChange).not.toHaveBeenCalled();
    expect(b.c.current).toBeNull();
  });

  it("move(null) behaves as clear", async () => {
    const { c, onChange } = await withHit();
    c.move(null);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null);
    expect(c.current).toBeNull();
  });
});
