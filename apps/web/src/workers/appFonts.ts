import type { FontInfo, LazyFont } from "./projectFonts";
import { BUNDLED_FONT_FILES, TEXT_FONT_FILES, TEXT_FONT_URLS, bundledFontUrl } from "./textFonts";
import infos from "../assets/typst-fonts/infos.json";

/** The faces nearly every document has. They load along with the compiler. */
export const FIRST_FONTS = ["LibertinusSerif-Regular.otf", "LibertinusSerif-Bold.otf"];
/** The others that plain markup asks for: _emph_, `raw` and $math$. They load once a page is drawn, so that typing doesn't wait and works offline. */
export const MARKUP_FONTS = [
  "LibertinusSerif-Italic.otf",
  "LibertinusSerif-BoldItalic.otf",
  "DejaVuSansMono.ttf",
  "DejaVuSansMono-Bold.ttf",
  "DejaVuSansMono-Oblique.ttf",
  "NewCMMath-Book.otf",
];

/** How long one font may take in the middle of a compile. */
export const FONT_WAIT_MS = 30_000;

const urls = new Map<string, string>([
  ...TEXT_FONT_FILES.map((name, i) => [name, TEXT_FONT_URLS[i]] as const),
  ...BUNDLED_FONT_FILES.map((name) => [name, bundledFontUrl(name)] as const),
]);
const loaded = new Map<string, Uint8Array>();
let missing = "";
let onLoad = () => {};

function keep(name: string, status: number, body: ArrayBuffer): Uint8Array {
  const bytes = new Uint8Array(body);
  // The dev server answers with index.html for a file it doesn't have.
  if (status !== 200 || !["\0\x01\0\0", "true", "OTTO"].includes(String.fromCharCode(...bytes.subarray(0, 4)))) throw new Error(`${name}: HTTP ${status}, not a font`);
  loaded.set(name, bytes);
  return bytes;
}

/** Loads fonts ahead of time. One that fails is asked for again when a document uses it. */
export const preloadFonts = (names: string[], signal?: AbortSignal) =>
  Promise.allSettled(
    names.map(async (name) => {
      const res = await fetch(new URL(urls.get(name)!, self.location.origin), { signal });
      keep(name, res.status, await res.arrayBuffer());
    }),
  );

/** For the compiler, which can't wait for a promise in the middle of a document. After a font that doesn't load, it doesn't try others. */
function loadNow(name: string): Uint8Array {
  const bytes = loaded.get(name);
  if (bytes) return bytes;
  if (missing) throw new Error(`${missing} is missing`);
  onLoad();
  try {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", new URL(urls.get(name)!, self.location.origin), false);
    xhr.responseType = "arraybuffer";
    xhr.timeout = FONT_WAIT_MS;
    xhr.send();
    return keep(name, xhr.status, xhr.response);
  } catch (e) {
    missing = name;
    throw e;
  }
}

/** The app's own fonts, which every project has. What is in them is known beforehand, so only those a document uses are loaded. */
export const appFonts: LazyFont[] = [...urls.keys()].map((name) => ({
  info: (infos as unknown as Record<string, FontInfo>)[name],
  blob: () => loadNow(name),
}));

/** A font that could not be loaded: the compiler uses another in its place until it is given all fonts anew. */
export const missingFont = () => missing;
export const forgetMissingFont = () => void (missing = "");
export const isLoaded = (name: string) => loaded.has(name);
/** Called before each font that is loaded in the middle of a compile. */
export const onFontLoad = (call: () => void) => void (onLoad = call);
