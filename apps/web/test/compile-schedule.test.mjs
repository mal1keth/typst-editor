import { test } from "node:test";
import assert from "node:assert/strict";
import { trapAction } from "../src/lib/compile-schedule.ts";

test("trapAction always resets the worker and auto-recompiles only for the first two traps", () => {
  assert.deepEqual(trapAction(0), { resetWorker: true, autoRecompile: true });
  assert.deepEqual(trapAction(1), { resetWorker: true, autoRecompile: true });
  assert.deepEqual(trapAction(2), { resetWorker: true, autoRecompile: false });
  assert.deepEqual(trapAction(5), { resetWorker: true, autoRecompile: false });
});
