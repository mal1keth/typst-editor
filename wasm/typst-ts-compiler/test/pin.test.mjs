// Pin test: RELEASE matches the build inputs. No build needed.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const compilerDir = path.resolve(here, "..");

const temps = [];
after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
});

const parse = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );

function inputsHash(dir) {
  const r = spawnSync("bash", ["-c", `source "${dir}/lib/inputs.sh"; inputs_sha256 "${dir}"`], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function copyDir() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pin-")));
  temps.push(t);
  const dst = path.join(t, "c");
  fs.mkdirSync(path.join(dst, "lib"), { recursive: true });
  for (const f of ["UPSTREAM", "TOOLCHAIN", "jump.patch", "build.sh", "lib/paths.sh", "lib/inputs.sh"]) {
    fs.copyFileSync(path.join(compilerDir, f), path.join(dst, f));
  }
  return dst;
}

test("RELEASE parses and matches the hash of the committed build inputs", () => {
  const id12 = inputsHash(compilerDir).slice(0, 12);
  const p = parse(fs.readFileSync(path.join(compilerDir, "RELEASE"), "utf8"));
  assert.equal(p.tag, `typst-ts-compiler-${id12}`);
  assert.equal(p.asset, `typst-ts-web-compiler-${id12}.tar.gz`);
  assert.equal(
    p.url,
    `https://github.com/mal1keth/typst-editor/releases/download/typst-ts-compiler-${id12}/typst-ts-web-compiler-${id12}.tar.gz`,
  );
  assert.match(p.sha256, /^([0-9a-f]{64})?$/);
});

test("changing any one build input changes the inputs hash", () => {
  const base = inputsHash(copyDir());
  assert.equal(base, inputsHash(compilerDir));
  const seen = new Set([base]);
  for (const f of ["UPSTREAM", "TOOLCHAIN", "jump.patch", "build.sh", "lib/paths.sh", "lib/inputs.sh"]) {
    const dir = copyDir();
    fs.appendFileSync(path.join(dir, f), "\n# changed\n");
    const h = inputsHash(dir);
    assert.notEqual(h, base, f);
    assert.ok(!seen.has(h), f);
    seen.add(h);
  }
});
