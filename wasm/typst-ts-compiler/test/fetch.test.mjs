// fetch.sh / pack.sh tests. Offline (file:// URLs), temp dirs only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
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
  spawnSync("bash", [script], { env: { ...process.env, ...env }, encoding: "utf8" });
const writePin = (name, p) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, ["tag", "asset", "url", "sha256"].map((k) => `${k}=${p[k]}`).join("\n") + "\n");
  return f;
};

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fetch-test-"));
  const pkg = path.resolve(ROOT, process.env.JUMP_COMPILER_PKG ?? "wasm/dist/typst-ts-web-compiler");
  if (!fs.existsSync(path.join(pkg, "BUILD_INFO.json"))) assert.fail("build the compiler first");
  const r = run(PACK, { OUT_DIR: pkg, PACK_DIR: path.join(tmp, "release") });
  assert.equal(r.status, 0, r.stderr);
  pin = parse(r.stdout);
  assetPath = path.join(tmp, "release", pin.asset);
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const fetchEnv = (file, out, extra = {}) => ({
  RELEASE_FILE: file,
  OUT_DIR: path.join(tmp, out),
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
  assert.match(r.stdout, /^fetched: .*out \(typst-ts-compiler-[0-9a-f]{12}\)$/m);
});

test("fetch.sh rejects a sha256 mismatch and leaves OUT_DIR alone", () => {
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

test("fetch.sh exits 2 when the pin is for another patch", () => {
  const r = run(FETCH, fetchEnv(writePin("pin-old", { ...pin, tag: "typst-ts-compiler-000000000000" }), "out4"));
  assert.equal(r.status, 2, r.stderr);
  assert.ok(!fs.existsSync(path.join(tmp, "out4")));
});

test("committed RELEASE pin matches the current jump.patch", () => {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(COMP, "jump.patch"))).digest("hex");
  const p12 = sha.slice(0, 12);
  const p = parse(fs.readFileSync(path.join(COMP, "RELEASE"), "utf8"));
  assert.equal(p.tag, `typst-ts-compiler-${p12}`);
  assert.equal(p.asset, `typst-ts-web-compiler-${p12}.tar.gz`);
  assert.equal(
    p.url,
    `https://github.com/mal1keth/typst-editor/releases/download/typst-ts-compiler-${p12}/typst-ts-web-compiler-${p12}.tar.gz`,
  );
  assert.match(p.sha256, /^([0-9a-f]{64})?$/);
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
