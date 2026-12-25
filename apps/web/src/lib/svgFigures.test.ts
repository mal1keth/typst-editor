import { createTypstRenderer } from "@myriaddreamin/typst.ts";
import * as rendererModule from "@myriaddreamin/typst-ts-renderer";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadCompiler } from "@/test/typstCompiler";
import { createRequire, readBytes } from "@/test/node";

// Tests patches/@myriaddreamin__typst-ts-renderer.patch with the real compiler and renderer; the browser's classes are fakes.

/** Every drawImage: what was drawn, where to, and at which place and size. */
let drawn: { image: object; on: object; at: number[] }[] = [];

class Context {
  constructor(readonly canvas: object) {}
  drawImage(image: object, ...at: number[]) {
    drawn.push({ image, on: this.canvas, at });
  }
  measureText = () => ({ width: 1 });
  getTransform = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
}
for (const method of ["save", "restore", "setTransform", "scale", "translate", "fillRect", "clearRect", "fill", "clip"]) {
  Object.assign(Context.prototype, { [method]: () => {} });
}
class Bitmap {
  constructor(readonly width: number, readonly height: number) {}
}
class Canvas {
  constructor(readonly width: number, readonly height: number) {}
  getContext = () => new Context(this);
  transferToImageBitmap = () => new Bitmap(this.width, this.height);
}
class FakeImage {
  width = 300;
  height = 200;
  onload = () => {};
  #src = "";
  get src() {
    return this.#src;
  }
  set src(url: string) {
    this.#src = url;
    setTimeout(() => this.onload());
  }
}
const photo = new Bitmap(1, 1);

let compiler: Awaited<ReturnType<typeof loadCompiler>>;
const renderer = createTypstRenderer();

beforeAll(async () => {
  for (const [name, value] of Object.entries({
    Window: class {
      static [Symbol.hasInstance](): boolean {
        return true;
      }
    },
    createImageBitmap: async () => photo,
    CanvasRenderingContext2D: Context,
    OffscreenCanvasRenderingContext2D: Context,
    OffscreenCanvas: Canvas,
    ImageBitmap: Bitmap,
    Image: FakeImage,
    HTMLImageElement: FakeImage,
  })) vi.stubGlobal(name, value);
  vi.spyOn(console, "log").mockImplementation(() => {});
  compiler = await loadCompiler();
  const wasm = createRequire(import.meta.url).resolve("@myriaddreamin/typst-ts-renderer/wasm");
  await renderer.init({ getModule: () => readBytes(wasm), getWrapper: async () => rendererModule });
}, 30_000);
afterAll(() => vi.unstubAllGlobals());

/** Draws a page with this image, 60pt wide, and returns the drawing on the page itself. */
async function figure(name: string, bytes: Uint8Array) {
  compiler.mapShadow("/" + name, bytes);
  compiler.addSource("/main.typ", `#image("${name}", width: 60pt)`);
  const { result } = await compiler.compile({ mainFilePath: "/main.typ", format: 0 });
  drawn = [];
  const canvas = new Canvas(600, 800);
  await renderer.renderCanvas({ format: "vector", artifactContent: result!, canvas: new Context(canvas) as never, pageOffset: 0, pixelPerPt: 1 });
  const onPage = drawn.filter((d) => d.on === canvas);
  expect(onPage).toHaveLength(1);
  return onPage[0]!;
}
const svg = (extra = "") =>
  new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="9" height="9"/>${extra}</svg>`);

it("draws an SVG itself on the page, at the figure's size", async () => {
  const { image, at } = await figure("a.svg", svg());
  expect(image).toBeInstanceOf(FakeImage);
  expect(at.map(Math.round)).toEqual([0, 0, 60, 40]);
});

it("draws a large SVG from a copy of two million pixels", async () => {
  const { image, at } = await figure("large.svg", svg(`<!--${"x".repeat(250_000)}-->`));
  expect(image).toEqual(new Bitmap(1733, 1155));
  expect(at.map(Math.round)).toEqual([0, 0, 60, 40]);
  expect(drawn[0]).toMatchObject({ image: expect.any(FakeImage), at: [0, 0, 1733, 1155] });
});

it("draws a photo as before", async () => {
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  expect((await figure("a.png", png)).image).toBe(photo);
});
