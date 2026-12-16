import test from "node:test";
import assert from "node:assert/strict";
import { isProseLine, planDriftOps } from "../lib/drift.mjs";

const KINDS = [
  "type-start", "burst-mid", "type-end", "para-mid", "backspace-start",
  "delete-line-mid", "burst-start", "undo", "type-end2", "two-places",
];

test("planDriftOps shape and kinds", () => {
  const ops = planDriftOps(50, 123);
  assert.equal(ops.length, 50);
  ops.forEach((o, i) => {
    assert.equal(o.k, i);
    assert.equal(o.kind, KINDS[i % 10]);
    assert.ok(o.frac >= 0 && o.frac < 1);
  });
});

test("planDriftOps is deterministic per seed", () => {
  assert.deepEqual(planDriftOps(50, 123), planDriftOps(50, 123));
  const a = planDriftOps(50, 123).map((o) => o.frac);
  const b = planDriftOps(50, 124).map((o) => o.frac);
  assert.notDeepEqual(a, b);
});

test("isProseLine", () => {
  assert.equal(isProseLine("Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do."), true);
  assert.equal(isProseLine("= Heading text that is long enough to pass the length rule."), false);
  assert.equal(isProseLine('#include "chapters/ch-001.typ" plus more text to reach forty chars'), false);
  assert.equal(isProseLine("A short sentence here."), false);
  assert.equal(isProseLine("Math $x^2$ inside a line that is otherwise long enough to pass."), false);
  assert.equal(isProseLine("A line that is long enough to pass but ends with a paren (like this)"), false);
});
