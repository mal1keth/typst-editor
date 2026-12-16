import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "../lib/args.mjs";
import * as checks from "../lib/checks.mjs";

const FIXTURES = process.env.BENCH_FIXTURES_DIR || "/Users/z/prog/typst-editor/.claude/worktrees/gallant-wing-28e422/bench/.fixtures";

for (const name of ["prose-10", "include-10"]) {
  test(`cliPageCount matches the manifest of ${name}`, async () => {
    const dir = join(FIXTURES, name);
    const manifest = JSON.parse(readFileSync(join(dir, "bench-manifest.json"), "utf8"));
    const r = await checks.cliPageCount(dir, "main.typ");
    assert.equal(r.pages, manifest.actualPages);
  });
}

test("checkTemplateRoute is exported", () => {
  assert.equal(typeof checks.checkTemplateRoute, "function");
});

test("cliPageCount reports a compile error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "checks-test-"));
  try {
    writeFileSync(join(dir, "main.typ"), "#let x = (");
    const r = await checks.cliPageCount(dir, "main.typ");
    assert.equal(r.pages, null);
    assert.equal(typeof r.error, "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checks.mjs exports the five functions", () => {
  for (const n of ["settle", "showPage", "compareWithReference", "cliPageCount", "scenarioVerify"]) assert.equal(typeof checks[n], "function", n);
});

test("parseArgs accepts the check scenarios and drift flags", () => {
  const a = parseArgs(["--scenarios", "load,verify,drift", "--drift-edits", "12"]);
  assert.ok(a.scenarios.includes("verify") && a.scenarios.includes("drift"));
  assert.equal(a.driftEdits, 12);
  const d = parseArgs([]);
  assert.ok(!d.scenarios.includes("verify") && !d.scenarios.includes("drift"));
  assert.equal(d.driftEvery, 10);
});
