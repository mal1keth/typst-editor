// In-app reference oracle: a fresh, independent full render the bench
// compares the preview against. Loaded only when the perf flag is on. It must
// not import the code it checks (compile hook, preview, app worker).
import { runOnRenderer } from "./render-doc";
import { createTypstRenderer, type TypstRenderer } from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";

export type ReferenceSource = { projectId: string } | { templateSlug: string } | { shareToken: string };

export interface PrepareResult {
  ok: boolean;
  pageCount: number;
  compileMs: number;
  totalMs: number;
  error?: string;
}

export type PageStatus =
  | "match"
  | "mismatch"
  | "missing-preview"
  | "size-mismatch"
  | "no-reference-page"
  | "not-prepared";

export interface PageCompare {
  index: number;
  status: PageStatus;
  width: number;
  height: number;
  previewWidth: number | null;
  previewHeight: number | null;
  diffPixels: number;
  maxDelta: number;
  totalPixels: number;
  previewPng?: string;
  referencePng?: string;
  diffPng?: string;
}

export interface PreviewInfo {
  pageCount: number;
  indicatorText: string | null;
}

export interface TpReference {
  prepare(req: { source: ReferenceSource; mainFile: string }): Promise<PrepareResult>;
  comparePage(
    index: number,
    opts?: { tolerance?: number; images?: "never" | "on-mismatch" | "always" },
  ): Promise<PageCompare>;
  preview(): PreviewInfo;
  release(): void;
}

declare global {
  interface Window {
    __tpReference?: TpReference;
  }
}

const RENDERER_URL =
  "https://cdn.jsdelivr.net/npm/@myriaddreamin/typst-ts-renderer@0.7.0-rc2/pkg/typst_ts_renderer_bg.wasm";
const TIMEOUT_MS = 180_000;
const PIXEL_PER_PT = 2;

let renderer: Promise<TypstRenderer> | null = null;
let prepared: { artifact: Uint8Array; pages: PageInfo[] } | null = null;

function getRenderer(): Promise<TypstRenderer> {
  if (!renderer) {
    renderer = (async () => {
      const r = createTypstRenderer();
      await r.init({ getModule: () => RENDERER_URL });
      return r;
    })();
    renderer.catch(() => {
      renderer = null; // let a later prepare retry
    });
  }
  return renderer;
}

type WorkerReply = { ok: true; artifact: Uint8Array; compileMs: number } | { ok: false; error: string };

function runWorker(worker: Worker, req: { source: ReferenceSource; mainFile: string }): Promise<WorkerReply | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), TIMEOUT_MS);
    worker.onmessage = (e: MessageEvent<WorkerReply>) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    worker.onerror = (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: "worker error: " + e.message });
    };
    worker.postMessage(req);
  });
}

async function prepare(req: { source: ReferenceSource; mainFile: string }): Promise<PrepareResult> {
  prepared = null;
  const t0 = performance.now();
  const fail = (error: string): PrepareResult => ({
    ok: false,
    pageCount: 0,
    compileMs: 0,
    totalMs: performance.now() - t0,
    error,
  });
  try {
    const worker = new Worker(new URL("../workers/perf-reference.worker.ts", import.meta.url), { type: "module" });
    let reply: WorkerReply | "timeout";
    try {
      reply = await runWorker(worker, req);
    } finally {
      worker.terminate();
    }
    if (reply === "timeout") return fail("timeout");
    if (!reply.ok) return fail(reply.error);
    const r = await getRenderer();
    const artifact = reply.artifact;
    const pages = await runOnRenderer(r, () =>
      r.runWithSession({ format: "vector", artifactContent: artifact }, async (s) =>
        s.retrievePagesInfo(),
      ),
    );
    prepared = { artifact, pages };
    return { ok: true, pageCount: pages.length, compileMs: reply.compileMs, totalMs: performance.now() - t0 };
  } catch (caught) {
    return fail(String((caught as { message?: string } | null)?.message ?? caught));
  }
}

function blank(index: number, status: PageStatus, extra: Partial<PageCompare> = {}): PageCompare {
  return {
    index,
    status,
    width: 0,
    height: 0,
    previewWidth: null,
    previewHeight: null,
    diffPixels: 0,
    maxDelta: 0,
    totalPixels: 0,
    ...extra,
  };
}

async function comparePage(
  index: number,
  opts?: { tolerance?: number; images?: "never" | "on-mismatch" | "always" },
): Promise<PageCompare> {
  const tolerance = opts?.tolerance ?? 0;
  const images = opts?.images ?? "on-mismatch";
  if (!prepared) return blank(index, "not-prepared");
  try {
    const info = prepared.pages[index];
    if (!info) return blank(index, "no-reference-page");
    const W = Math.ceil(info.width * PIXEL_PER_PT);
    const H = Math.ceil(info.height * PIXEL_PER_PT);

    const refCanvas = document.createElement("canvas");
    refCanvas.width = W;
    refCanvas.height = H;
    const refCtx = refCanvas.getContext("2d")!;
    const r = await getRenderer();
    const artifact = prepared.artifact;
    await runOnRenderer(r, () =>
      r.renderCanvas({
        format: "vector",
        artifactContent: artifact,
        canvas: refCtx,
        pageOffset: info.pageOffset,
        pixelPerPt: PIXEL_PER_PT,
        backgroundColor: "#ffffff",
      }),
    );

    const previewCanvas = document.querySelector<HTMLCanvasElement>(
      `section[aria-label="Preview"] [data-tp-page="${index}"] canvas`,
    );
    const wantImages = images !== "never";
    if (!previewCanvas) {
      return blank(index, "missing-preview", {
        width: W,
        height: H,
        ...(wantImages && { referencePng: refCanvas.toDataURL("image/png") }),
      });
    }
    if (previewCanvas.width !== W || previewCanvas.height !== H) {
      return blank(index, "size-mismatch", {
        width: W,
        height: H,
        previewWidth: previewCanvas.width,
        previewHeight: previewCanvas.height,
        ...(wantImages && {
          referencePng: refCanvas.toDataURL("image/png"),
          previewPng: previewCanvas.toDataURL("image/png"),
        }),
      });
    }

    const scratch = document.createElement("canvas");
    scratch.width = W;
    scratch.height = H;
    const sctx = scratch.getContext("2d", { willReadFrequently: true })!;
    sctx.drawImage(previewCanvas, 0, 0);
    const a = sctx.getImageData(0, 0, W, H).data;
    const b = refCtx.getImageData(0, 0, W, H).data;
    const totalPixels = W * H;
    const diffMask = new Uint8Array(totalPixels);
    let diffPixels = 0;
    let maxDelta = 0;
    for (let i = 0, p = 0; i < a.length; i += 4, p++) {
      const d = Math.max(
        Math.abs(a[i] - b[i]),
        Math.abs(a[i + 1] - b[i + 1]),
        Math.abs(a[i + 2] - b[i + 2]),
        Math.abs(a[i + 3] - b[i + 3]),
      );
      if (d > maxDelta) maxDelta = d;
      if (d > tolerance) {
        diffPixels++;
        diffMask[p] = 1;
      }
    }
    const status: PageStatus = diffPixels === 0 ? "match" : "mismatch";
    const result = blank(index, status, {
      width: W,
      height: H,
      previewWidth: previewCanvas.width,
      previewHeight: previewCanvas.height,
      diffPixels,
      maxDelta,
      totalPixels,
    });
    if (images === "always" || (images === "on-mismatch" && status !== "match")) {
      const diffCanvas = document.createElement("canvas");
      diffCanvas.width = W;
      diffCanvas.height = H;
      const dctx = diffCanvas.getContext("2d")!;
      dctx.globalAlpha = 0.25;
      dctx.drawImage(refCanvas, 0, 0);
      dctx.globalAlpha = 1;
      const img = dctx.getImageData(0, 0, W, H);
      for (let p = 0; p < totalPixels; p++) {
        if (!diffMask[p]) continue;
        const o = p * 4;
        img.data[o] = 255;
        img.data[o + 1] = 0;
        img.data[o + 2] = 0;
        img.data[o + 3] = 255;
      }
      dctx.putImageData(img, 0, 0);
      result.previewPng = scratch.toDataURL("image/png");
      result.referencePng = refCanvas.toDataURL("image/png");
      result.diffPng = diffCanvas.toDataURL("image/png");
    }
    return result;
  } catch {
    return blank(index, "not-prepared");
  }
}

function preview(): PreviewInfo {
  const pageCount = document.querySelectorAll('section[aria-label="Preview"] [data-tp-page]').length;
  let indicatorText: string | null = null;
  for (const el of document.querySelectorAll('section[aria-label="Preview"] *')) {
    if (el.childElementCount !== 0) continue;
    const text = (el.textContent ?? "").trim();
    if (/^\d+ pages?$/.test(text)) {
      indicatorText = text;
      break;
    }
  }
  return { pageCount, indicatorText };
}

export function installReference(): void {
  if (window.__tpReference) return;
  window.__tpReference = {
    prepare,
    comparePage,
    preview,
    release: () => {
      prepared = null;
    },
  };
}
