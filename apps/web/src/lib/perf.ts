/**
 * Opt-in performance instrumentation, for the benchmark in bench/.
 *
 * On when localStorage["typst-perf"] is "1" or the page URL has perf=1 in its
 * query string; read once, when this module loads. Off, `perf` is null and
 * every call site goes through `perf?.…`, so nothing runs and no detail object
 * is built.
 *
 * On, everything lands on the main thread's performance timeline as `tp:`
 * marks and measures (with `detail`). The compiler worker times its own steps
 * when a compile message carries `perf: true` and sends them back with the
 * reply (absolute times, timeOrigin + now), and they are recorded here.
 * `window.__tpWorkerResources` collects the worker's resource timings, and
 * `window.__tpProbe` offers extra measurements the harness runs on purpose.
 */
import type { TypstRenderer } from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";
import { openLiveDoc, type RenderDoc } from "./render-doc";

type Detail = Record<string, unknown>;

/** A measure started by `perf.begin`. */
export interface PerfSpan {
  /** Records the measure, from begin to now. Only the first end counts. */
  end(detail?: Detail): void;
  /** Ends the span when `p` settles, with `ok` added to the detail. */
  endWhenSettled(p: Promise<unknown>, detail?: Detail): void;
}

/** One worker resource timing; times are absolute (timeOrigin + t), 0 when unavailable. */
export interface WorkerResource {
  name: string;
  startTime: number;
  requestStart: number;
  responseStart: number;
  responseEnd: number;
  transferSize: number;
  encodedBodySize: number;
  decodedBodySize: number;
  nextHopProtocol: string;
}

/** The `perf` field of a compile reply; times are absolute (timeOrigin + now). */
export interface WorkerPerf {
  seq: number;
  /** Worker onmessage entry. */
  received: number;
  spans: { name: string; start: number; end: number; detail?: Detail }[];
  /** Just before self.postMessage. */
  posted: number;
  /** Resource timings created since the previous reply. */
  resources: WorkerResource[];
}

export interface PerfProbe {
  /** The latest committed payload (a delta, or the whole artifact for a full compile). */
  state(): { artifactId: number; artifactBytes: number; pageCount: number; activePage: number };
  /** ms to open a LiveDoc, apply the latest full payload to it ("reset") and close it, n times. */
  decode(n?: number): Promise<number[]>;
  /**
   * ms per page to draw `pages` into a detached canvas at 2 px/pt: "per-call"
   * (per page: open a LiveDoc, apply the latest full payload, draw, close: all
   * counted), or "shared-session" (draw on the preview's live session, the
   * latest committed snapshot).
   */
  draw(pages: number[], mode: "per-call" | "shared-session"): Promise<number[]>;
}

declare global {
  interface Window {
    __tpProbe?: PerfProbe;
    __tpWorkerResources?: (WorkerResource & { seq: number })[];
  }
}

function flagOn(): boolean {
  try {
    return (
      localStorage.getItem("typst-perf") === "1" ||
      new URLSearchParams(window.location.search).get("perf") === "1"
    );
  } catch {
    return false;
  }
}

/** Same pixel ratio and background as the preview. */
const PROBE_PIXEL_PER_PT = 2;
const PROBE_BACKGROUND = "#ffffff";

function createPerf() {
  const origin = performance.timeOrigin;
  /** Absolute (timeOrigin + t) time from the worker → this thread's timeline; 0 stays 0. */
  const local = (abs: number) => (abs ? abs - origin : 0);

  // The timeline must never break the app: mark/measure throw on bad times.
  const mark = (name: string, detail?: Detail, startTime?: number) => {
    try {
      return performance.mark(name, { detail, startTime });
    } catch {
      return null;
    }
  };
  const measure = (name: string, start: number, end: number, detail?: Detail) => {
    try {
      performance.measure(name, { start, end, detail });
    } catch {
      // ignore
    }
  };

  let lastSeq = 0;
  /** seq → when its compile started (≈ the sendToWorker call). */
  const compileStarted = new Map<number, number>();
  const artifactIds = new WeakMap<Uint8Array, number>();
  let lastArtifactId = 0;

  /** The latest committed artifact, for the probe. */
  const latest: {
    artifact: Uint8Array | null;
    lastFull: Uint8Array | null;
    doc: RenderDoc | null;
    artifactId: number;
    renderer: TypstRenderer | null;
    pages: PageInfo[];
    activePage: number;
  } = { artifact: null, lastFull: null, doc: null, artifactId: 0, renderer: null, pages: [], activePage: 0 };

  const workerResources: (WorkerResource & { seq: number })[] = [];
  window.__tpWorkerResources = workerResources;

  const artifactId = (artifact: Uint8Array): number => {
    let id = artifactIds.get(artifact);
    if (id === undefined) {
      id = ++lastArtifactId;
      artifactIds.set(artifact, id);
    }
    return id;
  };

  const api = {
    mark: (name: string, detail?: Detail) => {
      mark(name, detail);
    },

    begin(name: string): PerfSpan {
      const start = performance.now();
      let ended = false;
      const span: PerfSpan = {
        end(detail) {
          if (ended) return;
          ended = true;
          measure(name, start, performance.now(), detail);
        },
        endWhenSettled(p, detail) {
          p.then(
            () => span.end({ ...detail, ok: true }),
            () => span.end({ ...detail, ok: false }),
          );
        },
      };
      return span;
    },

    /** The id of an artifact that reached the main thread (assigned on first sight). */
    artifactId,

    /** Marks tp:compile-start and returns the compile's seq. */
    compileStart(needsMount: boolean, needsReset: boolean): number {
      const seq = ++lastSeq;
      const m = mark("tp:compile-start", { seq, needsMount, needsReset });
      compileStarted.set(seq, m ? m.startTime : performance.now());
      return seq;
    },

    /** Records a compile reply's worker timings (from the worker onmessage handler). */
    workerReply(p: WorkerPerf, result: unknown) {
      const repliedAt = performance.now();
      const { seq } = p;
      const sentAt = compileStarted.get(seq);
      compileStarted.delete(seq);
      const id = result instanceof Uint8Array ? artifactId(result) : undefined;

      if (sentAt !== undefined) measure("tp:worker:queue", sentAt, local(p.received), { seq });
      for (const s of p.spans) measure(s.name, local(s.start), local(s.end), { seq, ...s.detail });
      mark("tp:worker:posted", { seq }, local(p.posted));
      measure("tp:transfer", local(p.posted), repliedAt, { seq });
      if (sentAt !== undefined) {
        measure("tp:compile-roundtrip", sentAt, repliedAt, id === undefined ? { seq } : { seq, artifactId: id });
      }
      for (const r of p.resources) {
        workerResources.push({
          ...r,
          seq,
          startTime: local(r.startTime),
          requestStart: local(r.requestStart),
          responseStart: local(r.responseStart),
          responseEnd: local(r.responseEnd),
        });
      }
    },

    /** Ends tp:pages-info and marks tp:artifact-commit (right before the artifact is set). */
    commit(c: {
      seq: number;
      pagesInfo: PerfSpan | undefined;
      artifact: Uint8Array;
      renderer: TypstRenderer;
      pages: PageInfo[] | null;
      full?: boolean;
      doc?: RenderDoc;
    }) {
      const detail = {
        seq: c.seq,
        artifactId: artifactId(c.artifact),
        pageCount: c.pages?.length ?? 0,
        artifactBytes: c.artifact.byteLength,
      };
      c.pagesInfo?.end(detail);
      mark("tp:artifact-commit", detail);
      latest.artifact = c.artifact;
      if (c.full) latest.lastFull = c.artifact;
      if (c.doc) latest.doc = c.doc;
      latest.artifactId = detail.artifactId;
      latest.renderer = c.renderer;
      if (c.pages) latest.pages = c.pages;
    },

    /** Marks tp:active-page. */
    activePage(page: number) {
      latest.activePage = page;
      mark("tp:active-page", { page });
    },
  };

  const committed = () => {
    if (!latest.renderer || !latest.lastFull) throw new Error("no full payload yet");
    return { renderer: latest.renderer, lastFull: latest.lastFull };
  };

  const detachedCanvas = (page: PageInfo) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(page.width * PROBE_PIXEL_PER_PT);
    canvas.height = Math.ceil(page.height * PROBE_PIXEL_PER_PT);
    return canvas.getContext("2d")!;
  };

  const pageAt = (i: number) => {
    const page = latest.pages[i];
    if (!page) throw new Error(`no page ${i} (${latest.pages.length} pages)`);
    return page;
  };

  window.__tpProbe = {
    state: () => ({
      artifactId: latest.artifactId,
      artifactBytes: latest.artifact?.byteLength ?? 0,
      pageCount: latest.pages.length,
      activePage: latest.activePage,
    }),

    async decode(n = 3) {
      const { renderer, lastFull } = committed();
      const ms: number[] = [];
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        const d = await openLiveDoc(renderer, 0);
        try {
          await d.apply("reset", lastFull);
        } finally {
          d.close();
        }
        ms.push(performance.now() - t);
      }
      return ms;
    },

    async draw(pages, mode) {
      const { renderer, lastFull } = committed();
      const targets = pages.map((i) => ({ page: pageAt(i), canvas: detachedCanvas(pageAt(i)) }));
      const ms: number[] = [];
      if (mode === "per-call") {
        for (const { page, canvas } of targets) {
          const t = performance.now();
          const d = await openLiveDoc(renderer, 0);
          try {
            await d.apply("reset", lastFull);
            await d.snapshot(0).use((s) =>
              renderer.renderCanvas({
                renderSession: s,
                canvas,
                pageOffset: page.pageOffset,
                pixelPerPt: PROBE_PIXEL_PER_PT,
                backgroundColor: PROBE_BACKGROUND,
              }),
            );
          } finally {
            d.close();
          }
          ms.push(performance.now() - t);
        }
      } else {
        if (!latest.doc) throw new Error("no document committed yet");
        for (const { page, canvas } of targets) {
          const t = performance.now();
          const ok = await latest.doc?.use((s) =>
            renderer.renderCanvas({
              renderSession: s,
              canvas,
              pageOffset: page.pageOffset,
              pixelPerPt: PROBE_PIXEL_PER_PT,
              backgroundColor: PROBE_BACKGROUND,
            }),
          );
          if (!ok) throw new Error("doc closed or superseded");
          ms.push(performance.now() - t);
        }
      }
      return ms;
    },
  };

  return api;
}

export type Perf = ReturnType<typeof createPerf>;

/** The instrumentation, or null when the flag is off (the default). */
export const perf: Perf | null = flagOn() ? createPerf() : null;
if (perf) void import("./perf-reference").then((m) => m.installReference());
