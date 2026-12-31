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
/** The project's fonts, by path. */
let projectFonts = new Map<string, LazyFont>();
/** Families of the project's fonts, and what to tell about those that can't be used. */
let list: { families: string[]; problems: string[] } = { families: [], problems: [] };
/** Paths of the project's fonts that documents have used. */
const used = new Set<string>();

export const fontList = () => list;
export const usedProjectFonts = () => [...used];

/** Adds some of the app's own fonts to a compiler that is being built. */
export async function addAppFonts(builder: FontBuilder, files: Uint8Array[]) {
  const { get_font_info } = await compilerModule();
  for (const bytes of files) {
    const font: LazyFont = { info: get_font_info(bytes), blob: () => bytes };
    await builder.add_lazy_font(font.info, font.blob);
    appFonts.push(font);
  }
}

/** Whether every table of a TTF, OTF or TTC file ends inside it. The compiler passes over the others: a file cut short gives a font without letters. */
function isWhole(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const collection = view.getUint32(0) === 0x74746366; // "ttcf"
    const faces = collection ? Array.from({ length: Math.min(view.getUint32(8), 256) }, (_, i) => view.getUint32(12 + 4 * i)) : [0];
    return faces.every((at) => {
      for (let table = at + 12, end = table + 16 * view.getUint16(at + 4); table < end; table += 16) {
        if (view.getUint32(table + 8) + view.getUint32(table + 12) > bytes.length) return false;
      }
      return true;
    });
  } catch {
    return false;
  }
}

/** Which files, with which contents. */
const contentsOf = (fonts: Map<string, LazyFont>) => JSON.stringify([...fonts].map(([path, f]) => [path, f.info.conditions]));

/**
 * Gives the compiler these fonts instead of the project's earlier ones; one without bytes has not changed. They come
 * before the app's, as with Typst's `--font-path`.
 */
export async function setProjectFonts(c: TypstCompiler, files: { path: string; bytes?: Uint8Array }[], problems: string[]) {
  list = { families: [], problems };
  if (files.length === 0 && projectFonts.size === 0) return;
  const { get_font_info, TypstFontResolverBuilder } = await compilerModule();
  const fonts = new Map<string, LazyFont>();
  for (const { path, bytes } of files) {
    const font = bytes ? { info: get_font_info(bytes) as FontInfo, blob: () => (used.add(path), bytes) } : projectFonts.get(path);
    if (bytes && font && !isWhole(bytes)) font.info.info = [];
    if (font) fonts.set(path, font);
  }
  const unreadable = [...fonts].filter(([, f]) => f.info.info.length === 0);
  list = {
    families: [...new Set([...fonts.values()].flatMap((f) => f.info.info.map((face) => face.family)))].sort(),
    problems: [...problems, ...unreadable.map(([path]) => `${path} can't be read as a font. Typst takes TTF, OTF and TTC files.`)],
  };
  const changed = contentsOf(fonts) !== contentsOf(projectFonts);
  projectFonts = fonts;
  if (!changed) return;

  const builder = new TypstFontResolverBuilder();
  for (const { info, blob } of [...fonts.values(), ...appFonts]) builder.add_lazy_font(info, blob);
  const resolver = await builder.build();
  c.setFonts(resolver as unknown as Parameters<TypstCompiler["setFonts"]>[0]);
  resolver.free();
  used.clear();
}
