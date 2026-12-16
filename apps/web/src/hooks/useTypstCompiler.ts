import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  createTypstRenderer,
  type TypstRenderer,
} from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";
import type { FileEntry } from "@/lib/api";
import { perf } from "@/lib/perf";
import { compileDelay, shouldWaitForTyping } from "@/lib/compile-schedule";
import { openRenderDoc, type RenderDoc } from "@/lib/render-doc";

// Version must match installed @myriaddreamin/typst-ts-* npm packages.
// JS bindings are version-specific — WASM from other versions won't load.
export const TYPST_VERSION = { pkg: "0.7.0-rc2", label: "0.14" } as const;

export interface CompilerDiagnostic {
  severity: "error" | "warning";
  message: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Renderer cache — stays on main thread for canvas rendering
// ---------------------------------------------------------------------------
function wasmUrl(pkg: string, name: string) {
  return `https://cdn.jsdelivr.net/npm/@myriaddreamin/${name}@${pkg}/pkg/${name.replace(/-/g, "_")}_bg.wasm`;
}

const rendererCache = new Map<string, Promise<TypstRenderer>>();

function getRenderer(version: string): Promise<TypstRenderer> {
  const cached = rendererCache.get(version);
  if (cached) return cached;

  const promise = (async () => {
    const init = perf?.begin("tp:renderer-init");
    const renderer = createTypstRenderer();
    await renderer.init({
      getModule: () => wasmUrl(version, "typst-ts-renderer"),
    });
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
}

let workerInstance: Worker | null = null;
const workerPending = new Map<
  number,
  { resolve: (v: WorkerReply) => void; reject: (e: Error) => void }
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
    if (handler) {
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

function sendToWorker(msg: Record<string, unknown>, timeoutMs = 60000): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const id = workerNextId++;
    const timer = setTimeout(() => {
      if (workerPending.has(id)) {
        workerPending.delete(id);
        reject(new Error("Compile timed out"));
      }
    }, timeoutMs);
    workerPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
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
  typingUntilRef?: { current: number },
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
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      docRef.current?.close();
      docRef.current = null;
    };
  }, []);

  const replaceDoc = useCallback((next: RenderDoc | null) => {
    const prev = docRef.current;
    docRef.current = next;
    setDoc(next);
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
  const lastMainThreadMsRef = useRef<number | null>(null);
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
      rendererCache.clear();
      replaceDoc(null);
      compiledSinceResetRef.current = false;
    }
    needsMountRef.current = true;
    needsResetRef.current = true;
    setCompileSeq((s) => s + 1);
  }, [mainFile, replaceDoc]);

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
        const result = await sendToWorker({
          type: "compile",
          version: version,
          projectId,
          needsMount,
          activeFilePath: activeFilePathRef.current,
          activeFileContent: contentRef.current,
          needsReset: needsReset || needsMount,
          mainFilePath: mainFileRef.current,
          format: 0, // vector
          shareToken: shareToken || undefined,
          templateSlug: templateSlug || undefined,
          ...(perf && { perf: true, seq }),
        });

        lastCompileMsRef.current = performance.now() - t0;

        if (needsMount) needsMountRef.current = false;
        if (needsReset) needsResetRef.current = false;

        // If the user typed more while compiling, this result is stale.
        // Skip the expensive main-thread WASM work (page info + render)
        // and let the next compile produce a fresh result.
        if (compileGuardRef.current.pending) {
          perf?.mark("tp:stale-skip", { seq });
          return;
        }

        // Wait for the user to stop typing before doing expensive main-thread
        // WASM work (page info extraction + canvas rendering via state update).
        // This keeps the event loop free while the user is actively typing.
        if (typingUntilRef && shouldWaitForTyping(lastMainThreadMsRef.current)) {
          const typingWait = perf && Date.now() < typingUntilRef.current ? perf.begin("tp:typing-wait") : null;
          while (Date.now() < typingUntilRef.current) {
            await new Promise(r => setTimeout(r, 50));
            // If a new compile was requested while waiting, bail
            if (compileGuardRef.current.pending) {
              perf?.mark("tp:stale-skip", { seq });
              return;
            }
          }
          typingWait?.end({ seq });
        }

        if (result.success && result.result) {
          const r = await getRenderer(version);

          const pagesInfo = perf?.begin("tp:pages-info");
          const tOpen = performance.now();
          const next = await openRenderDoc(r, result.result, perf?.artifactId(result.result));
          lastMainThreadMsRef.current = performance.now() - tOpen;
          if (!aliveRef.current) { next.close(); return; }
          replaceDoc(next);
          perf?.commit({ seq, pagesInfo, artifact: result.result, renderer: r, pages: next.pages });
          const newPages = next.pages;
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
        if (message === "Compile timed out") {
          // Kill the stuck worker so the next compile starts fresh
          resetWorker();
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

  return {
    error,
    compiling,
    diagnostics,
    clearDiagnostics,
    pages,
    doc,
    triggerCompile,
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
