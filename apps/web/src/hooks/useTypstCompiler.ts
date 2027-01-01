import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  createTypstRenderer,
  type TypstRenderer,
} from "@myriaddreamin/typst.ts";
import * as rendererModule from "@myriaddreamin/typst-ts-renderer";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";
import type { FileEntry } from "@/lib/api";
import { perf } from "@/lib/perf";
import { rendererWasmUrl } from "@/lib/typst-wasm";
import { clearCompileMark, lostWhileCompiling, setCompileMark } from "@/lib/compileMark";
import { compileDelay, trapAction } from "@/lib/compile-schedule";
import { isFontPath } from "@/lib/fileKinds";
import { retryLater } from "@/lib/retryLater";
import { unsavedTexts } from "@/lib/collaboration/registry";
import type { JumpTarget, PreviewPosition, TextBox } from "@/lib/jump";
import type { PdfOptions } from "@/workers/exportPdf";
import { openLiveDoc, runOnRenderer, type LiveDoc, type RenderDoc } from "@/lib/render-doc";

/** The Typst release inside the installed @myriaddreamin/typst.ts packages, as shown to users. */
export const TYPST_VERSION = "0.14";

// A trapped WASM instance cannot be reused, so the worker is replaced.
const TRAP = /unreachable|RuntimeError|memory access out of bounds|panicked|recursive use of an object/i;
const CRASHED = "The compiler crashed. It may have run out of memory. Change the document, then compile again.";

/** The compiler, a font, the renderer or the project's files could not be loaded. Says nothing about the document. */
class LoadError extends Error {
  constructor(message: string, readonly what: "compiler" | "font" | "files" | "renderer") {
    super(message);
  }
}

export interface CompilerDiagnostic {
  severity: "error" | "warning";
  message: string;
  timestamp: number;
}

// The renderer draws on canvases, so it stays on the main thread.
let rendererPromise: Promise<TypstRenderer> | null = null;

function getRenderer(): Promise<TypstRenderer> {
  if (rendererPromise) return rendererPromise;
  const promise = (async () => {
    const init = perf?.begin("tp:renderer-init");
    const renderer = createTypstRenderer();
    // Its script comes with this one: loaded by itself, Safari may remember that it failed until the page is reloaded.
    await runOnRenderer(renderer, () =>
      renderer.init({ getModule: () => rendererWasmUrl, getWrapper: async () => rendererModule }),
    );
    init?.end();
    return renderer;
  })();
  rendererPromise = promise;
  promise.catch(() => {
    if (rendererPromise === promise) rendererPromise = null;
  });
  return promise;
}

// ---------------------------------------------------------------------------
// Web Worker client — compilation runs off the main thread
// ---------------------------------------------------------------------------
/** A compiler diagnostic as typst.ts reports it with `diagnostics: "full"`. */
interface WorkerDiagnostic {
  /** The package the path is in, "" for the project. */
  package?: string;
  path: string;
  severity: string;
  range: string;
  message: string;
}

/** A reply from the compiler worker, minus its request id. */
interface WorkerReply {
  success?: boolean;
  result?: Uint8Array<ArrayBuffer> | null;
  diagnostics?: WorkerDiagnostic[];
  kind?: "full" | "delta";
  generation?: number;
  jumpSerial?: number;
  target?: JumpTarget | null;
  positions?: PreviewPosition[];
  box?: TextBox | null;
  unsupported?: boolean;
  names?: string[];
  offline?: boolean;
  fonts?: ProjectFonts;
}

/** The families in the project's font files, and what to say about the files that can't be used. */
interface ProjectFonts {
  families: string[];
  problems: string[];
}

/** Ids for snapshots when perf is off: unique and increasing across LiveDocs (the preview decides which pages are current by artifactId). */
let localArtifactIds = 0;

let workerInstance: Worker | null = null;
const workerPending = new Map<
  number,
  { resolve: (v: WorkerReply) => void; reject: (e: Error) => void; onStarted: () => void }
>();
let workerNextId = 0;

/** Drops the worker and rejects every request in flight, so callers don't hang forever. */
function dropWorker(reason: Error) {
  workerInstance?.terminate();
  workerInstance = null;
  clearCompileMark();
  for (const { reject } of workerPending.values()) reject(reason);
  workerPending.clear();
}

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
    if (!handler) return;
    if (data.type === "started") return handler.onStarted();
    workerPending.delete(id);
    if (data.type !== "error") handler.resolve(data);
    else handler.reject(data.notLoaded ? new LoadError(data.error, data.notLoaded) : new Error(data.error));
  };

  workerInstance.onerror = (e) => {
    // Its script could not be loaded: this worker will never answer.
    console.error("Compiler worker error:", e);
    dropWorker(new LoadError("Worker error", "compiler"));
  };

  return workerInstance;
}

const INIT_TIMEOUT_MS = 300_000;
const SLOW_SCRIPT_MS = 250;

/** Where a document is opened: the same one behind a share link counts as another. */
const markKey = ({ projectId, shareToken, templateSlug }: Record<string, unknown>) =>
  shareToken ? `share:${shareToken}` : templateSlug ? `template:${templateSlug}` : `project:${projectId}`;

function sendToWorker(msg: Record<string, unknown> & { type: string }, timeoutMs = 60000): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const id = workerNextId++;
    let timer: ReturnType<typeof setTimeout>;
    const giveUpAfter = (ms: number, reason: Error) => {
      timer = setTimeout(() => {
        if (workerPending.delete(id)) reject(reason);
      }, ms);
    };
    // A compile has two phases: downloading the compiler and the project's files gets INIT_TIMEOUT_MS;
    // the compile timeout only starts once the worker reports "started".
    if (msg.type === "compile") giveUpAfter(INIT_TIMEOUT_MS, new LoadError("Compiler load timed out", "compiler"));
    else giveUpAfter(timeoutMs, new Error("Worker request timed out"));
    const answered = () => {
      clearTimeout(timer);
      if (msg.type === "compile") clearCompileMark();
    };
    workerPending.set(id, {
      resolve: (v) => { answered(); resolve(v); },
      reject: (e) => { answered(); reject(e); },
      onStarted: () => {
        setCompileMark(markKey(msg));
        clearTimeout(timer);
        giveUpAfter(timeoutMs, new Error("Compile timed out"));
      },
    });
    getWorker().postMessage({ id, ...msg });
  });
}

export function resetWorker() {
  dropWorker(new Error("Worker reset"));
  workerNextId = 0;
}

/** Whether the page's own script took long to arrive. The compiler and its fonts are some forty times as large. */
function onSlowLink(): boolean {
  const [script] = performance.getEntriesByName(import.meta.url) as PerformanceResourceTiming[];
  return !!script && script.responseEnd - script.responseStart > SLOW_SCRIPT_MS;
}

/** Start the compiler worker's WASM init and the renderer now, in parallel with the project fetch. */
function prewarm() {
  getWorker().postMessage({ id: -1, type: "init" });
  getRenderer().catch(() => {});
}

const diagnosticText = (d: WorkerDiagnostic) => `${d.path}:${d.range}: ${d.message}`;

/** No result is in the preview. */
const NOTHING_SHOWN = { artifactId: -1, serial: 0 };

/** The jump serial of the artifact a page belongs to; 0 (no jump) once another one is shown. */
const jumpSerial = (shown: typeof NOTHING_SHOWN, artifactId: number) =>
  artifactId === shown.artifactId ? shown.serial : 0;

export function useTypstCompiler(
  projectId: string,
  activeFilePath: string | null,
  contentRef: { current: string | null },
  allFiles: FileEntry[],
  mainFilePath?: string,
  shareToken?: string,
  templateSlug?: string,
  projectLoaded: boolean = true,
  /** Nothing is still loading in the editor; matters on a slow link only. */
  textSettled: boolean = true,
) {
  const [error, setError] = useState<string | null>(null);
  const [compiling, setCompiling] = useState(false);
  /** Compiles in a row that failed because something could not be loaded. */
  const [loadFailures, setLoadFailures] = useState(0);
  const [diagnostics, setDiagnostics] = useState<CompilerDiagnostic[]>([]);
  const [pages, setPages] = useState<PageInfo[]>([]);
  const [doc, setDoc] = useState<RenderDoc | null>(null);
  const [fonts, setFonts] = useState<ProjectFonts>({ families: [], problems: [] });
  const liveRef = useRef<LiveDoc | null>(null);
  const forceFullRef = useRef(true);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      liveRef.current?.close();
      liveRef.current = null;
    };
  }, []);

  // Worker jump serial of the result committed to the preview (0: none); clicks send it.
  const shownRef = useRef(NOTHING_SHOWN);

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

  /** The last compile took the tab with it, so this one waits for a click: there has to be time to mend the document. */
  const [held, setHeld] = useState(() => lostWhileCompiling(markKey({ projectId, shareToken, templateSlug })));
  /** Until the first result after that: the server may not have the mended text yet. */
  const mendedRef = useRef(held);
  /** A person's own request, unlike `triggerCompile`. */
  const compileNow = useCallback(() => {
    setHeld(false);
    triggerCompile();
  }, [triggerCompile]);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const needsMountRef = useRef(true);
  const needsResetRef = useRef(true);

  const [slow] = useState(onSlowLink);
  const projectReady = projectLoaded && (textSettled || !slow);
  const projectReadyRef = useRef(projectReady);
  projectReadyRef.current = projectReady;
  const waitingForProjectRef = useRef(false);
  const compiledSinceResetRef = useRef(false);
  const lastCompileMsRef = useRef<number | null>(null);
  const fullFailuresRef = useRef(0);
  const trapRecoveriesRef = useRef(0);
  const mainFileRunsRef = useRef(0);

  /** Replaces the worker; the next compile mounts the files and sends the whole document again. */
  const restartWorker = useCallback(() => {
    resetWorker();
    shownRef.current = NOTHING_SHOWN;
    compiledSinceResetRef.current = false;
    needsMountRef.current = true;
    needsResetRef.current = true;
    forceFullRef.current = true;
  }, []);

  // A failed load is tried again by itself: in Manual mode nothing else compiles.
  useEffect(() => {
    if (!loadFailures) return;
    return retryLater(loadFailures, () => {
      prewarm();
      triggerCompile();
    });
  }, [loadFailures, triggerCompile]);

  const addDiagnostics = useCallback((added: Omit<CompilerDiagnostic, "timestamp">[]) => {
    const timestamp = Date.now();
    setDiagnostics((prev) => [...prev.slice(-49), ...added.map((d) => ({ ...d, timestamp }))]);
  }, []);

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

  // A font that is added, replaced or removed shows at once, in Manual mode and after a crash too.
  const fontFiles = allFiles.filter((f) => isFontPath(f.path)).map((f) => `${f.path}:${f.sizeBytes}`).join("\n");
  useEffect(() => {
    if (mainFileRunsRef.current > 0) triggerCompile(); // the first compile is asked for below
  }, [fontFiles, triggerCompile]);

  // Recompile when mainFile changes; fully reset compiler + renderer
  useEffect(() => {
    const first = mainFileRunsRef.current++ === 0;
    if (first || compiledSinceResetRef.current) {
      restartWorker();
      rendererPromise = null;
      setDoc(null);
      replaceLive(null);
    }
    needsMountRef.current = true;
    needsResetRef.current = true;
    setCompileSeq((s) => s + 1);
  }, [mainFile, restartWorker, replaceLive]);

  // Start compiler + renderer initialisation at mount, before the project is known; on a slow link once
  // the project and the open file are there, which would otherwise wait behind them
  const mayLoad = !slow || projectReady;
  useEffect(() => {
    if (mayLoad) prewarm();
  }, [mayLoad]);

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
    if (compileSeq === 0 || held) return;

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

      const needsMount = needsMountRef.current;
      try {
        // Cleared now, not when the answer comes: files may change in between.
        needsMountRef.current = false;
        const needsReset = needsResetRef.current;

        compiledSinceResetRef.current = true;
        const t0 = performance.now();
        const forceFull = forceFullRef.current || !liveRef.current || liveRef.current.broken;
        forceFullRef.current = false;
        const result = await sendToWorker({
          type: "compile",
          projectId,
          needsMount,
          activeFilePath: activeFilePathRef.current,
          activeFileContent: contentRef.current,
          needsReset: needsReset || needsMount,
          forceFull,
          mainFilePath: mainFileRef.current,
          shareToken,
          templateSlug,
          ...(mendedRef.current && { mended: true, unsaved: unsavedTexts(projectId) }),
          ...(perf && { perf: true, seq }),
        });

        lastCompileMsRef.current = performance.now() - t0;
        mendedRef.current = false;
        const { fonts: found } = result;
        if (found) setFonts((prev) => (JSON.stringify(prev) === JSON.stringify(found) ? prev : found));

        const allLoaded = () => {
          setLoadFailures(0);
          // Files loaded at last don't have what was typed meanwhile: compile once more, with the editor's text.
          if (needsMount && loadFailures > 0) compileGuardRef.current.pending = true;
        };
        if (needsReset) needsResetRef.current = false;

        if (result.success && result.result) {
          const r = await getRenderer().catch((e) => {
            throw new LoadError(`Preview renderer: ${e}`, "renderer");
          });
          allLoaded();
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
          setDoc(snap);
          shownRef.current = { artifactId: snap.artifactId, serial: result.jumpSerial ?? 0 };
          if (live !== liveRef.current) replaceLive(live); // closes the previous LiveDoc only now
          perf?.commit({ seq, pagesInfo, artifact: result.result, renderer: r, pages: snap.pages, full: result.kind === "full", doc: snap });
          const newPages = snap.pages;
          setPages((prev) => {
            const unchanged =
              prev.length === newPages.length &&
              prev.every((p, i) => p.width === newPages[i].width && p.height === newPages[i].height);
            return unchanged ? prev : newPages;
          });
          setError(null);
        } else {
          allLoaded();
          // If the user typed more while compiling, this result is stale.
          if (compileGuardRef.current.pending) {
            perf?.mark("tp:stale-skip", { seq });
            return;
          }
          const diags = (result.diagnostics ?? []).map((d) => ({
            severity: d.severity === "error" ? ("error" as const) : ("warning" as const),
            message: diagnosticText(d),
          }));
          if (diags.length > 0) addDiagnostics(diags);
          const errMsg =
            diags.filter((d) => d.severity === "error").map((d) => d.message).join("\n") || "Compilation failed";
          perf?.mark("tp:compile-error", { seq, message: errMsg });
          setError(errMsg);
        }
      } catch (err) {
        // Without a font or the renderer, the worker does have the files.
        if (needsMount && !(err instanceof LoadError && ["font", "renderer"].includes(err.what))) needsMountRef.current = true;
        const e = err as { message?: string } | null;
        let message = e?.message || String(e);
        forceFullRef.current = true;
        if (TRAP.test(message)) {
          const action = trapAction(trapRecoveriesRef.current);
          trapRecoveriesRef.current++;
          restartWorker();
          perf?.mark("tp:compiler-trap", { seq, message, recovery: trapRecoveriesRef.current });
          if (action.autoRecompile) {
            compileGuardRef.current.pending = true;
            return;
          }
          console.error("The compiler crashed:", message);
          message = CRASHED;
        }
        if (err instanceof LoadError) {
          console.warn("Preview not loaded, trying again later:", message);
          if (err.what === "compiler") restartWorker();
          setError(null); // it was about an earlier text
          setLoadFailures((n) => n + 1);
          return;
        }
        if (message === "Compile timed out") restartWorker();
        if (message !== "Worker reset") {
          perf?.mark("tp:compile-error", { seq, message });
          setError(message);
          addDiagnostics([{ severity: "error", message }]);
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
      const r = await sendToWorker({ type: "jump-click", page, x, y, serial: jumpSerial(shownRef.current, artifactId) }, 5000);
      return r.target ?? null;
    } catch {
      return null;
    }
  }, []);

  const unsupportedRef = useRef(false);

  const textAt = useCallback(async (page: number, x: number, y: number, artifactId: number): Promise<TextBox | null> => {
    if (compileGuardRef.current.busy || unsupportedRef.current) return null;
    try {
      const r = await sendToWorker({ type: "text-at", page, x, y, serial: jumpSerial(shownRef.current, artifactId) }, 2000);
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

  /** The labels and bibliography entries in the project's files other than the open one. */
  const otherReferences = useCallback(
    () => sendToWorker({ type: "references", except: activeFilePathRef.current }, 5000).then((r) => r.names ?? [], () => []),
    [],
  );

  return {
    otherReferences,
    fonts,
    error,
    compiling: compiling || !projectReady,
    retrying: loadFailures > 0,
    diagnostics,
    clearDiagnostics,
    pages,
    doc,
    triggerCompile,
    held,
    compileNow,
    jumpFromClick,
    textAt,
    locateCursor,
  };
}

/** "main.typ, line 3: what is wrong. Hint: what to do about it" */
function errorText({ package: pkg = "", path, range, message }: WorkerDiagnostic): string {
  const file = (pkg + path).replace(/^\//, "");
  const place = file && `${file}${range && `, line ${parseInt(range) + 1}`}: `;
  return place + message.replace(", hints: ", ". Hint: ");
}

/**
 * The document as a PDF. The worker asks the server for the project's files again, since its copies of files that
 * aren't open may be old; one just left whose edits the server may not have yet is taken as it was left.
 * `source` names where the files come from, as for compile.
 * With `onOffline`, a server that can't be reached doesn't fail it: the loaded copies are used, and
 * `onOffline` is called.
 */
export async function makePdf(
  projectId: string,
  mainFile: string,
  activeFilePath: string | null,
  activeFileContent: string | null,
  source: { shareToken?: string; templateSlug?: string },
  onOffline?: () => void,
  pdfOptions?: PdfOptions,
): Promise<Blob> {
  const result = await sendToWorker({
    type: "compile",
    pdf: true,
    pdfOptions,
    // A template's page gets no live updates: its PDF has the files it was opened with, as shown.
    needsMount: !source.templateSlug,
    projectId,
    activeFilePath,
    activeFileContent,
    unsaved: unsavedTexts(projectId),
    mainFilePath: mainFile,
    allowOffline: !!onOffline,
    ...source,
  }).catch((e: Error) => {
    throw TRAP.test(e.message) ? new Error(CRASHED) : e;
  });

  if (!result.success || !result.result) {
    const messages = (result.diagnostics ?? []).filter((d) => d.severity === "error").map(errorText);
    if (messages.length > 5) messages.splice(5, Infinity, `and ${messages.length - 5} more`);
    throw new Error(messages.join("\n") || "Compilation failed with errors");
  }

  if (result.offline) onOffline?.();
  return new Blob([result.result], { type: "application/pdf" });
}
