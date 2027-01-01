import { expect, it, vi } from "vitest";
import { compilerMemory } from "./compilerMemory";

const GB = 2 ** 30;

/** A compiler with `bytes` of memory, and `n` compiles of it, each of a new text unless it is given. */
function setup(bytes: number) {
  const free = vi.fn(), evict = vi.fn(), evict_sources = vi.fn(), added = vi.fn();
  const raw = {
    root: "/",
    snapshot(root: unknown) { return { root, same: this.root === root, free }; },
    add_source(path: string, text: string) { added(this.root, path, text); },
    evict,
    evict_sources,
  };
  const tidy = compilerMemory(raw, { buffer: { byteLength: bytes } as ArrayBuffer });
  let typed = 0;
  /** How often results were dropped. */
  const compile = (n: number, success = true, text?: string) => {
    evict.mockClear();
    for (let i = 0; i < n; i++) {
      raw.add_source("/main.typ", text ?? `text ${typed++}`);
      raw.snapshot("/");
      tidy(success);
    }
    return evict.mock.calls.length;
  };
  return { raw, tidy, compile, added, free, evict, evict_sources };
}

it("keeps results for thirty compiles while the memory is small, and for two when it isn't", () => {
  for (const [bytes, age] of [[GB - 1, 30], [GB, 2]]) {
    const { compile, evict } = setup(bytes);
    compile(1);
    expect(evict.mock.calls).toEqual([[age]]);
  }
});

it("doesn't count ten compiles in a row that fail, but those after them", () => {
  const { compile } = setup(GB);
  expect([compile(10, false), compile(1), compile(10, false), compile(3, false)]).toEqual([0, 1, 0, 3]);
});

it("doesn't count a compile of the same text", () => {
  const { compile, free, added } = setup(GB);
  expect([compile(3, true, "one"), compile(1, true, "two"), compile(1, true, "one")]).toEqual([1, 1, 1]);
  expect(free).toHaveBeenCalledTimes(5);
  expect(added.mock.calls[0]).toEqual(["/", "/main.typ", "one"]);
});

it("drops the old texts after every 120 million letters", () => {
  const { compile, evict_sources } = setup(0);
  const texts = ["x".repeat(40e6), "y".repeat(40e6)];
  const dropped = Array.from({ length: 7 }, (_, i) => (compile(1, true, texts[i % 2]), evict_sources.mock.calls.length));
  expect(dropped).toEqual([0, 0, 1, 1, 1, 2, 2]);
});

it("frees each snapshot once, and does nothing without one", () => {
  const { raw, tidy, free } = setup(0);
  expect(raw.snapshot("/")).toMatchObject({ root: "/", same: true });
  tidy(true);
  tidy(true);
  expect(free).toHaveBeenCalledTimes(1);
});

it("works with a compiler that can't forget", () => {
  const free = vi.fn(), raw = { snapshot: () => ({ free }), add_source: vi.fn<(path: string, text: string) => void>() }, tidy = compilerMemory(raw, { buffer: new ArrayBuffer(0) });
  raw.add_source("/main.typ", "x".repeat(121e6));
  raw.snapshot();
  tidy(true);
  expect(free).toHaveBeenCalledTimes(1);
});
