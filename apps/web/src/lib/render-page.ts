import type { RenderSession } from "@myriaddreamin/typst.ts";
import { canvasSize } from "@/components/Preview/renderScale";
import type { RenderDoc } from "./render-doc";

/** One page drawn on a new canvas at `ppp` canvas px per pt. Only for use inside `doc.use`. */
export async function renderPage(doc: RenderDoc, renderSession: RenderSession, index: number, ppp: number): Promise<HTMLCanvasElement> {
  const page = doc.pages[index]!;
  const canvas = document.createElement("canvas");
  Object.assign(canvas, canvasSize(page, ppp));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("The browser has no memory left for another page.");
  await doc.renderer.renderCanvas({
    renderSession,
    canvas: context,
    pageOffset: page.pageOffset,
    pixelPerPt: ppp,
    backgroundColor: "#ffffff",
  });
  return canvas;
}
