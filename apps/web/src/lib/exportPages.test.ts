import "@/test/dom";
import { expect, it } from "vitest";
import twoPages from "./__fixtures__/two-pages.svg?raw";
import { splitSvg } from "./exportPages";
import { parsePages } from "./parsePages";

it("reads page ranges", () => {
  expect(parsePages("", 3)).toEqual([0, 1, 2]);
  expect(parsePages("3, 1-2,2", 5)).toEqual([0, 1, 2]);
  expect(parsePages("4-", 5)).toEqual([3, 4]);
  expect(parsePages("-2", 5)).toEqual([0, 1]);
  for (const bad of ["0", "6", "3-2", "a", "-", "1,,2", "1 2"]) expect(parsePages(bad, 5)).toBeNull();
});

it("splits the document's SVG into pages that stand alone", () => {
  const [second, first] = splitSvg(twoPages, [1, 0]);
  expect(first).toContain('viewBox="0 0 200 100"');
  expect(second).toContain('viewBox="0 0 100 50"');
  for (const svg of [first!, second!]) {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    const ids = [...doc.querySelectorAll("[id]")].map((el) => el.id);
    // A space is used but has no outline to define.
    const uses = [...svg.matchAll(/(?:href="|url\()#([^")]+)/g)].map((m) => m[1]).filter((id) => twoPages.includes(`id="${id}"`));
    expect(uses.length).toBeGreaterThan(0);
    expect(new Set(uses)).toEqual(new Set(ids));
    expect(svg).not.toMatch(/foreignObject|var\(|<style|translate\(0, 100\)/);
  }
  expect(first).toContain("linearGradient");
  expect(second).not.toContain("linearGradient");
});

it("writes links and see-through colours the way SVG 1.1 knows", () => {
  const [svg] = splitSvg(
    `<svg xmlns="http://www.w3.org/2000/svg"><defs><path id="g"/></defs><g class="typst-page" data-page-width="10" data-page-height="10"><use href="#g"/><path fill="#fffd1180"/></g></svg>`,
    [0],
  );
  expect(svg).toContain('xlink:href="#g"');
  expect(svg).toContain('fill="#fffd11" fill-opacity="0.502"');
});
