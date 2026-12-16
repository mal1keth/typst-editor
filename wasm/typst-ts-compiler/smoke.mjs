// Smoke test for the patched compiler: node wasm/typst-ts-compiler/smoke.mjs
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TS = path.join(ROOT, "apps/web/node_modules/@myriaddreamin/typst.ts/dist/esm");
const pkg = path.resolve(ROOT, process.env.JUMP_COMPILER_PKG || "wasm/dist/typst-ts-web-compiler");
const imp = (f) => import(pathToFileURL(path.join(TS, f)).href);

const { createTypstCompiler } = await imp("index.mjs");
const { loadFonts, withAccessModel } = await imp("options.init.mjs");
const { MemoryAccessModel } = await imp("fs/memory.mjs");
const fontDir = path.join(ROOT, "apps/web/public/fonts/typst");
const fonts = readdirSync(fontDir)
  .filter((f) => /^NotoSans-.*\.ttf$/.test(f))
  .sort()
  .map((f) => new Uint8Array(readFileSync(path.join(fontDir, f))));
const driver = createTypstCompiler();
await driver.init({
  getWrapper: () => import(pathToFileURL(path.join(pkg, "pkg/wasm-pack-shim.mjs")).href),
  getModule: () => readFileSync(path.join(pkg, "pkg/typst_ts_web_compiler_bg.wasm")),
  beforeBuild: [loadFonts(fonts, { assets: false }), withAccessModel(new MemoryAccessModel())],
});

const src = '#set page(width: 200pt, height: 100pt, margin: 10pt)\n#set text(font: "Noto Sans", size: 20pt)\nHello world\n';
driver.addSource("/main.typ", src);
await driver.compile({ mainFilePath: "/main.typ", root: "/", format: 0, diagnostics: "full" });
const c = driver.compiler;

function check(name, ok, got) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` got ${JSON.stringify(got)}`}`);
  if (!ok) process.exit(1);
}

const a = c.jump_from_click(0, 15, 20);
check(
  "click on text -> main.typ line 2",
  !!a && a.kind === "file" && a.path === "main.typ" && a.line === 2 && a.package === null && a.column >= 0 && a.column <= 2,
  a,
);
const b1 = c.jump_from_click(0, 195, 95);
check("click on empty area -> undefined", b1 === undefined, b1);
const b2 = c.jump_from_click(7, 15, 25);
check("click on missing page -> undefined", b2 === undefined, b2);
const off = src.indexOf("world");
const d = c.jump_from_cursor("main.typ", off);
check(
  "cursor in 'world' -> position",
  Array.isArray(d) && d.length > 0 && d[0].page === 0 && Number.isFinite(d[0].x) && Number.isFinite(d[0].y),
  d,
);
const e = c.jump_from_cursor("missing.typ", 0);
check("cursor in missing file -> []", Array.isArray(e) && e.length === 0, e);
console.log("SMOKE OK");
