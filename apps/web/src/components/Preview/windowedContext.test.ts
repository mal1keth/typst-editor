import { describe, it, expect } from "vitest";
import { windowedContext } from "./windowedContext";

interface Call {
  name: string;
  args: unknown[];
  self: unknown;
}

// Stands in for CanvasRenderingContext2D (tests run in node).
class FakeCtx {
  calls: Call[] = [];
  fillStyle = "#000000";
  matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  private record(name: string, args: unknown[]) {
    this.calls.push({ name, args, self: this });
  }
  setTransform(...args: unknown[]) {
    this.record("setTransform", args);
    const [a, b, c, d, e, f] = args as number[];
    this.matrix = { a, b, c, d, e, f };
  }
  getTransform() {
    return { ...this.matrix };
  }
  putImageData(...args: unknown[]) {
    this.record("putImageData", args);
  }
  getImageData(...args: unknown[]) {
    this.record("getImageData", args);
    return "pixels";
  }
  fillRect(...args: unknown[]) {
    this.record("fillRect", args);
  }
}

function setup(ox = 100, oy = 50) {
  const fake = new FakeCtx();
  const ctx = windowedContext(fake as unknown as CanvasRenderingContext2D, ox, oy) as unknown as FakeCtx;
  return { fake, ctx };
}

function last(fake: FakeCtx): Call {
  return fake.calls[fake.calls.length - 1];
}

describe("windowedContext", () => {
  it("offsets the transform before the first call", () => {
    const { fake } = setup();
    expect(fake.calls).toEqual([{ name: "setTransform", args: [1, 0, 0, 1, -100, -50], self: fake }]);
  });

  it("offsets setTransform with six numbers", () => {
    const { fake, ctx } = setup();
    ctx.setTransform(2, 0, 0, 2, 30, 40);
    expect(last(fake).args).toEqual([2, 0, 0, 2, -70, -10]);
  });

  it("offsets setTransform with a matrix dict", () => {
    const { fake, ctx } = setup();
    ctx.setTransform({ a: 3, d: 3, e: 5, f: 6 });
    expect(last(fake).args).toEqual([3, 0, 0, 3, -95, -44]);
    ctx.setTransform();
    expect(last(fake).args).toEqual([1, 0, 0, 1, -100, -50]);
  });

  it("maps resetTransform to the offset identity", () => {
    const { fake, ctx } = setup();
    ctx.setTransform(2, 0, 0, 2, 30, 40);
    fake.calls = [];
    (ctx as unknown as CanvasRenderingContext2D).resetTransform();
    expect(fake.calls).toEqual([{ name: "setTransform", args: [1, 0, 0, 1, -100, -50], self: fake }]);
  });

  it("gives back the un-offset transform", () => {
    const { ctx } = setup();
    ctx.setTransform(2, 0, 0, 2, 30, 40);
    expect(ctx.getTransform()).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 30, f: 40 });
  });

  it("offsets putImageData with 3 and 7 arguments", () => {
    const { fake, ctx } = setup();
    ctx.putImageData("img", 110, 60);
    expect(last(fake).args).toEqual(["img", 10, 10]);
    ctx.putImageData("img", 110, 60, 1, 2, 3, 4);
    expect(last(fake).args).toEqual(["img", 10, 10, 1, 2, 3, 4]);
  });

  it("offsets getImageData", () => {
    const { fake, ctx } = setup();
    expect(ctx.getImageData(120, 70, 8, 9)).toBe("pixels");
    expect(last(fake).args).toEqual([20, 20, 8, 9]);
  });

  it("runs other methods on the target with their arguments untouched", () => {
    const { fake, ctx } = setup();
    ctx.fillRect(1, 2, 3, 4);
    expect(last(fake)).toEqual({ name: "fillRect", args: [1, 2, 3, 4], self: fake });
  });

  it("sets properties on the target", () => {
    const { fake, ctx } = setup();
    ctx.fillStyle = "#ff0000";
    expect(fake.fillStyle).toBe("#ff0000");
    expect(ctx.fillStyle).toBe("#ff0000");
  });

  it("passes instanceof", () => {
    const { ctx } = setup();
    expect(ctx instanceof FakeCtx).toBe(true);
  });
});
