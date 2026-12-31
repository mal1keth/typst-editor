import type { TypstCompiler } from "@myriaddreamin/typst.ts";
import { appFonts, forgetMissingFont } from "./appFonts";

/** What the compiler says is in a font file: a face each, none if it can't read the file, and the file's hash. */
export interface FontInfo {
  info: { family: string }[];
  conditions: unknown[];
}
/** A font file. The compiler copies its bytes only when a document uses it. */
export interface LazyFont {
  info: FontInfo;
  blob: () => Uint8Array;
}
/** The project's fonts the compiler has, by path and hash; "" before it has any font. */
let current = "";
let projectFonts: LazyFont[] = [];
/** Families of the project's fonts, and what to tell about those that can't be used. */
let list: { families: string[]; problems: string[] } = { families: [], problems: [] };
/** Paths of the project's fonts that documents have used. */
const used = new Set<string>();

export const fontList = () => list;
export const usedProjectFonts = () => [...used];

/** Whether every table of a TTF, OTF or TTC file ends inside it. The compiler passes over the others: a file cut short gives a font without letters. */
function isWhole(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const collection = view.getUint32(0) === 0x74746366; // "ttcf"
    const count = collection ? view.getUint32(8) : 1;
    if (count > 256) return false; // damaged: the compiler would go through billions
    const faces = collection ? Array.from({ length: count }, (_, i) => view.getUint32(12 + 4 * i)) : [0];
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

/** Gives the compiler these fonts, by path, instead of the project's earlier ones. They come before the app's, as with Typst's `--font-path`. */
export async function setProjectFonts(c: TypstCompiler, files: ReadonlyMap<string, Uint8Array>, problems: string[]) {
  list = { families: [], problems };
  if (files.size === 0 && current === "[]") return;
  const { get_font_info } = await import("@typst-editor/typst-ts-web-compiler");
  // In the order of their paths, so that a choice between two files doesn't depend on which was loaded first.
  const fonts = [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, bytes]) => {
    const info: FontInfo = isWhole(bytes) ? get_font_info(bytes) : { info: [], conditions: [] };
    return { path, info, blob: () => (used.add(path), bytes) };
  });
  const unreadable = fonts.filter((f) => f.info.info.length === 0);
  list = {
    families: [...new Set(fonts.flatMap((f) => f.info.info.map((face) => face.family)))].sort(),
    problems: [...problems, ...unreadable.map((f) => `${f.path} can't be read as a font. Typst takes TTF, OTF and TTC files.`)],
  };
  const next = JSON.stringify(fonts.map((f) => [f.path, f.info.conditions]));
  if (next === current) return;

  projectFonts = fonts;
  await resetFonts(c);
  used.clear();
  current = next;
}

/** Gives the compiler all fonts anew. It asks only once for a font, also for one that could not be loaded. */
export async function resetFonts(c: TypstCompiler) {
  const { TypstFontResolverBuilder } = await import("@typst-editor/typst-ts-web-compiler");
  const builder = new TypstFontResolverBuilder();
  for (const { info, blob } of [...projectFonts, ...appFonts]) builder.add_lazy_font(info, blob);
  const resolver = await builder.build();
  c.setFonts(resolver as unknown as Parameters<TypstCompiler["setFonts"]>[0]);
  resolver.free();
  forgetMissingFont();
}
