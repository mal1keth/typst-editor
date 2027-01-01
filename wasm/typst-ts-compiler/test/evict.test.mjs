import { before, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadCompiler, loadRenderer, raw, REPO_ROOT } from "./lib/load.mjs";

let driver, memory, server;
before(async () => {
  driver = await loadCompiler();
  server = raw(driver).create_incr_server();
  const pkg = path.resolve(REPO_ROOT, process.env.JUMP_COMPILER_PKG || "wasm/dist/typst-ts-web-compiler");
  // Started already, the module only gives back its exports.
  ({ memory } = await (await import(pathToFileURL(path.join(pkg, "pkg/wasm-pack-shim.mjs")).href)).default());
});

/** What the incremental server gives for a text: the whole document at first, then what is new. */
function compile(text, srv = server) {
  driver.addSource("/main.typ", `#set text(font: "Noto Sans")\n${text}`);
  const world = raw(driver).snapshot("/", "/main.typ");
  try {
    const { result, diagnostics } = world.incr_compile(srv, 3);
    assert.ok(result, JSON.stringify(diagnostics));
    return result;
  } finally {
    world.free(); // else the old document waits for JavaScript's garbage collector
  }
}

/** The MB more after thirty compiles, each with another letter typed at the start. */
let typed = "";
function growth(body, afterEach = () => {}) {
  const start = memory.buffer.byteLength;
  for (let i = 0; i < 30; i++) {
    compile(`${(typed += "a")}\n\n${body}`);
    afterEach(i);
  }
  return (memory.buffer.byteLength - start) / 2 ** 20;
}

const LOREM = "#lorem(200)\n\n".repeat(150);
const LITERAL = Array.from({ length: 300 }, (_, i) => `== Part ${i}\n${"the quick brown fox jumps over a lazy dog ".repeat(17)}${i}\n`).join("\n");

test("evict keeps the memory level while a text changes", () => {
  const evict = () => raw(driver).evict(2);
  growth(LOREM, evict); // up to its level
  const level = growth(LOREM, evict);
  const without = growth(LOREM);
  console.log(`MB more after 30 compiles: ${level} with evict, ${without} without`);
  assert.ok(level < 8 && without > 30);
});

test("evict_sources drops the earlier texts of a long file", () => {
  const evict = () => raw(driver).evict(2);
  const both = (i) => (evict(), i % 10 === 9 && raw(driver).evict_sources());
  growth(LITERAL, evict); // fills what the test before left free
  const without = growth(LITERAL, evict) + growth(LITERAL, evict);
  for (let i = 0; i < 4; i++) growth(LITERAL, both); // more than what the first call frees
  const level = growth(LITERAL, both) + growth(LITERAL, both);
  console.log(`MB more after 60 compiles: ${level} with evict_sources, ${without} without`);
  assert.ok(level < 8 && without > 20);
});

test("after both, what is still held works, and so do the next compile, what is new in it and clicks", async () => {
  const srv = raw(driver).create_incr_server();
  const first = compile(`Before\n\n${LITERAL}`, srv);
  /** From the page to the text, and from there back to the page. */
  const clicks = () => {
    const to = raw(driver).jump_from_click(0, 100, 100);
    assert.equal(to.path, "main.typ");
    const back = raw(driver).jump_from_cursor(to.path, to.offset);
    assert.ok(back.length > 0);
    return { to, back };
  };
  const before = clicks();
  const held = raw(driver).snapshot("/", "/main.typ");
  const pages = held.page_count();
  driver.addSource("/b.typ", "Not read before the texts are gone");
  driver.addSource("/other.typ", '#include "b.typ"');
  const unused = raw(driver).snapshot("/", "/other.typ");
  raw(driver).evict(0);
  raw(driver).evict_sources();
  assert.deepEqual(clicks(), before);
  assert.ok(pages > 10);
  for (const [world, count] of [[held, pages], [unused, 1]]) {
    assert.equal(world.page_count(), count);
    assert.match(Buffer.from(world.get_pdf(new Uint32Array(), undefined, true).result).toString("latin1"), /^%PDF/);
    world.free();
  }
  const delta = compile(`After\n\n${LITERAL}`, srv);
  assert.equal(clicks().to.offset, before.to.offset - 1); // "After" is one letter shorter
  const whole = compile(`After\n\n${LITERAL}`, raw(driver).create_incr_server());
  const draw = async (...parts) =>
    (await loadRenderer()).runWithSession(async (session) => {
      parts.forEach((data, i) => session.manipulateData({ action: i ? "merge" : "reset", data }));
      // Without the letters' shapes: a session keeps those that are no longer used.
      return (await session.renderSvg({})).replace(/<(defs|style)[^]*?<\/\1>/g, "");
    });
  const drawn = await draw(first, delta);
  assert.ok(drawn.length > 1e5);
  assert.ok(drawn !== (await draw(first)) && drawn === (await draw(whole)));
});
