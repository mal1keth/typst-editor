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
const fetchSh = path.join(compilerDir, "fetch.sh");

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
  const env = { ...process.env, GITHUB_STEP_SUMMARY: "" };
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

test("refuse_protected refuses /, a protected path and each of its ancestors", () => {
  const chk = (p) => sh('refuse_protected OUT "$1" "${@:2}"', [p, "/a/b/c"]);
  for (const p of ["/", "/a", "/a/b", "/a/b/c"]) {
    const r = chk(p);
    assert.equal(r.status, 1, p);
    assert.match(r.stderr, /refusing OUT=/);
  }
  // "/" is refused even with nothing protected.
  assert.equal(sh('refuse_protected OUT / ').status, 1);
  for (const p of ["/a/b/c/d", "/a/bx", "/other"]) {
    const r = chk(p);
    assert.equal(r.status, 0, `${p}: ${r.stderr}`);
  }
});

test("replaceable_dir allows missing, empty and previous-output dirs, refuses others", () => {
  const t = mktemp();
  const rep = (p) => sh('replaceable_dir OUT "$1"', [p]);
  assert.equal(rep(path.join(t, "missing")).status, 0);
  const empty = path.join(t, "empty");
  fs.mkdirSync(empty);
  assert.equal(rep(empty).status, 0);
  const built = path.join(t, "built");
  fs.mkdirSync(path.join(built, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(built, "BUILD_INFO.json"), "{}");
  assert.equal(rep(built).status, 0);
  const junk = path.join(t, "junk");
  fs.mkdirSync(junk);
  fs.writeFileSync(path.join(junk, "keep.txt"), "x");
  const r = rep(junk);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to replace OUT=/);
  const half = path.join(t, "half");
  fs.mkdirSync(path.join(half, "pkg"), { recursive: true });
  assert.equal(rep(half).status, 1);
  const file = path.join(t, "file");
  fs.writeFileSync(file, "x");
  assert.equal(rep(file).status, 1);
});

// A fake repo: <tmp>/repo/wasm/typst-ts-compiler/ with scripts and lib only.
function fakeRepo() {
  const t = mktemp();
  const dst = path.join(t, "repo", "wasm", "typst-ts-compiler");
  fs.mkdirSync(path.join(dst, "lib"), { recursive: true });
  for (const f of ["build.sh", "fetch.sh", "pack.sh", "UPSTREAM", "TOOLCHAIN", "RELEASE", "jump.patch"]) {
    fs.copyFileSync(path.join(compilerDir, f), path.join(dst, f));
  }
  for (const f of fs.readdirSync(path.join(compilerDir, "lib"))) {
    fs.copyFileSync(path.join(compilerDir, "lib", f), path.join(dst, "lib", f));
  }
  fs.mkdirSync(path.join(t, "work"));
  fs.mkdirSync(path.join(t, "home"));
  return { t, dst };
}

function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(p);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

function runIn(script, { t, cwd, out }) {
  return spawnSync("bash", [script], {
    cwd,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      HOME: path.join(t, "home"),
      GITHUB_STEP_SUMMARY: "",
      TYPST_COMPILER_OUT_DIR: out,
      TYPST_TS_DIR: path.join(t, "checkout"),
      CARGO_TARGET_DIR: path.join(t, "target"),
    },
  });
}

for (const name of ["build.sh", "fetch.sh"]) {
  test(`${name} refuses the repo root, its parent and $PWD, leaving them unchanged`, () => {
    const { t, dst } = fakeRepo();
    const script = path.join(dst, name);
    for (const [out, cwd] of [
      [path.join(t, "repo"), t],
      [t, t],
      [path.join(t, "work"), path.join(t, "work")],
    ]) {
      const before = snapshot(t);
      const r = runIn(script, { t, cwd, out });
      assert.equal(r.status, 1, `${out}: ${r.stderr}`);
      assert.match(r.stderr, /refusing/);
      assert.deepEqual(snapshot(t), before, out);
    }
  });

  test(`${name} refuses to replace a non-empty non-build dir`, () => {
    const { t, dst } = fakeRepo();
    const junk = path.join(t, "junk");
    fs.mkdirSync(junk);
    fs.writeFileSync(path.join(junk, "keep.txt"), "keep");
    const before = snapshot(t);
    const r = runIn(path.join(dst, name), { t, cwd: t, out: junk });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /refusing to replace/);
    assert.equal(fs.readFileSync(path.join(junk, "keep.txt"), "utf8"), "keep");
    assert.deepEqual(snapshot(t), before);
  });

  test(`${name} ignores the old generic OUT_DIR variable`, () => {
    const { t, dst } = fakeRepo();
    const r = spawnSync("bash", [path.join(dst, name)], {
      cwd: t,
      encoding: "utf8",
      timeout: 60000,
      env: {
        ...process.env,
        HOME: path.join(t, "home"),
        GITHUB_STEP_SUMMARY: "",
        OUT_DIR: t,
        TYPST_COMPILER_OUT_DIR: path.join(t, "repo"),
        TYPST_TS_DIR: path.join(t, "checkout"),
        CARGO_TARGET_DIR: path.join(t, "target"),
      },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing TYPST_COMPILER_OUT_DIR=/);
  });
}

test("build.sh refuses TYPST_TS_DIR=$HOME before doing anything", () => {
  const { t, dst } = fakeRepo();
  const home = path.join(t, "home");
  const before = snapshot(t);
  const r = spawnSync("bash", [path.join(dst, "build.sh")], {
    cwd: t,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      HOME: home,
      GITHUB_STEP_SUMMARY: "",
      TYPST_COMPILER_OUT_DIR: path.join(t, "out"),
      TYPST_TS_DIR: home,
      CARGO_TARGET_DIR: path.join(t, "target"),
    },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /refusing TYPST_TS_DIR=/);
  assert.deepEqual(snapshot(t), before);
});
