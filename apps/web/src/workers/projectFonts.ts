import type { TypstCompiler } from "@myriaddreamin/typst.ts";

/** What the compiler says is in a font file: a face each, none if it can't read the file, and the file's hash. */
interface FontInfo {
  info: { family: string }[];
  conditions: unknown[];
}
/** A font file. The compiler copies its bytes only when a document uses it. */
interface LazyFont {
  info: FontInfo;
  blob: () => Uint8Array;
}
interface FontBuilder {
  add_lazy_font(info: FontInfo, blob: () => Uint8Array): unknown;
}

const compilerModule = () => import("@typst-editor/typst-ts-web-compiler");

/** The app's own fonts, which every project has. */
const appFonts: LazyFont[] = [];
/** The project's fonts the compiler has now, by path and hash. */
let current = "[]";
/** Families of the project's fonts, and what to tell about those that can't be used. */
let list: { families: string[]; problems: string[] } = { families: [], problems: [] };
/** Paths of the project's fonts that documents have used. */
const loaded = new Set<string>();

export const fontList = () => list;
export const loadedProjectFonts = () => [...loaded];

/** Adds some of the app's own fonts to a compiler that is being built. */
export async function addAppFonts(builder: FontBuilder, files: Uint8Array[]) {
  const { get_font_info } = await compilerModule();
  for (const bytes of files) {
    const font: LazyFont = { info: get_font_info(bytes), blob: () => bytes };
    await builder.add_lazy_font(font.info, font.blob);
    appFonts.push(font);
  }
}

/** Gives the compiler these fonts instead of the project's earlier ones. They come before the app's, as with Typst's `--font-path`. */
export async function setProjectFonts(c: TypstCompiler, files: { path: string; bytes: Uint8Array }[], problems: string[]) {
  list = { families: [], problems };
  if (files.length === 0 && current === "[]") return;
  const { get_font_info, TypstFontResolverBuilder } = await compilerModule();
  const fonts = files.map(({ path, bytes }) => ({
    path,
    info: get_font_info(bytes) as FontInfo,
    blob: () => (loaded.add(path), bytes),
  }));
  const unreadable = fonts.filter((f) => f.info.info.length === 0);
  list = {
    families: [...new Set(fonts.flatMap((f) => f.info.info.map((face) => face.family)))].sort(),
    problems: [...problems, ...unreadable.map((f) => `${f.path} can't be read as a font. Typst takes TTF, OTF and TTC files.`)],
  };
  const next = JSON.stringify(fonts.map((f) => [f.path, f.info.conditions]));
  if (next === current) return;

  const builder = new TypstFontResolverBuilder();
  for (const { info, blob } of [...fonts, ...appFonts]) builder.add_lazy_font(info, blob);
  const resolver = await builder.build();
  c.setFonts(resolver as unknown as Parameters<TypstCompiler["setFonts"]>[0]);
  resolver.free();
  loaded.clear();
  current = next;
}
