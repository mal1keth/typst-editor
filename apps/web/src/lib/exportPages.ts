import { maxScaleFor } from "@/components/Preview/renderScale";
import { downloadBlob } from "./download";
import type { RenderDoc } from "./render-doc";
import { renderPage } from "./render-page";

export type PageFormat = "png" | "svg";

/** 300 dots per inch; less for a page too large for one canvas. */
const PNG_SCALE = 300 / 72;

/** The pages, from 0, that "1-3, 5" or "4-" names; all for an empty text, null when it makes no sense. */
export function parsePages(text: string, count: number): number[] | null {
  const pages = new Set<number>();
  for (const part of (text.trim() || "1-").split(",")) {
    const m = /^\s*(?:(\d+)|(\d+)?\s*-\s*(\d+)?)\s*$/.exec(part);
    if (!m || (!m[1] && !m[2] && !m[3])) return null;
    const from = Number(m[1] ?? m[2] ?? 1);
    const to = Number(m[1] ?? m[3] ?? count);
    if (from < 1 || to < from || to > count) return null;
    for (let page = from; page <= to; page++) pages.add(page - 1);
  }
  return [...pages].sort((a, b) => a - b);
}

/** The pages of the renderer's one SVG of the whole document, each as a file that doesn't need a browser to show it. */
export function splitSvg(source: string, pages: readonly number[]): string[] {
  const all = new DOMParser().parseFromString(source, "image/svg+xml").documentElement;
  // The text to select and the click areas only work inside the preview.
  all.querySelectorAll("foreignObject, .typst-content-hint").forEach((el) => el.remove());
  all.querySelectorAll(".pseudo-link").forEach((el) => el.setAttribute("fill", "none"));
  // SVG 1.1 programs know neither a plain href nor colours with an alpha.
  all.querySelectorAll("use").forEach((el) => el.setAttribute("xlink:href", el.getAttribute("href")!));
  for (const [color, opacity] of [["fill", "fill-opacity"], ["stroke", "stroke-opacity"], ["stop-color", "stop-opacity"]] as const) {
    all.querySelectorAll(`[${color}^="#"]`).forEach((el) => {
      const value = el.getAttribute(color)!;
      if (value.length !== 9) return;
      el.setAttribute(color, value.slice(0, 7));
      el.setAttribute(opacity, (parseInt(value.slice(7), 16) / 255).toFixed(3));
    });
  }
  const defs = new Map([...all.querySelectorAll("defs > [id]")].map((el) => [el.id, el]));
  const groups = all.querySelectorAll(":scope > .typst-page");
  return pages.map((index) => {
    const page = groups[index]!;
    const width = page.getAttribute("data-page-width");
    const height = page.getAttribute("data-page-height");
    page.removeAttribute("transform");
    const body = new XMLSerializer().serializeToString(page);
    // Definitions can use others, such as a gradient inside a pattern.
    const used = new Map<string, string>();
    const collect = (text: string) => {
      for (const [, id] of text.matchAll(/(?:href="|url\()#([^")]+)/g)) {
        const def = defs.get(id!);
        if (!def || used.has(id!)) continue;
        used.set(id!, "");
        const own = new XMLSerializer().serializeToString(def);
        used.set(id!, own);
        collect(own);
      }
    };
    collect(body);
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${width} ${height}" width="${width}pt" height="${height}pt">` +
      `<rect width="100%" height="100%" fill="#fff"/><defs>${[...used.values()].join("")}</defs>${body}</svg>`
    );
  });
}

/** Downloads the pages as images: one as it is, several in a .zip. Nothing is downloaded once `signal` is aborted. */
export async function exportPages(doc: RenderDoc, format: PageFormat, pages: readonly number[], name: string, signal: AbortSignal): Promise<void> {
  let files: Blob[] = [];
  // All in one `use`: the preview waits, but an edit by someone else can't end the export halfway.
  const current = await doc.use(async (renderSession) => {
    if (format === "svg") {
      const svg = await doc.renderer.renderSvg({ renderSession, data_selection: { body: true, defs: true, css: false, js: false } });
      files = splitSvg(svg, pages).map((text) => new Blob([text], { type: "image/svg+xml" }));
      return;
    }
    for (const index of pages) {
      if (signal.aborted) return;
      const canvas = await renderPage(doc, renderSession, index, Math.min(PNG_SCALE, maxScaleFor(doc.pages[index]!)));
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
      canvas.width = canvas.height = 0;
      if (!blob) throw new Error(`Page ${index + 1} is too large for this browser.`);
      files.push(blob);
    }
  });
  if (signal.aborted) return;
  if (!current) throw new Error("The document has just changed. Try again.");
  if (files.length === 1) return downloadBlob(files[0]!, `${name}.${format}`);
  const { zipSync } = await import("fflate");
  const digits = String(pages.at(-1)! + 1).length;
  const entries = await Promise.all(
    files.map(async (file, i) => [`${name}-${String(pages[i]! + 1).padStart(digits, "0")}.${format}`, new Uint8Array(await file.arrayBuffer())]),
  );
  downloadBlob(new Blob([zipSync(Object.fromEntries(entries), { level: format === "png" ? 0 : 6 })]), `${name}-${format}.zip`);
}
