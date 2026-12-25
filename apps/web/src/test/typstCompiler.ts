import { createTypstCompiler, initOptions } from "@myriaddreamin/typst.ts";
import { createRequire, readBytes } from "./node";

/** The typst.ts web compiler, as the editor's worker uses it, with the four bundled Noto Sans faces. */
export async function loadCompiler(): Promise<ReturnType<typeof createTypstCompiler>> {
  const wasm = createRequire(import.meta.url).resolve("@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm");
  const fonts = ["Regular", "Bold", "Italic", "BoldItalic"].map((s) =>
    readBytes(new URL(`../../public/fonts/typst/NotoSans-${s}.ttf`, import.meta.url)),
  );
  const compiler = createTypstCompiler();
  await compiler.init({
    getModule: () => readBytes(wasm),
    // assets: false stops typst.ts fetching its default fonts: no network.
    beforeBuild: [initOptions.loadFonts(fonts, { assets: false })],
  });
  return compiler;
}

export const HEADER = '#set text(font: "Noto Sans")\n';
const SENTINEL = "SENTINEL-d036";

/**
 * Compiles `body` under the header; returns the diagnostics' text ("" when
 * clean). With `toTheEnd`, a `#context panic(...)` line is appended (M-2):
 * typst.ts reports warnings only when a compile fails, and a document that a
 * comment silently truncated never reaches the panic. So a clean body gives
 * exactly the panic.
 */
export async function diagnose(
  compiler: Awaited<ReturnType<typeof loadCompiler>>,
  body: string,
  { toTheEnd = true } = {},
): Promise<string> {
  await compiler.reset();
  compiler.addSource("/main.typ", HEADER + body + (toTheEnd ? `\n#context panic("${SENTINEL}")\n` : ""));
  const all = (await compiler.compile({ mainFilePath: "/main.typ", format: 1, diagnostics: "full" })).diagnostics ?? [];
  // The four Noto Sans files have no math table, so typst.ts reports "no font
  // could be found" for every equation (D-036). That error stops layout, so the
  // panic is not reached either. Every other diagnostic fails.
  const isMathFont = (d: (typeof all)[number]) => d.message === "no font could be found";
  const isSentinel = (d: (typeof all)[number]) => (d.message ?? "").includes(SENTINEL);
  const diags = all.filter((d) => !isMathFont(d) && !isSentinel(d));
  if (diags.length > 0) {
    return diags.map((d) => `${d.severity ?? ""} ${d.path ?? ""} ${d.range ?? ""}: ${d.message ?? JSON.stringify(d)}`).join("\n");
  }
  if (toTheEnd && !all.some((d) => isMathFont(d) || isSentinel(d))) return "the end of the document was never reached (silent truncation)";
  return "";
}
