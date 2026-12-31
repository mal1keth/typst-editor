/** Extensions the server treats as binary (kept in step with its BINARY_EXTS). */
export const BINARY_EXTS: readonly string[] = [
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".svg", ".ttf", ".otf", ".ttc", ".woff", ".woff2", ".wasm", ".cbor",
];

/** Images a browser shows. */
const IMAGE_EXTS: readonly string[] = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"];

/** Fonts; Typst doesn't read the last two, and the compiler worker says so. */
const FONT_EXTS: readonly string[] = [".ttf", ".otf", ".ttc", ".woff", ".woff2"];

/** The lower-cased extension of the last path segment, with its dot ("" if none). */
function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot).toLowerCase();
}

export function isBinaryPath(path: string): boolean {
  return BINARY_EXTS.includes(extOf(path));
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTS.includes(extOf(path));
}

export function isPdfPath(path: string): boolean {
  return extOf(path) === ".pdf";
}

export function isFontPath(path: string): boolean {
  return FONT_EXTS.includes(extOf(path));
}

/** Files Typst's image() reads. */
export function isTypstImagePath(path: string): boolean {
  return isImagePath(path) || isPdfPath(path);
}

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

/** "pasted-YYYYMMDD-HHMMSS[-n].ext" in local time; null for an unsupported MIME type. */
export function pastedImageName(date: Date, mime: string, n: number): string | null {
  const ext = MIME_EXT[mime.toLowerCase()];
  if (!ext) return null;
  const p = (v: number, w = 2) => String(v).padStart(w, "0");
  const stamp =
    `${p(date.getFullYear(), 4)}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  return `pasted-${stamp}${n > 1 ? `-${n}` : ""}.${ext}`;
}
