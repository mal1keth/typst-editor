import test from "node:test";
import assert from "node:assert/strict";
import { compareSummaries } from "../compare.mjs";

const mk = (ttfp, startMed, startP95, yjs, blank, never) => ({
  source: "x", startedAt: "2026-01-01T00:00:00Z", config: { git: { commit: "abcdef1234567" } },
  fixtures: {
    "prose-10": { pages: 10, load: { ttfpWarm: { median: ttfp } }, edit: { start: { median: startMed, p95: startP95 }, yjsSendBytes: yjs }, scroll: { blankFraction: blank, neverDrawn: never, pagesVisited: 50 } },
  },
});
const before = mk(700, 360, 380, 115000, 0.5, 3);
const after = mk(350, 120, 130, 900, 0.05, 0);

test("rows and markdown", () => {
  const { rows, markdown } = compareSummaries(before, after);
  const r = (m) => rows.find((x) => x.metric === m);
  assert.equal(r("first page warm p50").delta, -350);
  assert.equal(r("first page warm p50").pct, -50);
  assert.equal(r("edit start p95").before, 380);
  assert.equal(r("edit start p95").after, 130);
  assert.ok(r("scroll blank share"));
  assert.ok(markdown.includes("## prose-10"));
  assert.ok(markdown.includes("-350"));
});

test("fixture only in one summary is omitted", () => {
  const a = structuredClone(after);
  a.fixtures["math-5"] = { pages: 5, load: { ttfpWarm: { median: 1 } } };
  const { rows, markdown } = compareSummaries(before, a);
  assert.ok(!markdown.includes("math-5"));
  assert.ok(rows.every((x) => x.fixture === "prose-10"));
});

test("only filtering", () => {
  const b = structuredClone(before), a = structuredClone(after);
  b.fixtures["math-5"] = structuredClone(b.fixtures["prose-10"]);
  a.fixtures["math-5"] = structuredClone(a.fixtures["prose-10"]);
  const { rows } = compareSummaries(b, a, { only: ["math-5"] });
  assert.ok(rows.length > 0);
  assert.ok(rows.every((x) => x.fixture === "math-5"));
});
