import { describe, expect, it } from "vitest";
import { glyphMask, INK } from "./glyphMask";

type Rgb = readonly [number, number, number];

function pixels(colours: readonly Rgb[]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(colours.length * 4);
  colours.forEach(([r, g, b], i) => out.set([r, g, b, 255], i * 4));
  return out;
}

function rgba(mask: Uint8ClampedArray): number[][] {
  return Array.from({ length: mask.length / 4 }, (_, i) => Array.from(mask.slice(i * 4, i * 4 + 4)));
}

const opaque = (rgb: Rgb) => [...rgb, 255];

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const FILL: Rgb = [0xcf, 0xe0, 0xf5];
const W = opaque(WHITE);
const I = opaque(INK);

describe("glyphMask", () => {
  it("white page: background copied, black recoloured to ink, anti-aliased grey half way", () => {
    const grey: Rgb = [128, 128, 128];
    const px = rgba(glyphMask(pixels([WHITE, WHITE, WHITE, WHITE, BLACK, BLACK, grey]), INK));
    expect(px.slice(0, 6)).toEqual([W, W, W, W, I, I]);
    // Grey 128 is about half coverage. The noise floor (8 of 255) moves coverage by under 0.04,
    // so each channel is within 0.04 of its white-to-ink distance (plus rounding) of the midpoint.
    expect(px[6][3]).toBe(255);
    for (let k = 0; k < 3; k++) {
      const mid = (WHITE[k] + INK[k]) / 2;
      expect(Math.abs(px[6][k] - mid)).toBeLessThanOrEqual(0.04 * Math.abs(WHITE[k] - INK[k]) + 0.5);
    }
  });

  it("light blue fill: the fill is copied exactly and only the text is ink", () => {
    const F = opaque(FILL);
    const px = rgba(glyphMask(pixels([FILL, FILL, FILL, BLACK, FILL, BLACK]), INK));
    expect(px).toEqual([F, F, F, I, F, I]);
  });

  it("coloured text on white", () => {
    const blue: Rgb = [0x1f, 0x4f, 0xd0];
    const px = rgba(glyphMask(pixels([WHITE, blue, WHITE, WHITE, blue]), INK));
    expect(px).toEqual([W, I, W, W, I]);
  });

  it("light text on a dark fill", () => {
    const fill: Rgb = [0x20, 0x20, 0x30];
    const F = opaque(fill);
    const px = rgba(glyphMask(pixels([fill, WHITE, fill, fill, WHITE]), INK));
    expect(px).toEqual([F, I, F, F, I]);
  });

  it("an equal count picks the lighter colour as background", () => {
    const px = rgba(glyphMask(pixels([BLACK, WHITE, BLACK, WHITE]), INK));
    expect(px).toEqual([I, W, I, W]);
  });

  it("a box of one colour comes out as an exact opaque copy", () => {
    const src = pixels([BLACK, BLACK, BLACK]);
    expect(Array.from(glyphMask(src, INK))).toEqual(Array.from(src));
  });

  it("differences under the noise floor are copied exactly", () => {
    const near: Rgb = [250, 250, 250];
    const empty = pixels([WHITE, WHITE, near]);
    expect(Array.from(glyphMask(empty, INK))).toEqual(Array.from(empty));
    // Also next to real ink, where the noise floor alone keeps the pixel out of the glyph.
    const px = rgba(glyphMask(pixels([WHITE, WHITE, near, BLACK]), INK));
    expect(px).toEqual([W, W, opaque(near), I]);
  });

  it("an empty input gives an empty output", () => {
    expect(glyphMask(new Uint8ClampedArray(0), INK)).toHaveLength(0);
  });

  it("every pixel is opaque: background copied, glyph pixels between the background and ink", () => {
    const glyph: Rgb[] = [BLACK, [100, 110, 120], [180, 190, 200], [0x1f, 0x4f, 0xd0]];
    const px = rgba(glyphMask(pixels([FILL, FILL, FILL, FILL, FILL, ...glyph]), INK));
    expect(px).toHaveLength(5 + glyph.length);
    expect(px.slice(0, 5)).toEqual(Array(5).fill(opaque(FILL)));
    for (const [r, g, b, a] of px.slice(5)) {
      expect(a).toBe(255);
      [r, g, b].forEach((v, k) => {
        expect(v).toBeGreaterThanOrEqual(Math.min(FILL[k], INK[k]));
        expect(v).toBeLessThanOrEqual(Math.max(FILL[k], INK[k]));
      });
    }
  });
});
