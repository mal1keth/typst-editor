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
