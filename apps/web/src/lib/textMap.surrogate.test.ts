import { describe, expect, it } from "vitest";
import { mapOffset } from "./textMap";

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

function splitsPair(text: string, i: number): boolean {
  return i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i));
}

describe("mapOffset surrogate pairs", () => {
  const cases: Array<[string, string]> = [
    ["x😀😀y", "x😁y"],
    ["x😁y", "x😀😀y"],
    ["a😀b", "a😁b"],
    ["😀😀", "😀😁😀"],
    ["ab😀", "ab😁"],
    ["😀ab", "😁ab"],
  ];
  for (const [a, b] of cases) {
    it(`never splits a pair: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`, () => {
      for (let o = 0; o <= a.length; o++) {
        const r = mapOffset(a, b, o);
        expect(r).toBeGreaterThanOrEqual(0);
        expect(r).toBeLessThanOrEqual(b.length);
        expect(splitsPair(b, r), `offset ${o} -> ${r}`).toBe(false);
      }
    });
  }

  it("identity still holds with astral characters", () => {
    const t = "x😀😀y";
    for (let o = 0; o <= t.length; o++) expect(mapOffset(t, t, o)).toBe(o);
  });

  it("keeps offsets before and after the change", () => {
    expect(mapOffset("x😀😀y", "x😁y", 0)).toBe(0);
    expect(mapOffset("x😀😀y", "x😁y", 5)).toBe(3);
  });
});
