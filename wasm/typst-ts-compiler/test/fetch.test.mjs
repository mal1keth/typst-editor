// fetch.sh / pack.sh tests. Offline (file:// URLs), temp dirs only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMP = path.resolve(HERE, "..");
const ROOT = path.resolve(COMP, "../..");
const PACK = path.join(COMP, "pack.sh");
const FETCH = path.join(COMP, "fetch.sh");

let tmp;
let pin; // { tag, asset, url, sha256 }
let assetPath;

const parse = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
const run = (script, env) =>
  spawnSync("bash", [script], { env: { ...process.env, GITHUB_STEP_SUMMARY: "", ...env }, encoding: "utf8" });
const writePin = (name, p) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, ["tag", "asset", "url", "sha256"].map((k) => `${k}=${p[k]}`).join("\n") + "\n");
  return f;
};

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fetch-test-"));
  const pkg = path.resolve(ROOT, process.env.JUMP_COMPILER_PKG ?? "wasm/dist/typst-ts-web-compiler");
  if (!fs.existsSync(path.join(pkg, "BUILD_INFO.json"))) assert.fail("build the compiler first");
  const r = run(PACK, { TYPST_COMPILER_OUT_DIR: pkg, TYPST_COMPILER_PACK_DIR: path.join(tmp, "release") });
  assert.equal(r.status, 0, r.stderr);
  pin = parse(r.stdout);
  assetPath = path.join(tmp, "release", pin.asset);
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const fetchEnv = (file, out, extra = {}) => ({
  TYPST_COMPILER_RELEASE_FILE: file,
  TYPST_COMPILER_OUT_DIR: path.join(tmp, out),
  TYPST_COMPILER_URL: `file://${assetPath}`,
  ...extra,
});

test("fetch.sh installs a verified release", () => {
  const r = run(FETCH, fetchEnv(writePin("pin-ok", pin), "out"));
  assert.equal(r.status, 0, r.stderr);
  const out = path.join(tmp, "out");
  assert.ok(fs.existsSync(path.join(out, "package.json")));
  assert.ok(fs.existsSync(path.join(out, "BUILD_INFO.json")));
  assert.equal(fs.readdirSync(path.join(out, "pkg")).length, 6);
  const fetched = JSON.parse(fs.readFileSync(path.join(out, "FETCHED.json"), "utf8"));
  assert.deepEqual(fetched, { tag: pin.tag, sha256: pin.sha256 });
  assert.match(r.stdout, /^fetched: .*out \(typst-ts-compiler-[0-9a-f]{12}\)$/m);
});

test("fetch.sh rejects a sha256 mismatch and leaves the output alone", () => {
  const bad = pin.sha256.slice(0, -1) + (pin.sha256.endsWith("0") ? "1" : "0");
  const r = run(FETCH, fetchEnv(writePin("pin-bad", { ...pin, sha256: bad }), "out2"));
  assert.equal(r.status, 1, r.stderr);
  assert.ok(!fs.existsSync(path.join(tmp, "out2")));
});

test("fetch.sh exits 2 when nothing is pinned", () => {
  const r = run(FETCH, fetchEnv(writePin("pin-empty", { ...pin, sha256: "" }), "out3"));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no published release pinned/);
  assert.ok(!fs.existsSync(path.join(tmp, "out3")));
});

test("fetch.sh exits 2 when the pin is for other build inputs", () => {
  const r = run(FETCH, fetchEnv(writePin("pin-old", { ...pin, tag: "typst-ts-compiler-000000000000" }), "out4"));
  assert.equal(r.status, 2, r.stderr);
  assert.ok(!fs.existsSync(path.join(tmp, "out4")));
});

test("pack.sh tarball has a single typst-ts-web-compiler/ top directory", () => {
  const r = spawnSync("tar", ["-tzf", assetPath], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const names = r.stdout.split("\n").filter(Boolean);
  assert.ok(names.length > 0);
  for (const n of names) assert.ok(n === "typst-ts-web-compiler/" || n.startsWith("typst-ts-web-compiler/"), n);
  const sidecar = fs.readFileSync(`${assetPath}.sha256`, "utf8");
  assert.equal(sidecar, `${pin.sha256}  ${pin.asset}\n`);
});

test("fetch.sh rejects an archive whose upstreamCommit is wrong", () => {
  const pkg = path.resolve(ROOT, process.env.JUMP_COMPILER_PKG ?? "wasm/dist/typst-ts-web-compiler");
  const bad = path.join(tmp, "bad", "typst-ts-web-compiler");
  fs.mkdirSync(path.dirname(bad), { recursive: true });
  fs.cpSync(pkg, bad, { recursive: true });
  const infoPath = path.join(bad, "BUILD_INFO.json");
  const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
  info.upstreamCommit = "0".repeat(40);
  fs.writeFileSync(infoPath, JSON.stringify(info));
  const p = run(PACK, { TYPST_COMPILER_OUT_DIR: bad, TYPST_COMPILER_PACK_DIR: path.join(tmp, "badrel") });
  assert.equal(p.status, 0, p.stderr);
  const badPin = parse(p.stdout);
  const r = run(FETCH, {
    ...fetchEnv(writePin("pin-badcommit", badPin), "out5"),
    TYPST_COMPILER_URL: `file://${path.join(tmp, "badrel", badPin.asset)}`,
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /upstream/);
  assert.ok(!fs.existsSync(path.join(tmp, "out5")));
});

test("fetch.sh replaces a previous build output", () => {
  const out = path.join(tmp, "out6");
  fs.mkdirSync(path.join(out, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(out, "BUILD_INFO.json"), "{}");
  fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "@typst-editor/typst-ts-web-compiler" }));
  fs.writeFileSync(path.join(out, "old.txt"), "old");
  const r = run(FETCH, fetchEnv(writePin("pin-ok", pin), "out6"));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(out, "old.txt")));
  assert.ok(fs.existsSync(path.join(out, "FETCHED.json")));
});

test("fetch.sh refuses a non-empty directory that is not a build output", () => {
  const out = path.join(tmp, "out7");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, "keep.txt"), "keep");
  const r = run(FETCH, fetchEnv(writePin("pin-ok", pin), "out7"));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /refusing to replace/);
  assert.equal(fs.readFileSync(path.join(out, "keep.txt"), "utf8"), "keep");
});

test("fetch.sh leaves a foreign directory at the lock path untouched and exits 1", () => {
  const out = path.join(tmp, "out8");
  const lock = `${out}.lock`;
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "precious.txt"), "keep");
  const r = run(FETCH, fetchEnv(writePin("pin-ok", pin), "out8"));
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(lock), r.stderr);
  assert.equal(fs.readFileSync(path.join(lock, "precious.txt"), "utf8"), "keep");
  assert.ok(!fs.existsSync(out));
});

test("fetch.sh takes over a marked lock of a dead pid and removes its own lock", () => {
  const out = path.join(tmp, "out9");
  const lock = `${out}.lock`;
  const dead = spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner"), "typst-compiler\n");
  fs.writeFileSync(path.join(lock, "pid"), dead + "\n");
  const r = run(FETCH, fetchEnv(writePin("pin-ok", pin), "out9"));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(out, "FETCHED.json")));
  assert.ok(!fs.existsSync(lock));
});
