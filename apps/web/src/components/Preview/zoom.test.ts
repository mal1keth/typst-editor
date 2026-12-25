import { expect, it } from "vitest";
import { centringInset, fitZoom } from "./zoom";

it("fits a page's height, and with it the width when asked for the page", () => {
  expect(fitZoom("height", 816, 1600)).toBe(0.5);
  expect(fitZoom("page", 816, 1600)).toBe(0.5);
  expect(fitZoom("height", 816, 400)).toBe(2);
  expect(fitZoom("page", 816, 400)).toBe(1);
});

it("centres only below 100%", () => {
  expect([0.5, 1, 2].map((z) => centringInset(800, z))).toEqual([200, 0, 0]);
});
