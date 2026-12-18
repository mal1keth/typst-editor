#!/usr/bin/env node
// Check templates with the browser's compiler, in Node.
//
//   node templates/check-web.mjs [slug ...]     (all templates when no slug)
//   TYPST_BIN=/path/to/typst node templates/check-web.mjs
//
// Compiles each template with the same typst.ts web compiler wasm and fonts as
// the editor's worker (apps/web/src/workers/typst-compiler.worker.ts), then
// compares the page count with the Typst CLI (`${TYPST_BIN:-typst}`, the app's
// fonts only, system fonts ignored). A template fails on a thrown error, no
// result, any diagnostic (error or warning), or a differing page count.
//
// Needs `pnpm install` (the compiler is loaded from apps/web/node_modules) and
// network access: the typst.ts default fonts are fetched from jsDelivr, as the
// worker does. Dependency-free (Node built-ins only). Exits 1 on any failure.
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, readdirSync, statSync, lstatSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const fontDir = path.join(repoRoot, "apps/web/public/fonts/typst");
const typstBin = process.env.TYPST_BIN || "typst";

const require = createRequire(path.join(repoRoot, "apps/web/package.json"));
// require.resolve gives the CJS entry; the ESM one (exports "import") is what the worker bundles.
let pkgDir = path.dirname(require.resolve("@myriaddreamin/typst.ts"));
while (!existsSync(path.join(pkgDir, "package.json"))) pkgDir = path.dirname(pkgDir);
const tsEntry = path.join(pkgDir, JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).exports["."].import.default);
const { createTypstCompiler, initOptions } = await import(pathToFileURL(tsEntry).href);
const wasmBytes = readFileSync(
  require.resolve("@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm"),
);

const bundled = ["Regular", "Bold", "Italic", "BoldItalic"].map(
  (s) => new Uint8Array(readFileSync(path.join(fontDir, `NotoSans-${s}.ttf`))),
);

/** Page count of a PDF: the /Count of the /Type /Pages object without /Parent (largest wins). */
function pageCount(pdf) {
  const text = Buffer.from(pdf).toString("latin1");
  let best = 0;
  for (const m of text.matchAll(/<<[^]*?>>/g)) {
    const d = m[0];
    if (!/\/Type\s*\/Pages\b/.test(d) || /\/Parent\b/.test(d)) continue;
    const c = /\/Count\s+(\d+)/.exec(d);
    if (c) best = Math.max(best, Number(c[1]));
  }
  if (best === 0) {
    // Fallback: any /Type /Pages object (nested dictionaries defeat the lazy match above).
    for (const m of text.matchAll(/\/Type\s*\/Pages\b[^]{0,400}?\/Count\s+(\d+)|\/Count\s+(\d+)[^]{0,400}?\/Type\s*\/Pages\b/g)) {
      best = Math.max(best, Number(m[1] || m[2]));
    }
  }
  return best;
}

// Mirrors the server's collectTemplateEntries: lstat, no symbolic links, no dotfiles.
function listFiles(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const p = path.join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listFiles(p, base));
    else if (st.isFile()) out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out;
}

const c = createTypstCompiler();
await c.init({
  getModule: () => wasmBytes,
  beforeBuild: [initOptions.loadFonts(bundled, { assets: ["text"] })],
});

const slugs = process.argv.slice(2);
if (slugs.length === 0) {
  for (const name of readdirSync(here).sort()) {
    if (name.startsWith("_")) continue;
    if (statSync(path.join(here, name)).isDirectory()) slugs.push(name);
  }
}

const tmp = mkdtempSync(path.join(tmpdir(), "check-web-"));
let failed = 0;

async function check(slug) {
  const dir = path.join(here, slug);
  if (!existsSync(dir)) throw new Error("no such template directory");
  let mainFile = "main.typ";
  const metaPath = path.join(dir, "template.json");
  if (existsSync(metaPath)) {
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    if (meta.mainFile) mainFile = meta.mainFile;
  }

  await c.reset();
  for (const rel of listFiles(dir)) {
    if (rel.endsWith(".typ")) c.addSource("/" + rel, readFileSync(path.join(dir, rel), "utf8"));
    else if (rel !== "template.json") c.mapShadow("/" + rel, new Uint8Array(readFileSync(path.join(dir, rel))));
  }

  const res = await c.compile({ mainFilePath: "/" + mainFile, format: 1, diagnostics: "full" });
  const diags = res?.diagnostics ?? [];
  if (diags.length > 0) {
    const lines = diags.map((d) => `    ${d.severity ?? ""} ${d.path ?? ""}: ${d.message ?? JSON.stringify(d)}`);
    throw new Error(`diagnostics:\n${lines.join("\n")}`);
  }
  if (!res?.result || res.result.length === 0) throw new Error("no compile result");
  const web = pageCount(res.result);
  if (web === 0) throw new Error("no page count found in web PDF");

  const out = path.join(tmp, `${slug}.pdf`);
  try {
    execFileSync(
      typstBin,
      ["compile", "--root", dir, "--font-path", fontDir, "--ignore-system-fonts", path.join(dir, mainFile), out],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (e) {
    throw new Error(`typst CLI failed: ${String(e.stderr || e.message).trim().split("\n").slice(0, 5).join(" | ")}`);
  }
  const cli = pageCount(readFileSync(out));
  rmSync(out, { force: true });
  if (web !== cli) throw new Error(`page count differs: web ${web}, cli ${cli}`);
  return { web, cli };
}

try {
  for (const slug of slugs) {
    try {
      const { web, cli } = await check(slug);
      console.log(`ok   ${slug}  web ${web}, cli ${cli} pages`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${slug}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} of ${slugs.length} template(s) failed` : `\nall ${slugs.length} template(s) ok`);
process.exit(failed ? 1 : 0);
