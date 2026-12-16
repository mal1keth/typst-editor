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
const inputsSh = path.join(compilerDir, "lib", "inputs.sh");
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
function sh(script, args = [], { cwd, home, extraEnv } = {}) {
  const env = { ...process.env, GITHUB_STEP_SUMMARY: "", ...extraEnv };
  if (home !== undefined) env.HOME = home;
  return spawnSync("bash", ["-c", `source "${pathsSh}"; source "${inputsSh}"; ${script}`, "bash", ...args], {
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

const PKG_NAME = "@typst-editor/typst-ts-web-compiler";
function makeBuilt(dir, name = PKG_NAME) {
  fs.mkdirSync(path.join(dir, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "BUILD_INFO.json"), "{}");
  if (name !== null) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name }));
}

test("replaceable_dir allows missing, empty and previous-output dirs, refuses others", () => {
  const t = mktemp();
  const rep = (p) => sh('replaceable_dir OUT "$1"', [p]);
  assert.equal(rep(path.join(t, "missing")).status, 0);
  const empty = path.join(t, "empty");
  fs.mkdirSync(empty);
  assert.equal(rep(empty).status, 0);
  const built = path.join(t, "built");
  makeBuilt(built);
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

test("replaceable_dir requires package.json named after the compiler package", () => {
  const t = mktemp();
  const rep = (p) => sh('replaceable_dir OUT "$1"', [p]);
  const noPkgJson = path.join(t, "no-package-json");
  makeBuilt(noPkgJson, null);
  assert.equal(rep(noPkgJson).status, 1);
  const wrongName = path.join(t, "wrong-name");
  makeBuilt(wrongName, "something-else");
  assert.equal(rep(wrongName).status, 1);
  const badJson = path.join(t, "bad-json");
  makeBuilt(badJson, null);
  fs.writeFileSync(path.join(badJson, "package.json"), "{not json");
  assert.equal(rep(badJson).status, 1);
  assert.ok(fs.existsSync(path.join(wrongName, "BUILD_INFO.json")));
});

test("kv_get returns the first key= line verbatim", () => {
  const t = mktemp();
  const f = path.join(t, "kv");
  fs.writeFileSync(f, ['# a=comment', 'a="x y" # c', "a=second", "b=", "c=p=q", " d=indented", "e=last"].join("\n"));
  const get = (k) => sh('kv_get "$1" "$2"', [f, k]);
  assert.equal(get("a").stdout, '"x y" # c\n');
  assert.equal(get("b").stdout, "\n");
  assert.equal(get("c").stdout, "p=q\n");
  assert.equal(get("d").stdout, "");
  assert.equal(get("e").stdout, "last\n");
  assert.equal(get("zz").stdout, "");
  assert.equal(get("zz").status, 0);
  assert.equal(sh('kv_get "$1" a', [path.join(t, "missing")]).stdout, "");
});

test("acquire_lock never touches a directory without the owner marker", () => {
  const t = mktemp();
  const lock = path.join(t, "x.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "precious.txt"), "keep");
  fs.writeFileSync(path.join(lock, "pid"), "999999");
  const r = sh('acquire_lock "$1"', [lock]);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes(lock), r.stderr);
  assert.equal(fs.readFileSync(path.join(lock, "precious.txt"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(lock, "pid"), "utf8"), "999999");
  assert.ok(!fs.existsSync(path.join(lock, "owner")));
});

test("acquire_lock takes over a marked lock whose pid is dead, and marks its own", () => {
  const t = mktemp();
  const dead = spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  const lock = path.join(t, "y.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), "typst-compiler\n");
  fs.writeFileSync(path.join(lock, "pid"), dead + "\n");
  const r = sh('acquire_lock "$1" && cat "$1/pid"', [lock]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /stale lock of dead pid/);
  assert.notEqual(r.stdout.trim(), dead);
  assert.equal(fs.readFileSync(path.join(lock, "owner"), "utf8").trim(), "typst-compiler");
});

test("acquire_lock takes over an old marked lock that has no pid", () => {
  const t = mktemp();
  const lock = path.join(t, "z.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), "typst-compiler\n");
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(lock, old, old);
  const r = sh('acquire_lock "$1"', [lock]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /older than 10 minutes/);
  assert.ok(fs.existsSync(path.join(lock, "pid")));
});

test("check_wasm_bindgen compares the Cargo.lock version and, when required, PATH", () => {
  const t = mktemp();
  const lock = path.join(t, "Cargo.lock");
  fs.writeFileSync(
    lock,
    'version = 3\n\n[[package]]\nname = "wasm-bindgen-macro"\nversion = "9.9.9"\n\n[[package]]\nname = "wasm-bindgen"\nversion = "0.2.106"\n',
  );
  const bin = path.join(t, "bin");
  fs.mkdirSync(bin);
  const fake = (v) => {
    fs.writeFileSync(path.join(bin, "wasm-bindgen"), `#!/bin/sh\necho "wasm-bindgen ${v}"\n`, { mode: 0o755 });
  };
  const chk = (want, env = {}) =>
    sh('check_wasm_bindgen "$1" "$2"', [want, lock], {
      extraEnv: { PATH: `${bin}:${process.env.PATH}`, TYPST_COMPILER_REQUIRE_WASM_BINDGEN: "", ...env },
    });
  fake("0.2.104");
  assert.equal(chk("0.2.106").status, 0);
  const wrong = chk("0.2.105");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Cargo\.lock pins wasm-bindgen '0\.2\.106'/);
  // Not required: the PATH binary is not consulted.
  assert.equal(chk("0.2.106", { TYPST_COMPILER_REQUIRE_WASM_BINDGEN: "0" }).status, 0);
  const req = chk("0.2.106", { TYPST_COMPILER_REQUIRE_WASM_BINDGEN: "1" });
  assert.equal(req.status, 1);
  assert.match(req.stderr, /on PATH is '0\.2\.104'/);
  fake("0.2.106");
  assert.equal(chk("0.2.106", { TYPST_COMPILER_REQUIRE_WASM_BINDGEN: "1" }).status, 0);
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
  const rel = path.join(dst, "RELEASE");
  fs.writeFileSync(rel, fs.readFileSync(rel, "utf8").replace(/^sha256=.*$/m, "sha256="));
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

  test(`${name} refuses TYPST_COMPILER_OUT_DIR=$HOME (and nothing else is involved)`, () => {
    const { t, dst } = fakeRepo();
    const home = path.join(t, "home");
    fs.writeFileSync(path.join(home, "mine.txt"), "mine");
    const before = snapshot(t);
    const r = runIn(path.join(dst, name), { t, cwd: path.join(t, "work"), out: home });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /refusing TYPST_COMPILER_OUT_DIR=/);
    assert.deepEqual(snapshot(t), before);
  });
}

test("fetch.sh ignores the old generic OUT_DIR variable", () => {
  const { t, dst } = fakeRepo();
  const before = snapshot(t);
  const env = { ...process.env, HOME: path.join(t, "home"), GITHUB_STEP_SUMMARY: "", OUT_DIR: path.join(t, "repo") };
  for (const k of ["TYPST_COMPILER_OUT_DIR", "TYPST_COMPILER_RELEASE_FILE", "TYPST_COMPILER_URL"]) delete env[k];
  // If OUT_DIR were honoured this would be refused (exit 1); ignored, the empty pin gives exit 2.
  const r = spawnSync("bash", [path.join(dst, "fetch.sh")], { cwd: path.join(t, "work"), encoding: "utf8", timeout: 60000, env });
  assert.equal(r.status, 2, r.stderr);
  assert.doesNotMatch(r.stderr, /refusing/);
  assert.match(r.stderr, /no published release pinned/);
  assert.deepEqual(snapshot(t), before);
});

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
