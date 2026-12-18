import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  createTypstRenderer,
  type TypstRenderer,
} from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";
import type { FileEntry } from "@/lib/api";
import { perf } from "@/lib/perf";
import { rendererWasmUrl } from "@/lib/typst-wasm";
import { compileDelay, trapAction } from "@/lib/compile-schedule";
import type { JumpTarget, PreviewPosition, TextBox } from "@/lib/jump";
import { openLiveDoc, runOnRenderer, type LiveDoc, type RenderDoc } from "@/lib/render-doc";

// Version must match installed @myriaddreamin/typst-ts-* npm packages.
// JS bindings are version-specific — WASM from other versions won't load.
export const TYPST_VERSION = { pkg: "0.7.0-rc2", label: "0.14" } as const;

// A trapped WASM instance cannot be reused, so the worker is replaced.
const TRAP = /unreachable|RuntimeError|memory access out of bounds|panicked|recursive use of an object/i;

export interface CompilerDiagnostic {
  severity: "error" | "warning";
  message: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Renderer cache — stays on main thread for canvas rendering
// ---------------------------------------------------------------------------
const rendererCache = new Map<string, Promise<TypstRenderer>>();

function getRenderer(version: string): Promise<TypstRenderer> {
  const cached = rendererCache.get(version);
  if (cached) return cached;

  const promise = (async () => {
    const init = perf?.begin("tp:renderer-init");
    const renderer = createTypstRenderer();
    await runOnRenderer(renderer, () =>
      renderer.init({
        getModule: () => rendererWasmUrl,
      }),
    );
    init?.end();
    return renderer;
  })();

  rendererCache.set(version, promise);
  promise.catch(() => {
    if (rendererCache.get(version) === promise) rendererCache.delete(version);
  });
  return promise;
}

// ---------------------------------------------------------------------------
// Web Worker client — compilation runs off the main thread
// ---------------------------------------------------------------------------
/** A compiler diagnostic as typst.ts reports it with `diagnostics: "full"`. */
interface WorkerDiagnostic {
  package: string;
  path: string;
  severity: string;
  range: string;
  message: string;
}

/** A reply from the compiler worker, minus its request id. */
interface WorkerReply {
  type: string;
  success?: boolean;
  result?: Uint8Array<ArrayBuffer> | null;
  diagnostics?: WorkerDiagnostic[];
  error?: string;
  kind?: "full" | "delta";
  generation?: number;
  jumpSerial?: number;
  target?: JumpTarget | null;
  positions?: PreviewPosition[];
  box?: TextBox | null;
  unsupported?: boolean;
}

/** Ids for snapshots when perf is off: unique and increasing across LiveDocs (the preview decides which pages are current by artifactId). */
let localArtifactIds = 0;

let workerInstance: Worker | null = null;
const workerPending = new Map<
  number,
  { resolve: (v: WorkerReply) => void; reject: (e: Error) => void; onStarted: () => void }
>();
let workerNextId = 0;

function getWorker(): Worker {
  if (workerInstance) return workerInstance;

  workerInstance = new Worker(
    new URL("../workers/typst-compiler.worker.ts", import.meta.url),
    { type: "module" }
  );

  workerInstance.onmessage = (e) => {
    const { id, ...data } = e.data;
    if (data.perf) perf?.workerReply(data.perf, data.result);
    if (id === -1 && data.type === "error") console.warn("Compiler prewarm failed:", data.error);
    const handler = workerPending.get(id);
    if (handler && data.type === "started") {
      handler.onStarted();
    } else if (handler) {
      workerPending.delete(id);
      if (data.type === "error") {
        handler.reject(new Error(data.error));
      } else {
        handler.resolve(data);
      }
    }
  };

  workerInstance.onerror = (e) => {
    console.error("Compiler worker error:", e);
    // Reject all pending promises so callers don't hang forever
    for (const { reject } of workerPending.values()) {
      reject(new Error("Worker error"));
    }
    workerPending.clear();
  };

  return workerInstance;
}

const INIT_TIMEOUT_MS = 300_000;

function sendToWorker(msg: Record<string, unknown>, timeoutMs = 60000): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const id = workerNextId++;
    // Two phases: the compiler download/instantiate gets INIT_TIMEOUT_MS; the
    // compile timeout only starts once the worker reports "started".
    const startedScheme = msg.type === "compile" || msg.type === "init";
    let timer: ReturnType<typeof setTimeout> = startedScheme
      ? setTimeout(() => {
          if (workerPending.has(id)) {
            workerPending.delete(id);
            reject(new Error("Compiler load timed out"));
          }
        }, INIT_TIMEOUT_MS)
      : setTimeout(() => {
          if (workerPending.has(id)) {
            workerPending.delete(id);
            reject(new Error("Worker request timed out"));
          }
        }, timeoutMs);
    workerPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
      onStarted: () => {
        if (!startedScheme) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (workerPending.has(id)) {
            workerPending.delete(id);
            reject(new Error("Compile timed out"));
          }
        }, timeoutMs);
      },
    });
    getWorker().postMessage({ id, ...msg });
  });
}

function resetWorker() {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  for (const { reject } of workerPending.values()) {
    reject(new Error("Worker reset"));
  }
  workerPending.clear();
  workerNextId = 0;
}

// ---------------------------------------------------------------------------
/** Start the compiler worker's WASM init and the renderer now, in parallel with the project fetch. */
function prewarm(version: string) {
  getWorker().postMessage({ id: -1, type: "init", version });
  getRenderer(version).catch(() => {});
}

export function useTypstCompiler(
  projectId: string,
  activeFilePath: string | null,
  contentRef: { current: string | null },
  allFiles: FileEntry[],
  mainFilePath?: string,
  shareToken?: string,
  templateSlug?: string,
  projectReady: boolean = true,
) {
  const version = TYPST_VERSION.pkg;
  const [error, setError] = useState<string | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [diagnostics, setDiagnostics] = useState<CompilerDiagnostic[]>([]);
  const [pages, setPages] = useState<PageInfo[]>([]);
  const [doc, setDoc] = useState<RenderDoc | null>(null);
  const docRef = useRef<RenderDoc | null>(null);
  const liveRef = useRef<LiveDoc | null>(null);
  const forceFullRef = useRef(true);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      docRef.current?.close();
      docRef.current = null;
      liveRef.current?.close();
      liveRef.current = null;
    };
  }, []);

  // Worker jump serial of the result committed to the preview (0: none); clicks send it.
  const shownRef = useRef({ artifactId: -1, serial: 0 });

  const replaceDoc = useCallback((next: RenderDoc | null) => {
    if (next === null) shownRef.current = { artifactId: -1, serial: 0 };
    const prev = docRef.current;
    docRef.current = next;
    setDoc(next);
    if (prev && prev !== next) prev.close();
  }, []);

  const replaceLive = useCallback((next: LiveDoc | null) => {
    const prev = liveRef.current;
    liveRef.current = next;
    if (prev && prev !== next) prev.close();
  }, []);

  // Compile trigger — increment to request a new compilation
  const [compileSeq, setCompileSeq] = useState(0);

  const triggerCompile = useCallback(() => {
    setCompileSeq((s) => s + 1);
  }, []);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const needsMountRef = useRef(true);
  const needsResetRef = useRef(true);

  const projectReadyRef = useRef(projectReady);
  projectReadyRef.current = projectReady;
  const waitingForProjectRef = useRef(false);
  const compiledSinceResetRef = useRef(false);
  const lastCompileMsRef = useRef<number | null>(null);
  const fullFailuresRef = useRef(0);
  const trapRecoveriesRef = useRef(0);
  const mainFileRunsRef = useRef(0);

  const activeFilePathRef = useRef(activeFilePath);
  activeFilePathRef.current = activeFilePath;

  const mainFile = useMemo(() => {
    if (mainFilePath) return mainFilePath;
    const main = allFiles.find((f) => f.path === "main.typ");
    if (main) return main.path;
    const first = allFiles.find((f) => f.path.endsWith(".typ"));
    return first?.path ?? "main.typ";
  }, [mainFilePath, allFiles]);

  const mainFileRef = useRef(mainFile);
  mainFileRef.current = mainFile;

  // Reset VFS mount flag when project files change
  useEffect(() => {
    needsMountRef.current = true;
  }, [allFiles]);

  // Recompile when mainFile changes; fully reset compiler + renderer
  useEffect(() => {
    const first = mainFileRunsRef.current++ === 0;
    if (first || compiledSinceResetRef.current) {
      resetWorker();
      shownRef.current = { artifactId: -1, serial: 0 };
      rendererCache.clear();
      replaceDoc(null);
      replaceLive(null);
      forceFullRef.current = true;
      compiledSinceResetRef.current = false;
    }
    needsMountRef.current = true;
    needsResetRef.current = true;
    setCompileSeq((s) => s + 1);
  }, [mainFile, replaceDoc, replaceLive]);

  // Start compiler + renderer initialisation at mount, before the project is known
  useEffect(() => {
    prewarm(version);
  }, [version]);

  // A compile requested before the project was known runs once it is
  useEffect(() => {
    if (projectReady && waitingForProjectRef.current) {
      waitingForProjectRef.current = false;
      setCompileSeq((s) => s + 1);
    }
  }, [projectReady]);

  // Compile mutex: prevents overlapping compile cycles
  const compileGuardRef = useRef({ busy: false, pending: false });

  // Compile via worker — ONLY triggered by compileSeq changes
  useEffect(() => {
    if (compileSeq === 0) return;

    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    if (!projectReadyRef.current) {
      waitingForProjectRef.current = true;
      return;
    }

    perf?.mark("tp:compile-scheduled");
    const delay = compileDelay(
      lastCompileMsRef.current,
      needsMountRef.current || !compiledSinceResetRef.current,
    );
    timerRef.current = setTimeout(async () => {
      if (compileGuardRef.current.busy) {
        compileGuardRef.current.pending = true;
        perf?.mark("tp:compile-deferred");
        return;
      }
      compileGuardRef.current.busy = true;
      setCompiling(true);
      const seq = perf?.compileStart(needsMountRef.current, needsResetRef.current || needsMountRef.current) ?? 0;

      try {
        const needsMount = needsMountRef.current;
        const needsReset = needsResetRef.current;

        compiledSinceResetRef.current = true;
        const t0 = performance.now();
        const forceFull = forceFullRef.current || !liveRef.current || liveRef.current.broken;
        forceFullRef.current = false;
        const result = await sendToWorker({
          type: "compile",
          version: version,
          projectId,
          needsMount,
          activeFilePath: activeFilePathRef.current,
          activeFileContent: contentRef.current,
          needsReset: needsReset || needsMount,
          forceFull,
          mainFilePath: mainFileRef.current,
          format: 0, // vector
          shareToken: shareToken || undefined,
          templateSlug: templateSlug || undefined,
          ...(perf && { perf: true, seq }),
        });

        lastCompileMsRef.current = performance.now() - t0;

        if (needsMount) needsMountRef.current = false;
        if (needsReset) needsResetRef.current = false;

        if (result.success && result.result) {
          const r = await getRenderer(version);
          const pagesInfo = perf?.begin("tp:pages-info");
          let live: LiveDoc | null = null;
          let fullFailed = false;
          if (result.kind === "full") {
            let next: LiveDoc | null = null;
            try {
              next = await openLiveDoc(r, result.generation ?? 0);
              await next.apply("reset", result.result);
              live = next;
            } catch (e) {
              next?.close();
              fullFailed = true;
              console.warn("Preview update failed (full document):", e);
            }
          } else {
            const cur = liveRef.current;
            if (cur && !cur.broken && cur.generation === result.generation) {
              try {
                await cur.apply("merge", result.result);
                live = cur;
              } catch (e) {
                console.warn("Preview update failed (delta); asking for the whole document:", e);
              }
            }
          }
          if (!aliveRef.current) {
            if (live && live !== liveRef.current) live.close();
            return;
          }
          if (!live) {
            forceFullRef.current = true;
            if (fullFailed && ++fullFailuresRef.current >= 2) {
              const message = "Preview could not be updated: the compiled document could not be loaded";
              perf?.mark("tp:compile-error", { seq, message });
              setError(message);
              return; // no automatic retry; the next keystroke or compile request tries again (full)
            }
            perf?.mark("tp:stale-skip", { seq, reason: "need-full" });
            compileGuardRef.current.pending = true;
            return;
          }
          fullFailuresRef.current = 0;
          trapRecoveriesRef.current = 0;
          const snap = live.snapshot(perf ? perf.artifactId(result.result) : ++localArtifactIds);
          replaceDoc(snap);
          shownRef.current = { artifactId: snap.artifactId, serial: result.jumpSerial ?? 0 };
          if (live !== liveRef.current) replaceLive(live); // closes the previous LiveDoc only now
          perf?.commit({ seq, pagesInfo, artifact: result.result, renderer: r, pages: snap.pages, full: result.kind === "full", doc: snap });
          const newPages = snap.pages;
          setPages((prev) => {
            if (
              prev.length === newPages.length &&
              prev.every((p, i) =>
                p.width === newPages[i].width &&
                p.height === newPages[i].height
              )
            ) {
              return prev;
            }
            return newPages;
          });
          setError(null);
        } else {
          // If the user typed more while compiling, this result is stale.
          if (compileGuardRef.current.pending) {
            perf?.mark("tp:stale-skip", { seq });
            return;
          }
          // Compilation failed — show diagnostics
          const diags = result.diagnostics ?? [];
          if (diags.length > 0) {
            const newDiags: CompilerDiagnostic[] = diags.map(
              (d) => ({
                severity:
                  d.severity === "error"
                    ? ("error" as const)
                    : ("warning" as const),
                message: `${d.path}:${d.range}: ${d.message}`,
                timestamp: Date.now(),
              })
            );
            setDiagnostics((prev) => [...prev.slice(-49), ...newDiags]);
          }

          const errMsg =
            diags
              .filter((d) => d.severity === "error")
              .map((d) => `${d.path}:${d.range}: ${d.message}`)
              .join("\n") || "Compilation failed";
          perf?.mark("tp:compile-error", { seq, message: errMsg });
          setError(errMsg);
        }
      } catch (err) {
        const e = err as { message?: string } | null;
        const message = e?.message || String(e);
        forceFullRef.current = true;
        if (TRAP.test(message)) {
          const action = trapAction(trapRecoveriesRef.current);
          trapRecoveriesRef.current++;
          resetWorker();
          shownRef.current = { artifactId: -1, serial: 0 };
          needsMountRef.current = true;
          needsResetRef.current = true;
          forceFullRef.current = true;
          compiledSinceResetRef.current = false;
          perf?.mark("tp:compiler-trap", { seq, message, recovery: trapRecoveriesRef.current });
          if (action.autoRecompile) {
            compileGuardRef.current.pending = true;
            return;
          }
        }
        if (message === "Compile timed out" || message === "Compiler load timed out") {
          // Kill the stuck worker so the next compile starts fresh
          resetWorker();
          shownRef.current = { artifactId: -1, serial: 0 };
          compiledSinceResetRef.current = false;
          needsMountRef.current = true;
          needsResetRef.current = true;
        }
        if (message !== "Worker reset") {
          perf?.mark("tp:compile-error", { seq, message });
          setError(message);
          setDiagnostics((prev) => [
            ...prev.slice(-49),
            { severity: "error" as const, message, timestamp: Date.now() },
          ]);
        }
      } finally {
        setCompiling(false);
        compileGuardRef.current.busy = false;

        if (compileGuardRef.current.pending) {
          compileGuardRef.current.pending = false;
          setCompileSeq((s) => s + 1);
        }
      }
    }, delay);

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compileSeq]);

  const clearDiagnostics = useCallback(() => setDiagnostics([]), []);

  const jumpFromClick = useCallback(async (page: number, x: number, y: number, artifactId: number): Promise<JumpTarget | null> => {
    try {
      const shown = shownRef.current;
      const serial = artifactId === shown.artifactId ? shown.serial : 0;
      const r = await sendToWorker({ type: "jump-click", page, x, y, serial }, 5000);
      return r.target ?? null;
    } catch {
      return null;
    }
  }, []);

  const unsupportedRef = useRef(false);

  const textAt = useCallback(async (page: number, x: number, y: number, artifactId: number): Promise<TextBox | null> => {
    if (compileGuardRef.current.busy || unsupportedRef.current) return null;
    try {
      const shown = shownRef.current;
      const serial = artifactId === shown.artifactId ? shown.serial : 0;
      const r = await sendToWorker({ type: "text-at", page, x, y, serial }, 2000);
      if (r.unsupported) unsupportedRef.current = true;
      return r.box ?? null;
    } catch {
      return null;
    }
  }, []);

  // At most one jump-cursor request in flight; a newer call replaces any queued one
  // (superseded calls resolve []).
  const cursorFlightRef = useRef<{
    busy: boolean;
    queued: { args: [string, number, string]; resolve: (p: PreviewPosition[]) => void } | null;
  }>({ busy: false, queued: null });

  const locateCursor = useCallback((path: string, offset: number, text: string): Promise<PreviewPosition[]> => {
    const flight = cursorFlightRef.current;
    return new Promise<PreviewPosition[]>((resolve) => {
      const run = async (args: [string, number, string], done: (p: PreviewPosition[]) => void) => {
        flight.busy = true;
        let out: PreviewPosition[];
        try {
          const r = await sendToWorker({ type: "jump-cursor", path: args[0], offset: args[1], text: args[2] }, 5000);
          out = r.positions ?? [];
        } catch {
          out = [];
        }
        done(out);
        const next = flight.queued;
        flight.queued = null;
        if (next) void run(next.args, next.resolve);
        else flight.busy = false;
      };
      if (!flight.busy) {
        void run([path, offset, text], resolve);
      } else {
        flight.queued?.resolve([]);
        flight.queued = { args: [path, offset, text], resolve };
      }
    });
  }, []);

  return {
    error,
    compiling,
    diagnostics,
    clearDiagnostics,
    pages,
    doc,
    triggerCompile,
    jumpFromClick,
    textAt,
    locateCursor,
  };
}

// ---------------------------------------------------------------------------
// PDF export — reuses the worker's already-loaded VFS & compiler state.
// No remount or reset needed — just recompile with format: 1 (PDF).
// `source` names where the files come from, as for compile, so that a worker
// that was reset re-mounts a template or share link from the right URL.
// ---------------------------------------------------------------------------
export async function exportPdf(
  projectId: string,
  mainFile: string,
  filename: string,
  activeFilePath?: string | null,
  activeFileContent?: string | null,
  source?: { shareToken?: string; templateSlug?: string },
) {
  const result = await sendToWorker({
    type: "compile",
    version: TYPST_VERSION.pkg,
    projectId,
    needsMount: false,
    activeFilePath: activeFilePath ?? null,
    activeFileContent: activeFileContent ?? null,
    needsReset: false,
    mainFilePath: mainFile,
    format: 1, // PDF
    shareToken: source?.shareToken || undefined,
    templateSlug: source?.templateSlug || undefined,
  });

  if (!result.success || !result.result) {
    const diags = result.diagnostics ?? [];
    const messages = diags
      .filter((d) => d.severity === "error")
      .map((d) => d.message || String(d))
      .slice(0, 5); // Show at most 5 errors
    const detail = messages.length > 0
      ? messages.join("\n")
      : "Compilation failed with errors";
    throw new Error(detail);
  }

  const blob = new Blob([result.result], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.replace(/\.typ$/, ".pdf");
  a.click();
  URL.revokeObjectURL(url);
}
