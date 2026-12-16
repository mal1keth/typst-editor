import { before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  REPO_ROOT, loadCompiler, readFixture, mountFixture, compileVector, renderSvg,
} from "./lib/load.mjs";
import { parseTransform, apply, parseRuns, glyphPoint, findWord } from "./lib/svg-runs.mjs";

// This suite works against the stock package when ours is not built.
if (!process.env.JUMP_COMPILER_PKG && !existsSync(path.join(REPO_ROOT, "wasm/dist/typst-ts-web-compiler"))) {
  process.env.JUMP_COMPILER_PKG = "apps/web/node_modules/@myriaddreamin/typst-ts-web-compiler";
}

const close = (p, x, y) => {
  assert.ok(Math.abs(p.x - x) < 1e-9 && Math.abs(p.y - y) < 1e-9, `got (${p.x}, ${p.y}), want (${x}, ${y})`);
};

test("parseTransform", () => {
  close(apply(parseTransform("translate(1,2)"), 1, 1), 2, 3);
  close(apply(parseTransform("scale(2,-3)"), 1, 1), 2, -3);
  close(apply(parseTransform("matrix(1,2,3,4,5,6)"), 1, 1), 9, 12);
  close(apply(parseTransform("rotate(90)"), 1, 1), -1, 1);
  close(apply(parseTransform(""), 4, 5), 4, 5);
  // composed: translate applied last
  close(apply(parseTransform("translate(10 20) scale(2,3)"), 1, 1), 12, 23);
});

let runs;
before(async () => {
  const driver = await loadCompiler();
  mountFixture(driver, readFixture("basic"));
  const { artifact } = await compileVector(driver);
  assert.ok(artifact, "compile failed");
  runs = parseRuns(await renderSvg(artifact));
});

test("runs cover both pages and expected texts", () => {
  assert.ok(runs.some((r) => r.page === 0));
  assert.ok(runs.some((r) => r.page === 1));
  const all = runs.map((r) => r.text).join(" ");
  for (const s of ["Über café bravo charlie.", "Delta", "india", "Juliet Kilo Ltd", "hotel", "foxtrot"]) {
    assert.ok(all.includes(s), `missing "${s}" in: ${all}`);
  }
  for (const r of runs) {
    assert.equal(r.glyphX.length, [...r.text].length, `glyph count mismatch in run "${r.text}"`);
  }
});

test("glyphPoint of bravo lies in the page above the baseline", () => {
  const { run, charIndex } = findWord(runs, "bravo");
  const p = glyphPoint(run, charIndex, 0.25);
  assert.ok(p.x > 0 && p.x < 300 && p.y > 0 && p.y < 200, JSON.stringify(p));
  assert.ok(p.y >= run.baseline.y - 11 && p.y <= run.baseline.y, `y ${p.y} vs baseline ${run.baseline.y}`);
});

test("run count matches text groups", async () => {
  const d = await loadCompiler();
  mountFixture(d, readFixture("basic"));
  const { artifact } = await compileVector(d);
  const svg = await renderSvg(artifact);
  const rs = parseRuns(svg);
  assert.equal(rs.length, svg.split("<foreignObject").length - 1);
  assert.equal(new Set(rs).size, rs.length);
});
