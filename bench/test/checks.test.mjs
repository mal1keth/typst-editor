import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseArgs } from "../lib/args.mjs";
import * as checks from "../lib/checks.mjs";

const FIXTURES = process.env.BENCH_FIXTURES_DIR || fileURLToPath(new URL("../.fixtures", import.meta.url));
const TYPST = fileURLToPath(new URL("../.cache/typst-0.14.2/typst", import.meta.url));

for (const name of ["prose-10", "include-10"]) {
  test(`cliPageCount matches the manifest of ${name}`, async (t) => {
    const dir = join(FIXTURES, name);
    if (!existsSync(join(dir, "bench-manifest.json"))) return t.skip(`fixture ${name} missing in ${FIXTURES}`);
    if (!existsSync(TYPST)) return t.skip("Typst CLI not cached (bench/.cache/typst-0.14.2/typst)");
    const manifest = JSON.parse(readFileSync(join(dir, "bench-manifest.json"), "utf8"));
    const r = await checks.cliPageCount(dir, "main.typ");
    assert.equal(r.pages, manifest.actualPages);
  });
}

test("checkTemplateRoute is exported", () => {
  assert.equal(typeof checks.checkTemplateRoute, "function");
});

test("cliPageCount reports a compile error", async (t) => {
  if (!existsSync(TYPST)) return t.skip("Typst CLI not cached (bench/.cache/typst-0.14.2/typst)");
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

test("saveEntryMatches accepts http ok and yjs seq >= localSeq after the last key", () => {
  const m = checks.saveEntryMatches;
  assert.equal(m({ name: "tp:http-save", startTime: 10, detail: { ok: true } }, 5), "http");
  assert.equal(m({ name: "tp:http-save", startTime: 10, detail: { ok: false } }, 5), null);
  assert.equal(m({ name: "tp:yjs-saved", startTime: 10, detail: { seq: 3, localSeq: 3 } }, 5), "yjs");
  assert.equal(m({ name: "tp:yjs-saved", startTime: 10, detail: { seq: 4, localSeq: 3 } }, 5), "yjs");
  assert.equal(m({ name: "tp:yjs-saved", startTime: 10, detail: { seq: 2, localSeq: 3 } }, 5), null);
  assert.equal(m({ name: "tp:http-save", startTime: 4, detail: { ok: true } }, 5), null);
  assert.equal(m({ name: "tp:yjs-saved", startTime: 4, detail: { seq: 3, localSeq: 3 } }, 5), null);
});
