import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../../..");
export const TYPST_TS = path.join(REPO_ROOT, "apps/web/node_modules/@myriaddreamin/typst.ts/dist/esm");
const TEST_DIR = path.resolve(HERE, "..");

const tsImport = (file) => import(pathToFileURL(path.join(TYPST_TS, file)).href);

export async function loadCompiler() {
  const pkg = path.resolve(REPO_ROOT, process.env.JUMP_COMPILER_PKG || "wasm/dist/typst-ts-web-compiler");
  if (!existsSync(pkg)) {
    throw new Error(`compiler package not found at ${pkg}: run wasm/typst-ts-compiler/build.sh`);
  }
  const { createTypstCompiler } = await tsImport("index.mjs");
  const { loadFonts, withAccessModel } = await tsImport("options.init.mjs");
  const { MemoryAccessModel } = await tsImport("fs/memory.mjs");
  const fontDir = path.join(REPO_ROOT, "apps/web/public/fonts/typst");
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
  return driver;
}

let rendererPromise;
export function loadRenderer() {
  rendererPromise ??= (async () => {
    const { createTypstRenderer } = await tsImport("index.mjs");
    const r = createTypstRenderer();
    await r.init({
      getModule: () =>
        readFileSync(
          path.join(REPO_ROOT, "apps/web/node_modules/@myriaddreamin/typst-ts-renderer/pkg/typst_ts_renderer_bg.wasm"),
        ),
    });
    return r;
  })();
  return rendererPromise;
}

export function readFixture(name) {
  const base = path.join(TEST_DIR, "fixtures", name);
  const files = new Map();
  const walk = (dir, prefix) => {
    for (const e of readdirSync(dir).sort()) {
      const full = path.join(dir, e);
      if (statSync(full).isDirectory()) walk(full, prefix + e + "/");
      else files.set(prefix + e, readFileSync(full, "utf8"));
    }
  };
  walk(base, "");
  return files;
}

export function mountFixture(driver, files) {
  for (const [p, content] of files) driver.addSource("/" + p, content);
}

export async function compileVector(driver, mainPath = "/main.typ") {
  const out = await driver.compile({ mainFilePath: mainPath, root: "/", format: 0, diagnostics: "full" });
  return { artifact: out.result ?? null, diagnostics: out.diagnostics };
}

export async function renderSvg(artifact) {
  const r = await loadRenderer();
  return r.renderSvg({ format: "vector", artifactContent: artifact });
}

export function raw(driver) {
  if (!driver.compiler) throw new Error("driver.compiler (raw wasm TypstCompiler) is absent");
  return driver.compiler;
}
