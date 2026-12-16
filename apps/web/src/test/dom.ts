// Side-effect module: a jsdom window whose globals are copied onto globalThis,
// inside vitest's node environment. The Typst wasm parser loads only in the
// node environment (not under the jsdom environment), so tests that load the
// language import this first instead of using `@vitest-environment jsdom`.
// @ts-expect-error jsdom ships no types here and @types/jsdom is not a dependency
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://127.0.0.1/",
  pretendToBeVisual: true,
});
const win = dom.window as unknown as Record<string, unknown>;
for (const name of Object.getOwnPropertyNames(dom.window)) {
  if (name in globalThis) continue;
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get: () => win[name],
    set: (v: unknown) =>
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: v }),
  });
}
Object.defineProperty(globalThis, "navigator", { configurable: true, get: () => win.navigator });
for (const name of [
  "window",
  "document",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
  "MutationObserver",
  "KeyboardEvent",
]) {
  const value = win[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value:
      typeof value === "function" && !/^[A-Z]/.test(name)
        ? (value as (...a: unknown[]) => unknown).bind(dom.window)
        : value,
  });
}
(globalThis as Record<string, unknown>).self = dom.window;

// Layout methods CodeMirror measures with, which jsdom lacks.
const emptyRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
const zeroRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 });
const w = dom.window as unknown as {
  Range: { prototype: Record<string, unknown> };
  Element: { prototype: Record<string, unknown> };
};
w.Range.prototype.getClientRects ??= emptyRects;
w.Range.prototype.getBoundingClientRect ??= zeroRect;
w.Element.prototype.getClientRects ??= emptyRects;

export {};
