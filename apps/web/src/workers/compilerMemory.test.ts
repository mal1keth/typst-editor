import { expect, it, vi } from "vitest";
import { compilerMemory } from "./compilerMemory";

const GB = 2 ** 30;

const text = "x".repeat(40e6);
/** A compiler with `bytes` of memory, and a compile of it. */
function setup(bytes: number) {
  const free = vi.fn(), evict = vi.fn(), evict_sources = vi.fn(), memory = { buffer: { byteLength: bytes } as ArrayBuffer };
  const raw = { root: "/", snapshot(root: unknown) { return { root, same: this.root === root, free }; }, evict, evict_sources };
  const leftovers = compilerMemory(raw, memory);
  const compile = (success = true) => {
    raw.snapshot("/");
    leftovers.given(text);
    leftovers.tidy(success);
  };
  return { raw, leftovers, compile, free, evict, evict_sources };
}

it("keeps results for thirty compiles while the memory is small, then for two, or ten after an error", () => {
  const small = setup(GB - 1), large = setup(GB);
  for (const { compile } of [small, large]) for (const success of [true, false]) compile(success);
  expect(small.evict.mock.calls).toEqual([[30], [30]]);
  expect(large.evict.mock.calls).toEqual([[2], [10]]);
});

it("drops the old texts after every 120 million letters", () => {
  const { compile, evict_sources } = setup(0);
  const dropped = Array.from({ length: 7 }, () => (compile(), evict_sources.mock.calls.length));
  expect(dropped).toEqual([0, 0, 1, 1, 1, 2, 2]);
});

it("frees each snapshot once, and does nothing without one", () => {
  const { raw, leftovers, free, evict } = setup(0);
  expect(raw.snapshot("/")).toMatchObject({ root: "/", same: true });
  leftovers.tidy(true);
  leftovers.tidy(false);
  expect(free).toHaveBeenCalledTimes(1);
  expect(evict).toHaveBeenCalledTimes(1);
});

it("works with a compiler that can't forget", () => {
  const raw = { snapshot: () => ({ free }) }, free = vi.fn(), leftovers = compilerMemory(raw, { buffer: new ArrayBuffer(0) });
  raw.snapshot();
  leftovers.given(text.repeat(4));
  leftovers.tidy(true);
  expect(free).toHaveBeenCalledTimes(1);
});
