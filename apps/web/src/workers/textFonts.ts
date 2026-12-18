/** typst.ts's "text" font assets (typst-assets v0.13.1), in typst.ts's own order. */
export const TEXT_FONT_FILES = [
  "DejaVuSansMono-Bold.ttf",
  "DejaVuSansMono-BoldOblique.ttf",
  "DejaVuSansMono-Oblique.ttf",
  "DejaVuSansMono.ttf",
  "LibertinusSerif-Bold.otf",
  "LibertinusSerif-BoldItalic.otf",
  "LibertinusSerif-Italic.otf",
  "LibertinusSerif-Regular.otf",
  "LibertinusSerif-Semibold.otf",
  "LibertinusSerif-SemiboldItalic.otf",
  "NewCM10-Bold.otf",
  "NewCM10-BoldItalic.otf",
  "NewCM10-Italic.otf",
  "NewCM10-Regular.otf",
  "NewCMMath-Bold.otf",
  "NewCMMath-Book.otf",
  "NewCMMath-Regular.otf",
] as const;

const urls = import.meta.glob("../assets/typst-fonts/*.{otf,ttf}", {
  query: "?url",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Same-origin URL of each text font, in TEXT_FONT_FILES order (content-hashed under /assets/ in builds). */
export const TEXT_FONT_URLS: readonly string[] = TEXT_FONT_FILES.map((name) => {
  const url = urls[`../assets/typst-fonts/${name}`];
  if (!url) throw new Error(`bundled text font missing: ${name}`);
  return url;
});

/** Noto Sans faces the templates ask for (`#set text(font: "Noto Sans")`). Subset, includes ₹. */
export const BUNDLED_FONT_FILES = [
  "NotoSans-Regular.ttf",
  "NotoSans-Bold.ttf",
  "NotoSans-Italic.ttf",
  "NotoSans-BoldItalic.ttf",
] as const;

const bundledUrls = import.meta.glob("../../public/fonts/typst/NotoSans-*.ttf", {
  query: "?url",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** Content-hashed URL of each bundled face, by file name (build output; dev serves the files unhashed). */
export const BUNDLED_FONT_HASHED_URLS: Readonly<Record<string, string | undefined>> = Object.fromEntries(
  BUNDLED_FONT_FILES.map((name) => [name, bundledUrls[`../../public/fonts/typst/${name}`]]),
);

/**
 * URL of a bundled Noto Sans face. The files stay in public/fonts/typst, where the
 * thumbnail renderer and tests read them; builds also emit them under content-hashed
 * /assets/ URLs, which carry the immutable cache header that /fonts/typst/ lacks. The
 * dev server keeps the public path (it would warn about the /public/ URL an import gives).
 */
export function bundledFontUrl(name: string): string {
  const hashed = import.meta.env.DEV ? undefined : BUNDLED_FONT_HASHED_URLS[name];
  return hashed ?? `/fonts/typst/${name}`;
}
