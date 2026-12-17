import { before, test } from "node:test";
import assert from "node:assert/strict";
import {
  loadCompiler, readFixture, mountFixture, compileVector, renderSvg, raw,
} from "./lib/load.mjs";
import { parseRuns, glyphPoint, findWord, apply } from "./lib/svg-runs.mjs";

const files = readFixture("hover");
let driver, c, runs;

before(async () => {
  driver = await loadCompiler();
  c = raw(driver);
  mountFixture(driver, files);
  const { artifact } = await compileVector(driver);
  assert.ok(artifact, "compile failed");
  runs = parseRuns(await renderSvg(artifact));
});

const runAabb = (run) => {
  const b = run.box;
  const pts = [
    apply(run.toPage, b.x0, b.yTop),
    apply(run.toPage, b.x1, b.yTop),
    apply(run.toPage, b.x0, b.yBottom),
    apply(run.toPage, b.x1, b.yBottom),
  ];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
};
const pointIn = (word, glyph, frac = 0.5) => {
  const { run, charIndex } = findWord(runs, word);
  return { run, p: glyphPoint(run, charIndex + glyph, frac) };
};
const contains = (b, p) =>
  p.x >= b.x - 1e-6 && p.x <= b.x + b.w + 1e-6 && p.y >= b.y - 1e-6 && p.y <= b.y + b.h + 1e-6;
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const at = (p) => c.text_at(p.page, p.x, p.y);

test("1. text_at is exported", () => {
  assert.equal(typeof c.text_at, "function");
});

test("2. bravo glyph 1: box matches the run", () => {
  const { run, p } = pointIn("bravo", 1);
  const box = at(p);
  assert.ok(box, "no box");
  assert.ok(contains(box, p));
  const a = runAabb(run);
  assert.ok(near(box.x, a.x0, 0.05), `x ${box.x} vs ${a.x0}`);
  assert.ok(near(box.x + box.w, a.x1, 0.05), `x1 ${box.x + box.w} vs ${a.x1}`);
  const b = run.baseline.y;
  assert.ok(box.y <= b - 0.9 * 11, `top ${box.y} baseline ${b}`);
  assert.ok(box.y + box.h >= b + 0.2 * 11, `bottom ${box.y + box.h} baseline ${b}`);
  assert.ok(box.h <= 1.6 * 11, `h ${box.h}`);
});

test("3. same run gives the same box", () => {
  const a = findWord(runs, "Alpha");
  const b = findWord(runs, "bravo");
  const d = findWord(runs, "charlie");
  assert.equal(a.run, b.run);
  assert.equal(d.run, b.run);
  const boxA = at(glyphPoint(a.run, a.charIndex + 0, 0.5));
  const boxD = at(glyphPoint(d.run, d.charIndex + 2, 0.5));
  assert.ok(boxA && boxD, "missing box");
  assert.deepEqual(boxA, boxD);
});

test("4. Big (20pt) has a taller, different box", () => {
  const { p } = pointIn("Big", 1);
  const box = at(p);
  assert.ok(box, "no box");
  assert.ok(contains(box, p));
  assert.ok(box.h >= 0.9 * 20 && box.h <= 1.6 * 20, `h ${box.h}`);
  const other = at(pointIn("bravo", 1).p);
  assert.ok(other, "no bravo box");
  assert.notDeepEqual(box, other);
});

test("5. rotated text: box is the page AABB", () => {
  const { run, p } = pointIn("Rotated", 2);
  const box = at(p);
  assert.ok(box, "no box");
  assert.ok(contains(box, p));
  const a = runAabb(run);
  // For this +90deg rotation the text-up axis is +x: the oracle's x1 edge is the ascender side and
  // its x0 edge is the baseline side, which omits the descender. Compare y0, y1, x1 only.
  assert.ok(a.x0 - box.x >= 0.2 * 11 && a.x0 - box.x <= 0.5 * 11, `descender extent ${a.x0 - box.x}`);
  assert.ok(near(box.x + box.w, a.x1, 0.1), `x1 ${box.x + box.w} vs ${a.x1}`);
  assert.ok(near(box.y, a.y0, 0.1), `y0 ${box.y} vs ${a.y0}`);
  assert.ok(near(box.y + box.h, a.y1, 0.1), `y1 ${box.y + box.h} vs ${a.y1}`);
  assert.ok(box.h > box.w, `h ${box.h} w ${box.w}`);
});

test("6. scaled text: width follows the scale", () => {
  const { run, p } = pointIn("Scaled", 1);
  const box = at(p);
  assert.ok(box, "no box");
  assert.ok(contains(box, p));
  const a = runAabb(run);
  assert.ok(near(box.w, a.x1 - a.x0, 0.1), `w ${box.w} vs ${a.x1 - a.x0}`);
});

test("7. clipped text: hit inside the clip only", () => {
  const { run } = pointIn("Clipped", 0);
  const a = runAabb(run);
  const y = (a.y0 + a.y1) / 2;
  const X = a.x0;
  assert.ok(c.text_at(run.page, X + 5, y), "no box inside the clip");
  assert.equal(c.text_at(run.page, X + 60, y), undefined);
});

test("8. nested group text is hit", () => {
  const { run, p } = pointIn("kilo", 1);
  const box = at(p);
  assert.ok(box, "no box");
  assert.ok(contains(box, p));
  const a = runAabb(run);
  assert.ok(near(box.x, a.x0, 0.05), `x0 ${box.x} vs ${a.x0}`);
  assert.ok(near(box.x + box.w, a.x1, 0.05), `x1 ${box.x + box.w} vs ${a.x1}`);
});

test("9. margin is empty", () => {
  assert.equal(c.text_at?.(0, 5, 5), undefined);
});

test("10. invalid arguments give undefined", () => {
  assert.equal(c.text_at?.(-1, 50, 50), undefined);
  assert.equal(c.text_at?.(1.5, 50, 50), undefined);
  assert.equal(c.text_at?.(NaN, 50, 50), undefined);
  assert.equal(c.text_at?.(99, 50, 50), undefined);
  assert.equal(c.text_at?.(0, NaN, 50), undefined);
});

test("11. clear_jump disables, recompile restores", async () => {
  const { p } = pointIn("bravo", 1);
  assert.ok(at(p), "no box before clear");
  c.clear_jump();
  assert.equal(at(p), undefined);
  const r = await compileVector(driver);
  assert.ok(r.artifact, "recompile failed");
  assert.ok(at(p), "no box after recompile");
});
