import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// db/index.ts and lib/storage.ts read DATA_DIR at import time, so it must be
// set before they are loaded. Server modules are imported dynamically below
// (static imports would be hoisted above this assignment).
const dataDir = mkdtempSync(join(tmpdir(), "typst-editor-test-"));
process.env.DATA_DIR = dataDir;

const { initDb } = await import("../src/db/init.js");
initDb();

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
