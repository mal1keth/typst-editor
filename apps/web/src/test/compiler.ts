import { createTypstCompiler, type TypstCompiler } from "@myriaddreamin/typst.ts";
import { readBytes } from "@/test/node";

/** The app's compiler, without fonts. */
export async function compiler(): Promise<TypstCompiler> {
  const c = createTypstCompiler();
  await c.init({
    getModule: () => readBytes(new URL("../../../../wasm/dist/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm", import.meta.url)),
    getWrapper: () => import("@typst-editor/typst-ts-web-compiler"),
    beforeBuild: [Object.assign(async () => {}, { _preloadRemoteFontOptions: { assets: false as const }, _kind: "fontLoader" as const })],
  });
  return c;
}

export async function compilePdf(c: TypstCompiler, text: string) {
  await c.reset();
  c.addSource("/main.typ", text);
  return (await c.compile({ mainFilePath: "/main.typ", format: 1, diagnostics: "full" })).result as Uint8Array;
}

/** The names of the fonts in a PDF. */
export function pdfFonts(pdf: Uint8Array) {
  const names = new TextDecoder("latin1").decode(pdf).matchAll(/\/BaseFont\s*\/\w+\+([A-Za-z]+)/g);
  return [...new Set([...names].map((m) => m[1]))];
}
