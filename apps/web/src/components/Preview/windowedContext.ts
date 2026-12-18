// A 2D context whose origin is moved to (ox, oy), so the typst.ts canvas
// renderer can draw one window of a page into a small canvas.
//
// The renderer sets absolute matrices with setTransform and writes pixels with
// putImageData (which ignores the transform); every other call it makes
// follows the transform. Check this list against any typst.ts upgrade: a new
// absolute-coordinate call there would draw in the wrong place here.

type Fn = (...args: unknown[]) => unknown;

/** A Proxy of `ctx` that draws everything shifted by (-ox, -oy). It passes `instanceof CanvasRenderingContext2D`. */
export function windowedContext<T extends CanvasRenderingContext2D>(ctx: T, ox: number, oy: number): T {
  const call = (name: string, args: unknown[]) => (Reflect.get(ctx, name, ctx) as Fn).apply(ctx, args);

  const own = new Map<PropertyKey, Fn>([
    [
      "setTransform",
      (...args) => {
        if (args.length >= 6) {
          const [a, b, c, d, e, f] = args as number[];
          return call("setTransform", [a, b, c, d, e - ox, f - oy]);
        }
        const m = (args[0] ?? {}) as DOMMatrix2DInit;
        return call("setTransform", [
          m.a ?? m.m11 ?? 1,
          m.b ?? m.m12 ?? 0,
          m.c ?? m.m21 ?? 0,
          m.d ?? m.m22 ?? 1,
          (m.e ?? m.m41 ?? 0) - ox,
          (m.f ?? m.m42 ?? 0) - oy,
        ]);
      },
    ],
    ["resetTransform", () => call("setTransform", [1, 0, 0, 1, -ox, -oy])],
    [
      "getTransform",
      () => {
        const m = call("getTransform", []) as DOMMatrix;
        m.e += ox;
        m.f += oy;
        return m;
      },
    ],
    ["putImageData", (img, dx, dy, ...rest) => call("putImageData", [img, (dx as number) - ox, (dy as number) - oy, ...rest])],
    ["getImageData", (sx, sy, ...rest) => call("getImageData", [(sx as number) - ox, (sy as number) - oy, ...rest])],
  ]);

  // Native methods must run with the real context as `this`; bound copies are kept per method.
  const bound = new Map<PropertyKey, { fn: Fn; bound: Fn }>();

  ctx.setTransform(1, 0, 0, 1, -ox, -oy);
  return new Proxy(ctx, {
    get(target, prop) {
      const o = own.get(prop);
      if (o) return o;
      const v: unknown = Reflect.get(target, prop, target);
      if (typeof v !== "function" || prop === "constructor") return v;
      const hit = bound.get(prop);
      if (hit && hit.fn === v) return hit.bound;
      const b = (v as Fn).bind(target);
      bound.set(prop, { fn: v as Fn, bound: b });
      return b;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}
