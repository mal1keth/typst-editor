import test from "node:test";
import assert from "node:assert/strict";
import { shouldAttach, staleToClear } from "../src/lib/page-cache.ts";

test("shouldAttach: same live div attaches", () => {
  const d = {};
  assert.equal(shouldAttach({ divAtStart: d, divNow: d, connected: true }), true);
});
test("shouldAttach: attach after unmount -> false", () => {
  const d = {};
  assert.equal(shouldAttach({ divAtStart: d, divNow: undefined, connected: false }), false);
  assert.equal(shouldAttach({ divAtStart: d, divNow: {}, connected: true }), false);
  assert.equal(shouldAttach({ divAtStart: d, divNow: d, connected: false }), false);
});
test("staleToClear: by artifact and by size", () => {
  const cur = { artifactId: 2, pages: [{ width: 10, height: 20 }, { width: 10, height: 20 }] };
  const entries = [
    { index: 0, artifactId: 1, width: 10, height: 20 },
    { index: 1, artifactId: 2, width: 10, height: 20 },
    { index: 2, artifactId: 2, width: 10, height: 20 },
  ];
  assert.deepEqual(staleToClear(entries, cur, new Set()), [0, 2]);
  assert.deepEqual(staleToClear(entries, cur, new Set([0])), [2]);
  const resized = [{ index: 1, artifactId: 2, width: 10, height: 30 }];
  // A wanted page whose size changed keeps its canvas until the new draw is ready.
  assert.deepEqual(staleToClear(resized, cur, new Set([1])), []);
});
test("staleToClear: a resized page outside wanted, or one that no longer exists, is cleared", () => {
  const cur = { artifactId: 2, pages: [{ width: 10, height: 20 }, { width: 10, height: 20 }] };
  const resized = [{ index: 1, artifactId: 2, width: 10, height: 30 }];
  assert.deepEqual(staleToClear(resized, cur, new Set()), [1]);
  const gone = [{ index: 5, artifactId: 2, width: 10, height: 20 }];
  assert.deepEqual(staleToClear(gone, cur, new Set([5])), [5]);
});
test("staleToClear: size change on a wanted page of the current artifact does not clear it", () => {
  const cur = { artifactId: 3, pages: [{ width: 10, height: 50 }] };
  const e = [{ index: 0, artifactId: 3, width: 10, height: 40 }];
  assert.deepEqual(staleToClear(e, cur, new Set([0])), []);
});
