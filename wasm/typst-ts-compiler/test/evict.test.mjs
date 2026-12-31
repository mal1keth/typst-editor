import { before, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileVector, loadCompiler, raw, renderSvg, REPO_ROOT } from "./lib/load.mjs";

const MB = 2 ** 20;
let driver, memory;
before(async () => {
  driver = await loadCompiler();
  const pkg = path.resolve(REPO_ROOT, process.env.JUMP_COMPILER_PKG || "wasm/dist/typst-ts-web-compiler");
  // Started already, the module only gives back its exports.
  ({ memory } = await (await import(pathToFileURL(path.join(pkg, "pkg/wasm-pack-shim.mjs")).href)).default());
});

async function compile(first) {
  driver.addSource("/main.typ", `#set text(font: "Noto Sans")\n${first}\n${"#lorem(200)\n\n".repeat(150)}`);
  const { artifact, diagnostics } = await compileVector(driver);
  assert.ok(artifact, JSON.stringify(diagnostics));
  return artifact;
}

/** How far the memory grows over thirty compiles, each with another letter typed at the start. */
let typed = "";
async function growth(maxAge) {
  const start = memory.buffer.byteLength;
  for (let i = 0; i < 30; i++) {
    await compile((typed += "a"));
    if (maxAge !== undefined) raw(driver).evict(maxAge);
  }
  return (memory.buffer.byteLength - start) / MB;
}

test("evict keeps the memory level while a text changes; without it the memory grows", async () => {
  await growth(2); // up to its level
  const level = await growth(2);
  const without = await growth();
  console.log(`MB more after 30 compiles: ${level} with evict, ${without} without`);
  assert.ok(level <= 8, `${level} MB more`);
  assert.ok(without > 30, `only ${without} MB more`);
});

test("a compile after evict(0) gives the same document, and clicks work without it", async () => {
  const before = await renderSvg(await compile("Same"));
  assert.ok(before.length > 1e6);
  const click = raw(driver).jump_from_click(0, 100, 100);
  assert.equal(click.path, "main.typ");
  raw(driver).evict(0);
  assert.deepEqual(raw(driver).jump_from_click(0, 100, 100), click);
  assert.ok(before === (await renderSvg(await compile("Same"))));
});
