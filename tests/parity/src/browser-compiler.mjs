// node browser-compiler.mjs: compiles the body of a files-all answer, from stdin, with the compiler the web app
// uses, and prints its errors as a JSON list. The files go in as the app's worker puts them.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const load = (path) => import(pathToFileURL(join(root, path)).href);
const typst = "apps/web/node_modules/@myriaddreamin/typst.ts/dist/esm";
const compiler = "wasm/dist/typst-ts-web-compiler/pkg";
const { createTypstCompiler } = await load(`${typst}/index.mjs`);
const { loadFonts, withAccessModel } = await load(`${typst}/options.init.mjs`);
const { MemoryAccessModel } = await load(`${typst}/fs/memory.mjs`);

const fontDir = join(root, "apps/web/src/assets/typst-fonts");
const fonts = readdirSync(fontDir).filter((f) => /\.[ot]tf$/.test(f));
const c = createTypstCompiler();
await c.init({
  getWrapper: () => load(`${compiler}/wasm-pack-shim.mjs`),
  getModule: () => readFileSync(join(root, compiler, "typst_ts_web_compiler_bg.wasm")),
  beforeBuild: [
    loadFonts(fonts.map((f) => new Uint8Array(readFileSync(join(fontDir, f)))), { assets: false }),
    withAccessModel(new MemoryAccessModel()),
  ],
});
for (const { path, content, binary } of JSON.parse(readFileSync(0, "utf8")).files) {
  if (binary) c.mapShadow(`/${path}`, new Uint8Array(Buffer.from(content, "base64")));
  else c.addSource(`/${path}`, content);
}
const { result, diagnostics } = await c.compile({ mainFilePath: "/main.typ", root: "/", diagnostics: "unix" });
console.log(JSON.stringify(result ? [] : (diagnostics ?? ["no result"])));
