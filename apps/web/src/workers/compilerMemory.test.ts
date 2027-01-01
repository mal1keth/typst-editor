import { expect, it, vi } from "vitest";
import { compilerMemory } from "./compilerMemory";

const GB = 2 ** 30;

it("keeps results for thirty compiles while the memory is small, and for two when it isn't", () => {
  const evict = vi.fn(), memory = { buffer: { byteLength: GB - 1 } as ArrayBuffer };
  const leftovers = compilerMemory({ snapshot: () => ({ free() {} }), evict }, memory);
  leftovers.tidy();
  memory.buffer = { byteLength: GB } as ArrayBuffer;
  leftovers.tidy();
  expect(evict.mock.calls).toEqual([[30], [2]]);
});

it("drops the old texts after every 120 million letters", () => {
  const evict_sources = vi.fn();
  const leftovers = compilerMemory({ snapshot: () => ({ free() {} }), evict_sources }, { buffer: new ArrayBuffer(0) });
  const text = "x".repeat(40e6);
  const dropped = Array.from({ length: 7 }, () => {
    leftovers.given(text);
    leftovers.tidy();
    return evict_sources.mock.calls.length;
  });
  expect(dropped).toEqual([0, 0, 1, 1, 1, 2, 2]);
});

it("frees each snapshot once, also with a compiler that can't forget", () => {
  const free = vi.fn(), raw = { root: "/", snapshot(root: unknown) { return { root, same: this.root === root, free }; } };
  const leftovers = compilerMemory(raw, { buffer: new ArrayBuffer(0) });
  expect(raw.snapshot("/")).toMatchObject({ root: "/", same: true });
  leftovers.tidy();
  leftovers.tidy();
  expect(free).toHaveBeenCalledTimes(1);
});
