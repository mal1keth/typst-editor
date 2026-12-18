/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import {
  createTypstCompiler,
  MemoryAccessModel,
  initOptions,
  type TypstCompiler,
} from "@myriaddreamin/typst.ts";
import { compilerWasmUrl } from "@/lib/typst-wasm";
import { TEXT_FONT_FILES, TEXT_FONT_URLS } from "./textFonts";
import { createJumpState, type RawJump } from "./jumpState";
import type { WorkerPerf, WorkerResource } from "@/lib/perf";
import { FilesPrefetch, filesAllUrl, fetchFilesAll, type FilesAll } from "./filesPrefetch";
import { PackagePrefetcher, PrefetchingPackageRegistry, scanPackageImports } from "./packagePrefetch";

let compiler: TypstCompiler | null = null;
let compilerInit: Promise<TypstCompiler> | null = null;
let currentVersion: string | null = null;
let mounted = false;

const filesPrefetch = new FilesPrefetch();
const packages = new PackagePrefetcher();
/** How long a compile waits for prefetched packages before the registry downloads the rest itself. */
const PACKAGE_WAIT_MS = 30_000;

/** Start downloading every @preview package the project's text files import. */
function prefetchPackagesOf(data: FilesAll) {
  packages.prefetch(data.files.filter((f) => !f.binary).flatMap((f) => scanPackageImports(f.content)));
}

const jump = createJumpState();

/** The raw wasm TypstCompiler behind the typst.ts driver, if it has the jump API. */
function rawCompiler(c: TypstCompiler | null): RawJump | null {
  const raw = (c as unknown as { compiler?: Partial<RawJump> } | null)?.compiler;
  return raw && typeof raw.jump_from_click === "function" ? (raw as RawJump) : null;
}

type IncrementalServer = Parameters<Parameters<TypstCompiler["withIncrementalServer"]>[0]>[0];

const GEN_BASE = Math.floor(Math.random() * 1e9);
let genCounter = 0;
let incr: { srv: IncrementalServer; release: () => void; generation: number; fresh: boolean } | null = null;

function newGeneration() {
  return GEN_BASE + ++genCounter;
}

function dropIncr() {
  incr?.release();
  incr = null;
}

// ---------------------------------------------------------------------------
// Benchmark timings (see lib/perf.ts): kept only for a message sent with
// `perf: true`, and returned in its reply. Times are absolute (timeOrigin +
// now) so the main thread can put them on its own timeline.
// ---------------------------------------------------------------------------
const absNow = () => performance.timeOrigin + performance.now();
const absTime = (t: number) => (t ? performance.timeOrigin + t : 0);

class PerfLog {
  readonly received = absNow();
  readonly spans: WorkerPerf["spans"] = [];
  constructor(readonly seq: number) {}

  begin(name: string) {
    const start = absNow();
    return {
      end: (detail?: Record<string, unknown>) => {
        this.spans.push({ name, start, end: absNow(), detail });
      },
    };
  }

  span(name: string, start: number, end: number, detail?: Record<string, unknown>) {
    this.spans.push({ name, start, end, detail });
  }

  /** The reply's `perf` field. Call just before postMessage. */
  report(): WorkerPerf {
    // Resource timings since the previous reply; clearing also keeps the buffer from filling.
    const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    performance.clearResourceTimings();
    return {
      seq: this.seq,
      received: this.received,
      spans: this.spans,
      resources: resources.map((r): WorkerResource => ({
        name: r.name,
        startTime: absTime(r.startTime),
        requestStart: absTime(r.requestStart),
        responseStart: absTime(r.responseStart),
        responseEnd: absTime(r.responseEnd),
        transferSize: r.transferSize,
        encodedBodySize: r.encodedBodySize,
        decodedBodySize: r.decodedBodySize,
        nextHopProtocol: r.nextHopProtocol,
      })),
      posted: absNow(),
    };
  }
}

/** `step` (a typst.ts beforeBuild step), timed as `name` when perf is on. */
function timedStep(perf: PerfLog | null, name: string, step: initOptions.BeforeBuildFn): initOptions.BeforeBuildFn {
  if (!perf) return step;
  const timed: initOptions.BeforeBuildFn = async (stage, ctx) => {
    const span = perf.begin(name);
    await step(stage, ctx);
    span.end();
  };
  // Keep typst.ts's markers (_kind, _preloadRemoteFontOptions): they decide which font loaders it adds.
  return Object.assign(timed, step);
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

/** Noto Sans faces the templates ask for (`#set text(font: "Noto Sans")`),
 *  served from apps/web/public/fonts/typst. Subset, includes ₹. */
const BUNDLED_FONT_FILES = [
  "NotoSans-Regular.ttf",
  "NotoSans-Bold.ttf",
  "NotoSans-Italic.ttf",
  "NotoSans-BoldItalic.ttf",
];

/** TrueType / OpenType signatures: 0x00010000, "true", "OTTO". Guards against
 *  the dev server's SPA fallback answering a missing font with index.html. */
function isFontFile(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  return tag === "\0\x01\0\0" || tag === "true" || tag === "OTTO";
}

/**
 * Fetch the bundled Noto Sans faces. Never rejects: faces that fail are left
 * out with one warning, and the compiler still builds with the defaults.
 */
async function fetchBundledFonts(): Promise<Uint8Array[]> {
  const results = await Promise.allSettled(
    BUNDLED_FONT_FILES.map(async (name) => {
      const res = await fetch(new URL(`/fonts/typst/${name}`, self.location.origin).href);
      if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!isFontFile(bytes)) throw new Error(`${name}: not a font file`);
      return bytes;
    }),
  );
  const fonts: Uint8Array[] = [];
  const failures: string[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") fonts.push(r.value);
    else failures.push(r.reason instanceof Error ? r.reason.message : String(r.reason));
  }
  if (failures.length > 0) {
    console.warn(`Noto Sans did not fully load; compiling with the default fonts instead. ${failures.join("; ")}`);
  }
  return fonts;
}

/**
 * Fetch the typst.ts default text fonts (Libertinus Serif, New Computer Modern,
 * New CM Math, DejaVu Sans Mono) from our own origin (apps/web/src/assets/typst-fonts,
 * content-hashed under /assets/), not jsDelivr. Started early so they arrive
 * while the wasm module does. These fonts are required: any failure rejects, so
 * compiler init fails and is retried on the next compile.
 */
function fetchTextFonts(): Promise<Uint8Array[]> {
  return Promise.all(
    TEXT_FONT_URLS.map(async (url, i) => {
      const name = TEXT_FONT_FILES[i];
      const res = await fetch(new URL(url, self.location.origin).href);
      if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!isFontFile(bytes)) throw new Error(`${name}: not a font file`);
      return bytes;
    }),
  );
}

/** beforeBuild step that adds the text fonts fetched by fetchTextFonts. */
function loadTextFonts(fonts: Promise<Uint8Array[]>): initOptions.BeforeBuildFn {
  const step: initOptions.BeforeBuildFn = async (stage, ctx) => {
    let bytes: Uint8Array[];
    try {
      bytes = await fonts;
    } catch (err) {
      throw new Error(`Default fonts did not load: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    await initOptions.loadFonts(bytes, { assets: false })(stage, ctx);
  };
  // typst.ts appends its own jsDelivr font loader unless a step carries the markers loadFonts sets.
  return Object.assign(step, { _preloadRemoteFontOptions: { assets: false }, _kind: "fontLoader" });
}

/** beforeBuild step that adds whichever bundled faces arrived. */
function loadBundledFonts(fonts: Promise<Uint8Array[]>): initOptions.BeforeBuildFn {
  return async (stage, ctx) => {
    const bytes = await fonts;
    if (bytes.length === 0) return;
    try {
      await initOptions.loadFonts(bytes)(stage, ctx);
    } catch (err) {
      console.warn("Noto Sans could not be added; compiling with the default fonts instead.", err);
    }
  };
}

// Previews compile through one held IncrementalServer, so each compile
// returns a delta instead of the whole artifact. The server is dropped on any
// exception (and whenever the compiler is replaced): its state may be
// inconsistent after a failure, so the next compile starts from a fresh server.
async function ensureIncr(c: TypstCompiler) {
  if (incr) return incr;
  let releaseFn!: () => void;
  const srv = await new Promise<IncrementalServer>((resolve, reject) => {
    let handed = false;
    c.withIncrementalServer(async (s) => {
      handed = true;
      s.setAttachDebugInfo(false);
      resolve(s);
      await new Promise<void>((r) => { releaseFn = r; });
    }).catch((e) => { if (!handed) reject(e); });
  });
  incr = { srv, release: releaseFn, generation: newGeneration(), fresh: true };
  return incr;
}

async function ensureCompiler(version: string, perf: PerfLog | null): Promise<TypstCompiler> {
  if (compiler && currentVersion === version) return compiler;
  if (compilerInit && currentVersion === version) {
    const wait = perf?.begin("tp:worker:init");
    try {
      return await compilerInit;
    } finally {
      wait?.end();
    }
  }
  const init = perf?.begin("tp:worker:init");

  // Version changed or first init — create fresh
  dropIncr();
  compiler = null;
  mounted = false;
  currentVersion = version;

  const initPromise: Promise<TypstCompiler> = (async () => {
    const accessModel = new MemoryAccessModel();
    const packageRegistry = new PrefetchingPackageRegistry(accessModel, packages);

    // Font downloads start here, in parallel with the wasm fetch in c.init().
    const textFonts = fetchTextFonts();
    textFonts.catch(() => {}); // reported by loadTextFonts, not as an unhandled rejection
    const bundledFonts = fetchBundledFonts();

    const c = createTypstCompiler();
    await c.init({
      getModule: () => compilerWasmUrl,
      getWrapper: () => import("@typst-editor/typst-ts-web-compiler"),
      beforeBuild: [
        initOptions.withAccessModel(accessModel),
        initOptions.withPackageRegistry(packageRegistry),
        timedStep(perf, "tp:worker:fonts-default", loadTextFonts(textFonts)),
        timedStep(perf, "tp:worker:fonts-bundled", loadBundledFonts(bundledFonts)),
      ],
    });

    compiler = c;
    init?.end();
    return c;
  })();
  compilerInit = initPromise;
  try {
    return await initPromise;
  } finally {
    if (compilerInit === initPromise) compilerInit = null;
  }
}

/** Decode a base64 string to Uint8Array using fetch (much faster than atob loop). */
async function base64ToBytes(b64: string): Promise<Uint8Array> {
  const res = await fetch(`data:application/octet-stream;base64,${b64}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** tp:worker:mount detail. textBytes counts UTF-16 units (bytes for ASCII);
 *  binaryBytes is the decoded size, from the base64 length. */
function mountStats(files: Array<{ content: string; binary: boolean }>) {
  let textBytes = 0;
  let binaryBytes = 0;
  for (const { content, binary } of files) {
    if (!binary) textBytes += content.length;
    else binaryBytes += (content.length / 4) * 3 - (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0);
  }
  return { files: files.length, textBytes, binaryBytes };
}

async function doMount(
  c: TypstCompiler,
  projectId: string,
  shareToken?: string,
  templateSlug?: string,
  perf?: PerfLog | null,
): Promise<boolean> {
  if (mounted) return false;
  const mount = perf?.begin("tp:worker:mount");
  const url = filesAllUrl(projectId, shareToken, templateSlug);
  const pre = filesPrefetch.take(url);
  let data: FilesAll | null;
  if (pre) {
    data = await pre.data;
    if (data) perf?.span("tp:worker:files-fetch", pre.start, pre.end);
  } else {
    const filesFetch = perf?.begin("tp:worker:files-fetch");
    data = await fetchFilesAll(url);
    if (data) {
      filesFetch?.end();
      prefetchPackagesOf(data);
    }
  }

  jump.mount(rawCompiler(c));
  const vfsAdd = perf?.begin("tp:worker:vfs-add");
  if (data) {
    // Deduplicate paths — last occurrence wins (guards against server dupes)
    const seen = new Set<string>();
    const deduped = [];
    for (let i = data.files.length - 1; i >= 0; i--) {
      const vfsPath = "/" + data.files[i].path;
      if (!seen.has(vfsPath)) {
        seen.add(vfsPath);
        deduped.push(data.files[i]);
      }
    }

    for (const file of deduped) {
      const vfsPath = "/" + file.path;
      if (file.binary) {
        const bytes = await base64ToBytes(file.content);
        c.mapShadow(vfsPath, bytes);
      } else {
        c.addSource(vfsPath, file.content);
        jump.setSource(file.path, file.content);
      }
    }
  }
  vfsAdd?.end();
  mount?.end(mountStats(data?.files ?? []));

  mounted = true;
  return true; // signals "just mounted"
}

// Message handler — processes compile requests sequentially
async function handleMessage(e: MessageEvent) {
  const msg = e.data;
  const perf = msg.perf ? new PerfLog(msg.seq) : null;

  try {
    if (msg.type === "compile") {
      const c = await ensureCompiler(msg.version, perf);
      self.postMessage({ id: msg.id, type: "started" });

      // Mount files if requested (first compile, or files changed)
      if (msg.needsMount) {
        mounted = false;
      }
      const justMounted = await doMount(c, msg.projectId, msg.shareToken, msg.templateSlug, perf);

      // Reset after mount to clear accumulated addSource tracking state.
      // This prevents false "duplicate label" errors from typst.ts 0.7.0-rc2.
      if (msg.needsReset || justMounted) {
        const reset = perf?.begin("tp:worker:reset");
        await c.reset();
        reset?.end();
      }

      // Update active file with latest editor content.
      // Skip if just mounted — the file is already in the VFS from the mount,
      // and double-calling addSource() for the same path triggers a WASM bug in
      // typst.ts 0.7.0-rc2 where labels get registered twice.
      if (!justMounted && msg.activeFilePath && msg.activeFileContent !== null) {
        const addSource = perf?.begin("tp:worker:add-source");
        c.addSource("/" + msg.activeFilePath, msg.activeFileContent);
        jump.setSource(msg.activeFilePath, msg.activeFileContent);
        addSource?.end();
      }

      // Imported packages download in parallel before the compile; anything not
      // prefetched in time is downloaded by the registry as before.
      if (typeof msg.activeFileContent === "string") packages.prefetch(scanPackageImports(msg.activeFileContent));
      if (packages.pending) {
        const wait = perf?.begin("tp:worker:packages");
        await packages.settled(PACKAGE_WAIT_MS);
        wait?.end({ packages: packages.count });
      }

      // Compile — single pass with diagnostics:"full" to avoid the
      // label-leak-across-reset WASM bug that the two-compile pattern triggers.
      const format = msg.format ?? 0;

      // PDF export: always reset before compiling to avoid false "duplicate label"
      // errors from typst.ts 0.7.0-rc2's addSource state accumulation.
      if (format === 1) {
        await c.reset();
      }

      if (format === 1) {
        const compile = perf?.begin("tp:worker:compile");
        const compileResult = await c.compile({
          mainFilePath: "/" + msg.mainFilePath,
          root: "/",
          format,
          diagnostics: "full",
        });
        compile?.end({
          success: !!compileResult.result,
          artifactBytes: compileResult.result?.byteLength ?? 0,
          diagnostics: compileResult.diagnostics?.length ?? 0,
        });

        if (compileResult.result) {
          // A PDF compile does not refresh the jump state: if the sources moved on since the
          // preview compile, clicks must do nothing until the next preview compile.
          jump.pdfOk(rawCompiler(c));
          const result = new Uint8Array(compileResult.result);
          self.postMessage(
            { id: msg.id, type: "compiled", success: true, result, diagnostics: compileResult.diagnostics ?? [], ...(perf && { perf: perf.report() }) },
            [result.buffer]
          );
        } else {
          self.postMessage({
            id: msg.id, type: "compiled", success: false, result: null, diagnostics: compileResult.diagnostics ?? [],
            ...(perf && { perf: perf.report() }),
          });
        }
      } else {
        const inc = await ensureIncr(c);
        if (!inc.fresh && (msg.forceFull || msg.needsReset || justMounted)) {
          inc.srv.reset();
          inc.srv.setAttachDebugInfo(false);
          inc.generation = newGeneration();
          inc.fresh = true;
        }
        const kind = inc.fresh ? "full" : "delta";
        const compile = perf?.begin("tp:worker:compile");
        const compileResult = await c.compile({
          mainFilePath: "/" + msg.mainFilePath,
          root: "/",
          incrementalServer: inc.srv,
          diagnostics: "full",
        });
        compile?.end({
          success: !!compileResult.result,
          artifactBytes: compileResult.result?.byteLength ?? 0,
          diagnostics: compileResult.diagnostics?.length ?? 0,
          kind,
        });

        if (compileResult.result) {
          inc.fresh = false;
          const jumpSerial = jump.compileOk();
          const out = compileResult.result as Uint8Array;
          const result = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out : new Uint8Array(out);
          self.postMessage(
            { id: msg.id, type: "compiled", success: true, result, kind, generation: inc.generation, jumpSerial, diagnostics: [], ...(perf && { perf: perf.report() }) },
            [result.buffer]
          );
        } else {
          self.postMessage({
            id: msg.id, type: "compiled", success: false, result: null, diagnostics: compileResult.diagnostics ?? [],
            generation: inc.generation,
            ...(perf && { perf: perf.report() }),
          });
        }
      }

    } else if (msg.type === "jump-click") {
      const target = jump.click(rawCompiler(compiler), msg.id, msg.serial, msg.page, msg.x, msg.y);
      self.postMessage({ id: msg.id, type: "jumped", target });
    } else if (msg.type === "text-at") {
      const raw = rawCompiler(compiler);
      const box = jump.textAt(raw, msg.id, msg.serial, msg.page, msg.x, msg.y);
      self.postMessage({ id: msg.id, type: "text-box", box, unsupported: !jump.textAtSupported(raw) });
    } else if (msg.type === "jump-cursor") {
      const positions = jump.cursor(rawCompiler(compiler), msg.id, msg.path, msg.offset, msg.text);
      self.postMessage({ id: msg.id, type: "located", positions });
    } else if (msg.type === "init") {
      await ensureCompiler(msg.version, perf);
    } else if (msg.type === "reset") {
      // Full reset — discard compiler instance
      dropIncr();
      jump.reset(rawCompiler(compiler));
      compiler = null;
      compilerInit = null;
      currentVersion = null;
      mounted = false;
      self.postMessage({ id: msg.id, type: "reset" });
    }
  } catch (caught) {
    dropIncr();
    if (msg.type === "compile") jump.compileFailed(rawCompiler(compiler));
    // WASM exceptions may contain raw Rust Debug output like:
    // [SourceDiagnostic { severity: Error, ... message: "...", ... }]
    // Extract human-readable messages from that format.
    const err = caught as { message?: string } | null;
    let errorMsg = err?.message || String(err);
    const rawMessages = [...errorMsg.matchAll(/message:\s*"([^"]+)"/g)].map(m => m[1]);
    if (rawMessages.length > 0) {
      errorMsg = rawMessages.join("\n");
    }
    self.postMessage({ id: msg.id, type: "error", error: errorMsg, ...(perf && { perf: perf.report() }) });
  }
}

// Messages are handled one at a time, in arrival order.
let chain: Promise<void> = Promise.resolve();
self.onmessage = (e: MessageEvent) => {
  // Record the newest jump ids synchronously so older queued ones are answered without wasm calls.
  if (e.data?.type === "jump-click") jump.noteClick(e.data.id);
  else if (e.data?.type === "jump-cursor") jump.noteCursor(e.data.id);
  else if (e.data?.type === "compile") jump.noteCompileArrival();
  else if (e.data?.type === "text-at") jump.noteTextAt(e.data.id);
  // The files download starts when the request arrives, while an earlier init message may still be loading the compiler.
  if (e.data?.type === "compile" && e.data.needsMount) {
    filesPrefetch.start(filesAllUrl(e.data.projectId, e.data.shareToken, e.data.templateSlug), prefetchPackagesOf);
  }
  chain = chain.then(() => handleMessage(e)).catch(() => {});
};
