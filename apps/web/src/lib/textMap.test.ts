import { describe, it, expect } from "vitest";
import { mapOffset } from "./textMap";
import { normalizeLineEndings } from "./lineEndings";

describe("mapOffset", () => {
  it("is the identity on equal texts", () => {
    const t = "ab\ncd";
    for (let o = 0; o <= t.length; o++) expect(mapOffset(t, t, o)).toBe(o);
    const c = "a\r\nb\r\n";
    for (let o = 0; o <= c.length; o++) {
      if (o === 2 || o === 5) continue; // between CR and LF, covered below
      expect(mapOffset(c, c, o)).toBe(o);
    }
  });

  it("shifts offsets after an insertion in the middle", () => {
    // "hello world" -> "hello brave world": P = 6, S = 5, delta = +6
    const f = "hello world";
    const t = "hello brave world";
    expect(mapOffset(f, t, 0)).toBe(0);
    expect(mapOffset(f, t, 3)).toBe(3);
    expect(mapOffset(f, t, 8)).toBe(14);
    expect(mapOffset(f, t, 11)).toBe(17);
  });

  it("handles insertion before the offset's text", () => {
    // "abc" -> "XXabc": P = 0, S = 3, delta = +2
    expect(mapOffset("abc", "XXabc", 1)).toBe(3);
    expect(mapOffset("abc", "XXabc", 3)).toBe(5);
  });

  it("handles insertion after the offset's text", () => {
    // "abc" -> "abcXX": P = 3
    expect(mapOffset("abc", "abcXX", 1)).toBe(1);
    expect(mapOffset("abc", "abcXX", 2)).toBe(2);
  });

  it("handles insertion around the offset", () => {
    // "abc" -> "XabcY": P = 0, S = 0; inside region -> 0; end >= 3 -> 3 + 2
    expect(mapOffset("abc", "XabcY", 0)).toBe(0);
    expect(mapOffset("abc", "XabcY", 1)).toBe(0);
    expect(mapOffset("abc", "XabcY", 2)).toBe(0);
    expect(mapOffset("abc", "XabcY", 3)).toBe(5);
  });

  it("maps an offset inside a deleted region to the region start", () => {
    // "hello brave world" -> "hello world": P = 6, S = 5, delta = -6
    const f = "hello brave world";
    const t = "hello world";
    expect(mapOffset(f, t, 3)).toBe(3);
    expect(mapOffset(f, t, 8)).toBe(6);
    expect(mapOffset(f, t, 12)).toBe(6);
    expect(mapOffset(f, t, 17)).toBe(11);
  });

  it("handles a replacement", () => {
    // "abcdef" -> "abXYZef": P = 2, S = 2, delta = +1
    const f = "abcdef";
    const t = "abXYZef";
    expect(mapOffset(f, t, 1)).toBe(1);
    expect(mapOffset(f, t, 3)).toBe(2);
    expect(mapOffset(f, t, 4)).toBe(5);
    expect(mapOffset(f, t, 5)).toBe(6);
    expect(mapOffset(f, t, 6)).toBe(7);
  });

  it("clamps the offset into [0, fromText.length]", () => {
    expect(mapOffset("abcdef", "abXYZef", -5)).toBe(0);
    expect(mapOffset("abcdef", "abXYZef", 100)).toBe(7);
    expect(mapOffset("abc", "abc", -1)).toBe(0);
    expect(mapOffset("abc", "abc", 99)).toBe(3);
  });

  it("maps from a CRLF text to an LF text", () => {
    // "a\r\nb\r\nc\r\nd": raw offset 9 is 'd' = normalised 6
    const f = "a\r\nb\r\nc\r\nd";
    const t = "a\nb\nc\nd";
    expect(mapOffset(f, t, 0)).toBe(0);
    expect(mapOffset(f, t, 3)).toBe(2);
    expect(mapOffset(f, t, 4)).toBe(3);
    expect(mapOffset(f, t, 9)).toBe(6);
    expect(mapOffset(f, t, 10)).toBe(7);
  });

  it("maps from an LF text to a CRLF text", () => {
    // normalised 6 -> three line breaks before -> raw 9
    const f = "a\nb\nc\nd";
    const t = "a\r\nb\r\nc\r\nd";
    expect(mapOffset(f, t, 0)).toBe(0);
    expect(mapOffset(f, t, 2)).toBe(3);
    expect(mapOffset(f, t, 6)).toBe(9);
    expect(mapOffset(f, t, 7)).toBe(10);
  });

  it("treats an offset between CR and LF as before the CR", () => {
    // "x\r\ny": offset 2 is between \r and \n -> normalised 1
    expect(mapOffset("x\r\ny", "x\ny", 2)).toBe(1);
    expect(mapOffset("x\r\ny", "x\r\ny", 2)).toBe(1);
    expect(mapOffset("x\ny", "x\r\ny", 1)).toBe(1);
  });

  it("treats a lone CR as a line break of width 1", () => {
    const f = "a\rb";
    for (let o = 0; o <= 3; o++) {
      expect(mapOffset(f, "a\nb", o)).toBe(o);
      expect(mapOffset(f, f, o)).toBe(o);
    }
    // normalised "a\nb" vs "a\nbc": P = 3
    expect(mapOffset("a\rb", "a\rbc", 1)).toBe(1);
    expect(mapOffset("a\rb", "a\rbc", 2)).toBe(2);
  });
});

function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("mapOffset property", () => {
  it("keeps the character for offsets outside a single-region edit", () => {
    const rand = rng(42);
    const alphabet = ["a", "b", "c", " ", "\n", "\r\n"];
    // Tokens keep "\r\n" atomic so an edit never splits or creates a CRLF.
    const gen = (n: number) => {
      const toks: string[] = [];
      for (let i = 0; i < n; i++) toks.push(alphabet[Math.floor(rand() * alphabet.length)]);
      return toks;
    };
    for (let n = 0; n < 300; n++) {
      const toks = gen(Math.floor(rand() * 20));
      let a = Math.floor(rand() * (toks.length + 1));
      let b = Math.floor(rand() * (toks.length + 1));
      if (a > b) [a, b] = [b, a];
      const from = toks.join("");
      const rep = gen(Math.floor(rand() * 5)).join("");
      const start = toks.slice(0, a).join("").length;
      const end = toks.slice(0, b).join("").length;
      const to = from.slice(0, start) + rep + from.slice(end);

      const nf = normalizeLineEndings(from);
      const nt = normalizeLineEndings(to);
      const ns = normalizeLineEndings(from.slice(0, start)).length;
      const ne = normalizeLineEndings(from.slice(0, end)).length;

      for (let o = -2; o <= from.length + 2; o++) {
        const m = mapOffset(from, to, o);
        expect(Number.isInteger(m)).toBe(true);
        expect(m).toBeGreaterThanOrEqual(0);
        expect(m).toBeLessThanOrEqual(to.length);
        if (o < 0 || o > from.length) continue;
        if (from[o - 1] === "\r" && from[o] === "\n") continue; // inside a CRLF
        const ni = normalizeLineEndings(from.slice(0, o)).length;
        if (ni >= nf.length) continue;
        if (!(ni < ns || ni >= ne)) continue; // inside the edited region
        // the mapped raw offset must not sit inside a CRLF of toText
        expect(to[m - 1] === "\r" && to[m] === "\n").toBe(false);
        const mi = normalizeLineEndings(to.slice(0, m)).length;
        expect(nt[mi]).toBe(nf[ni]);
      }
    }
  });
});
