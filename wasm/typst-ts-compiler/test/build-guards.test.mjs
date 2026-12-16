import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const compilerDir = path.resolve(here, "..");
const pathsSh = path.join(compilerDir, "lib", "paths.sh");
const buildSh = path.join(compilerDir, "build.sh");

const temps = [];
function mktemp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guards-")));
  temps.push(d);
  return d;
}
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

// Runs `source paths.sh; <script>` with literal arguments passed as $1, $2.
function sh(script, args = [], { cwd, home } = {}) {
  const env = { ...process.env };
  if (home !== undefined) env.HOME = home;
  return spawnSync("bash", ["-c", `source "${pathsSh}"; ${script}`, "bash", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
}

test("abs_path normalises", () => {
  const tmp = mktemp();
  const cases = [
    [["/a/b/"], "/a/b"],
    [["//a//b"], "/a/b"],
    [["/a/./b/../c"], "/a/c"],
    [["/"], "/"],
    [["x/y"], `${tmp}/x/y`],
  ];
  for (const [args, want] of cases) {
    const r = sh('abs_path "$1"', args, { cwd: tmp });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, want + "\n", `abs_path ${args}`);
  }
});

test("refuse_dangerous refuses /", () => {
  for (const arg of ["/", "//"]) {
    const r = sh('refuse_dangerous OUT_DIR "$(abs_path "$1")"', [arg]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing OUT_DIR=\//);
  }
});

test("refuse_dangerous refuses $HOME but not subdirs", () => {
  const home = mktemp();
  for (const arg of [home, home + "/"]) {
    const r = sh('refuse_dangerous OUT_DIR "$(abs_path "$1")"', [arg], { home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing OUT_DIR=/);
  }
  const ok = sh('refuse_dangerous OUT_DIR "$(abs_path "$1")"', [home + "/sub"], { home });
  assert.equal(ok.status, 0, ok.stderr);
});

test("build.sh refuses OUT_DIR=$HOME before doing anything", () => {
  const t = mktemp();
  const before = fs.readdirSync(t);
  const r = spawnSync("bash", [buildSh], {
    encoding: "utf8",
    timeout: 30000,
    env: {
      ...process.env,
      HOME: t,
      OUT_DIR: t,
      TYPST_TS_DIR: path.join(t, "checkout"),
      CARGO_TARGET_DIR: path.join(t, "target"),
    },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /refusing OUT_DIR=/);
  assert.deepEqual(fs.readdirSync(t), before);
});
