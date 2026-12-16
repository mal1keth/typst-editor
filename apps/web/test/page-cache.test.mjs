import test from "node:test";
import assert from "node:assert/strict";
import { shouldAttach, scaleFor, cacheByteCap, pickEvictions, staleToClear, runEviction } from "../src/lib/page-cache.ts";

const MIB = 1024 * 1024;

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
test("scaleFor: attach after a width change uses the new scale", () => {
  assert.equal(scaleFor(500, 1000), 0.5);
  assert.equal(scaleFor(800, 1000), 0.8);
});
test("cacheByteCap selection", () => {
  assert.equal(cacheByteCap({ coarsePointer: false, viewportWidth: 1440 }), 64 * MIB);
  assert.equal(cacheByteCap({ coarsePointer: true, viewportWidth: 1440 }), 32 * MIB);
  assert.equal(cacheByteCap({ coarsePointer: false, viewportWidth: 767 }), 32 * MIB);
  assert.equal(cacheByteCap({ coarsePointer: false, viewportWidth: 768 }), 64 * MIB);
  assert.equal(cacheByteCap({ coarsePointer: false, viewportWidth: 1440, deviceMemory: 4 }), 32 * MIB);
  assert.equal(cacheByteCap({ coarsePointer: false, viewportWidth: 1440, deviceMemory: 8 }), 64 * MIB);
});
test("pickEvictions: LRU order, wanted exempt", () => {
  const e = [
    { index: 0, bytes: 10, lastSeen: 5 },
    { index: 1, bytes: 10, lastSeen: 1 },
    { index: 2, bytes: 10, lastSeen: 3 },
    { index: 3, bytes: 10, lastSeen: 0 },
  ];
  assert.deepEqual(pickEvictions(e, new Set(), { maxPages: 2, maxBytes: 1000 }), [3, 1]);
  assert.deepEqual(pickEvictions(e, new Set([3]), { maxPages: 2, maxBytes: 1000 }), [1, 2]);
  assert.deepEqual(pickEvictions(e, new Set(), { maxPages: 10, maxBytes: 25 }), [3, 1]);
  assert.deepEqual(pickEvictions(e, new Set([0, 1, 2, 3]), { maxPages: 1, maxBytes: 1 }), []);
  assert.deepEqual(pickEvictions(e, new Set(), { maxPages: 10, maxBytes: 1000 }), []);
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
test("runEviction: a stale pass does not evict a page in the latest wanted set", () => {
  const entries = [
    { index: 1, bytes: 10, lastSeen: 1 },
    { index: 2, bytes: 10, lastSeen: 2 },
    { index: 3, bytes: 10, lastSeen: 3 },
    { index: 8, bytes: 10, lastSeen: 9 }, // just scrolled back to
  ];
  const released = [];
  runEviction({
    entries,
    latestWanted: { current: new Set([8, 9, 10]) },
    caps: { maxPages: 24, maxBytes: 25 },
    release: (i) => released.push(i),
  });
  assert.ok(!released.includes(8), `evicted ${released}`);
  assert.deepEqual(released, [1, 2]);
});
