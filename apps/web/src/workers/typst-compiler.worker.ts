/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import {
  createTypstCompiler,
  MemoryAccessModel,
  initOptions,
  type TypstCompiler,
} from "@myriaddreamin/typst.ts";
import { compilerWasmUrl } from "@/lib/typst-wasm";
import { BUNDLED_FONT_FILES, TEXT_FONT_FILES, TEXT_FONT_URLS, bundledFontUrl } from "./textFonts";
import { addAppFonts, fontList, setProjectFonts, usedProjectFonts } from "./projectFonts";
import { isFontPath } from "@/lib/fileKinds";
import { createJumpState, type RawJump } from "./jumpState";
import type { WorkerPerf, WorkerResource } from "@/lib/perf";
import { encodeFilePath } from "@/lib/api";
import { findReferences } from "@/lib/references";
import { FilesPrefetch, filesAllUrl, fetchFilesAll, type FilesAll } from "./filesPrefetch";
import { PackagePrefetcher, PrefetchingPackageRegistry, scanPackageImports } from "./packagePrefetch";

let compiler: TypstCompiler | null = null;
let mounted = false;
/** The files-all URL whose files are in the compiler. */
let loadedUrl = "";
/** The files in the compiler, each with its version if the server gave one. */
let loaded = new Map<string, string | undefined>();
/** The compiler or the project's files could not be downloaded. */
class LoadError extends Error {
  constructor(readonly what: "compiler" | "files", cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
/** What the compiler says, with a hint about a project root, when it was not given a file; it doesn't name the file. */
const NO_FILE = "failed to load file (access denied)";
/** What to say instead when the server left files out as too large ("" if it didn't). */
let leftOut = "";

const filesPrefetch = new FilesPrefetch();
const packages = new PackagePrefetcher();
/** How long a compile waits for prefetched packages before the registry downloads the rest itself. */
const PACKAGE_WAIT_MS = 30_000;
/** How long a PDF waits for the server to start answering, then to finish, before it counts as offline. */
const PDF_ANSWER_MS = 10_000;
const PDF_LOAD_MS = 40_000;

/** Start downloading every @preview package the project's text files import. */
function prefetchPackagesOf(data: FilesAll) {
  packages.prefetch(data.files.flatMap((f) => (f.binary ? [] : scanPackageImports(f.content))));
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

/** TrueType / OpenType signatures: 0x00010000, "true", "OTTO". Guards against
 *  the dev server's SPA fallback answering a missing font with index.html. */
function isFontFile(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  return tag === "\0\x01\0\0" || tag === "true" || tag === "OTTO";
}

async function fetchFont(name: string, url: string): Promise<Uint8Array> {
  const res = await fetch(new URL(url, self.location.origin).href);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!isFontFile(bytes)) throw new Error(`${name}: not a font file`);
  return bytes;
}

/**
 * Fetch the bundled Noto Sans faces. Faces the server doesn't have are left out
 * with one warning, and the compiler still builds with the defaults. Rejects only
 * when the connection fails, as fetchTextFonts does.
 */
async function fetchBundledFonts(): Promise<Uint8Array[]> {
  const results = await Promise.allSettled(
    BUNDLED_FONT_FILES.map((name) => fetchFont(name, bundledFontUrl(name))),
  );
  const fonts: Uint8Array[] = [];
  const failures: string[] = [];
  for (const r of results) {
    if (r.status === "fulfilled") fonts.push(r.value);
    else if (r.reason instanceof TypeError) throw r.reason; // what fetch reports without a connection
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
 * compiler init fails and is tried again later (see useTypstCompiler).
 */
function fetchTextFonts(): Promise<Uint8Array[]> {
  return Promise.all(TEXT_FONT_URLS.map((url, i) => fetchFont(TEXT_FONT_FILES[i], url)));
}

/** beforeBuild step that adds the text fonts fetched by fetchTextFonts. */
function loadTextFonts(fonts: Promise<Uint8Array[]>): initOptions.BeforeBuildFn {
  const step: initOptions.BeforeBuildFn = async (_stage, ctx) => {
    let bytes: Uint8Array[];
    try {
      bytes = await fonts;
    } catch (err) {
      throw new Error(`Default fonts did not load: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    await addAppFonts(ctx.builder, bytes);
  };
  // typst.ts appends its own jsDelivr font loader unless a step carries the markers loadFonts sets.
  return Object.assign(step, { _preloadRemoteFontOptions: { assets: false }, _kind: "fontLoader" });
}

/** beforeBuild step that adds whichever bundled faces arrived. */
function loadBundledFonts(fonts: Promise<Uint8Array[]>): initOptions.BeforeBuildFn {
  return async (_stage, ctx) => {
    const bytes = await fonts;
    if (bytes.length === 0) return;
    try {
      await addAppFonts(ctx.builder, bytes);
    } catch (err) {
      console.warn("Noto Sans could not be added; compiling with the default fonts instead.", err);
    }
  };
}

// Previews compile through one held IncrementalServer, so each compile
// returns a delta instead of the whole artifact. The server is dropped on any
// exception: its state may be inconsistent after a failure, so the next
// compile starts from a fresh server.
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

/** The compiler, created on first use. After a failed start the page replaces the worker. */
async function ensureCompiler(perf: PerfLog | null): Promise<TypstCompiler> {
  if (compiler) return compiler;
  const init = perf?.begin("tp:worker:init");
  const accessModel = new MemoryAccessModel();
  const packageRegistry = new PrefetchingPackageRegistry(accessModel, packages);

  // Font downloads start here, in parallel with the wasm fetch in c.init().
  const textFonts = fetchTextFonts();
  textFonts.catch(() => {}); // reported by loadTextFonts, not as an unhandled rejection
  const bundledFonts = fetchBundledFonts();
  bundledFonts.catch(() => {});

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
}

/** Decode a base64 string to Uint8Array using fetch (much faster than atob loop). */
async function base64ToBytes(b64: string): Promise<Uint8Array> {
  const res = await fetch(`data:application/octet-stream;base64,${b64}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Typst can put a PDF 2.0 figure in the preview but not in a PDF, which is 1.7. Going by the header is all that stops it. */
function readablePdf(bytes: Uint8Array): Uint8Array {
  if (String.fromCharCode(...bytes.subarray(0, 6)) === "%PDF-2") bytes.set([0x31, 0x2e, 0x37], 5);
  return bytes;
}

/** The project's font files that are in the compiler. */
const fontFiles = new Map<string, Uint8Array>();

function putBinary(c: TypstCompiler, path: string, bytes: Uint8Array) {
  c.mapShadow("/" + path, readablePdf(bytes));
  if (isFontPath(path)) fontFiles.set(path, bytes);
}

/** tp:worker:mount detail. textBytes counts UTF-16 units (bytes for ASCII);
 *  binaryBytes is the decoded size, from the base64 length. */
function mountStats(files: FilesAll["files"]) {
  let textBytes = 0;
  let binaryBytes = 0;
  for (const { content = "", binary } of files) {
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
  forPdf = false,
  remount = false,
  onOffline?: () => void,
): Promise<boolean> {
  if (mounted && !remount) return false;
  const mount = perf?.begin("tp:worker:mount");
  const url = filesAllUrl(projectId, shareToken, templateSlug);
  const pre = forPdf ? null : filesPrefetch.take(url);
  let data: FilesAll | null;
  let refused = false;
  if (pre) {
    data = await pre.data;
    if (data) perf?.span("tp:worker:files-fetch", pre.start, pre.end);
  } else {
    const filesFetch = perf?.begin("tp:worker:files-fetch");
    if (forPdf) {
      const stop = new AbortController();
      let timer = setTimeout(() => stop.abort(), PDF_ANSWER_MS);
      const get: typeof fetch = async (input, init) => {
        const res = await fetch(input, { ...init, signal: stop.signal });
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), PDF_LOAD_MS);
        refused = !res.ok;
        return res;
      };
      data = await fetchFilesAll(`${url}?binaries=listed`, get);
      try {
        for (const { path, content, version } of data?.files ?? []) {
          if (content !== undefined || loaded.get(path) === version) continue;
          const res = await get(url.replace(/-all$/, "/") + encodeFilePath(path), { credentials: "include" });
          if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
          // Kept if a later one fails: the next try goes on from here.
          putBinary(c, path, new Uint8Array(await res.arrayBuffer()));
          loaded.set(path, version);
        }
      } catch (e) {
        console.error("Failed to fetch a project file:", e);
        data = null;
      }
      clearTimeout(timer);
    } else {
      data = await fetchFilesAll(url);
    }
    if (data) {
      filesFetch?.end();
      prefetchPackagesOf(data);
    }
  }

  // A PDF is kept or published: better none than one made from old files. The files loaded
  // before stay mounted, for the preview; offline, a download may use them too.
  if (!data && forPdf) {
    if (!onOffline || refused || loadedUrl !== url) throw new Error("Could not load the project's files. Try again.");
    onOffline();
    return false;
  }
  if (!data) throw new LoadError("files", "Could not load the project's files.");
  mounted = false;

  jump.mount(rawCompiler(c));
  const vfsAdd = perf?.begin("tp:worker:vfs-add");
  // One entry per path, the last one (guards against server dupes)
  const files = new Map(data.files.map((f) => [f.path, f]));
  for (const path of loaded.keys()) {
    if (files.has(path)) continue;
    c.unmapShadow("/" + path);
    fontFiles.delete(path);
  }
  for (const { path, content, binary } of files.values()) {
    if (!binary) {
      c.addSource("/" + path, content);
      jump.setSource(path, content);
    } else if (content !== undefined) {
      putBinary(c, path, await base64ToBytes(content));
    }
  }
  loaded = new Map([...files.values()].map((f) => [f.path, f.version]));
  loadedUrl = url;
  const { tooLarge = [], maxBinaryBytes = 0, maxFontBytes = 0 } = data;
  const limit = `${maxBinaryBytes / 2 ** 20} MB`;
  const largeFiles = tooLarge.filter((path) => !isFontPath(path));
  leftOut = largeFiles.length ? `failed to load file: it doesn't exist, or is one of those over ${limit}, which are left out: ${largeFiles.join(", ")}` : "";
  const largeFonts = tooLarge.filter(isFontPath).map((path) => `${path} is over ${maxFontBytes / 2 ** 20} MB, the limit for fonts, so it is left out.`);
  await setProjectFonts(c, fontFiles, largeFonts);
  vfsAdd?.end();
  mount?.end(mountStats(data.files));

  mounted = true;
  return true; // signals "just mounted"
}

// Message handler — processes compile requests sequentially
async function handleMessage(e: MessageEvent) {
  const msg = e.data;
  const perf = msg.perf ? new PerfLog(msg.seq) : null;

  try {
    if (msg.type === "compile") {
      const c = await ensureCompiler(perf).catch((e) => {
        throw new LoadError("compiler", e);
      });
      // Mount files if requested (first compile, or files changed)
      let offline = false;
      const justMounted = await doMount(
        c, msg.projectId, msg.shareToken, msg.templateSlug, perf, msg.pdf, msg.needsMount,
        msg.allowOffline ? () => { offline = true; } : undefined,
      );
      self.postMessage({ id: msg.id, type: "started" });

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
      // typst.ts 0.7.0-rc2 where labels get registered twice. A PDF takes it: the text
      // may not be saved yet, and the reset below clears the labels.
      const typed = new Map<string, string>(msg.unsaved);
      if ((!justMounted || msg.pdf) && msg.activeFilePath && msg.activeFileContent !== null) typed.set(msg.activeFilePath, msg.activeFileContent);
      const addSource = perf?.begin("tp:worker:add-source");
      for (const [path, text] of typed) {
        c.addSource("/" + path, text);
        jump.setSource(path, text);
        if (!loaded.has(path)) loaded.set(path, undefined);
      }
      addSource?.end();

      // Imported packages download in parallel before the compile; anything not
      // prefetched in time is downloaded by the registry as before.
      if (typeof msg.activeFileContent === "string") packages.prefetch(scanPackageImports(msg.activeFileContent));
      if (packages.pending) {
        const wait = perf?.begin("tp:worker:packages");
        await packages.settled(PACKAGE_WAIT_MS);
        wait?.end({ packages: packages.count });
      }

      let inc: typeof incr = null;
      if (msg.pdf) {
        // PDF export: always reset before compiling to avoid false "duplicate label"
        // errors from typst.ts 0.7.0-rc2's addSource state accumulation.
        await c.reset();
      } else {
        inc = await ensureIncr(c);
        if (!inc.fresh && (msg.forceFull || msg.needsReset || justMounted)) {
          inc.srv.reset();
          inc.srv.setAttachDebugInfo(false);
          inc.generation = newGeneration();
          inc.fresh = true;
        }
      }
      const kind = inc && (inc.fresh ? "full" : "delta");

      // Compile — single pass with diagnostics:"full" to avoid the
      // label-leak-across-reset WASM bug that the two-compile pattern triggers.
      const options = { mainFilePath: "/" + msg.mainFilePath, root: "/", diagnostics: "full" as const };
      const compile = perf?.begin("tp:worker:compile");
      const { result: out, diagnostics } = inc
        ? await c.compile({ ...options, incrementalServer: inc.srv })
        : await c.compile({ ...options, format: 1 /* PDF */ });
      compile?.end({
        success: !!out,
        artifactBytes: out?.byteLength ?? 0,
        diagnostics: diagnostics?.length ?? 0,
        ...(kind && { kind }),
      });

      let preview = {};
      if (out && inc) {
        inc.fresh = false;
        preview = { kind, generation: inc.generation, jumpSerial: jump.compileOk() };
      } else if (out) {
        // A PDF compile does not refresh the jump state: if the sources moved on since the
        // preview compile, clicks must do nothing until the next preview compile.
        jump.pdfOk(rawCompiler(c));
      }
      // The buffer is transferred, so a view on a larger one (wasm memory) is copied first.
      const result = out && (out.byteLength === out.buffer.byteLength ? out : new Uint8Array(out));
      self.postMessage(
        {
          id: msg.id,
          type: "compiled",
          success: !!result,
          result,
          diagnostics: result
            ? []
            : (diagnostics ?? []).map((d) => (leftOut && d.message.startsWith(NO_FILE) ? { ...d, message: leftOut } : d)),
          ...preview,
          fonts: fontList(),
          offline,
          ...(perf && { perf: perf.report() }),
        },
        result ? [result.buffer] : [],
      );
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
    } else if (msg.type === "references") {
      const names = [...jump.sources].flatMap(([path, text]) => (path === msg.except ? [] : findReferences(path, text)));
      self.postMessage({ id: msg.id, type: "references", names: [...new Set(names)] });
    } else if (msg.type === "init") {
      await ensureCompiler(perf);
    }
  } catch (caught) {
    dropIncr();
    if (msg.type === "compile") jump.compileFailed(rawCompiler(compiler));
    // WASM exceptions may contain raw Rust Debug output like:
    // [SourceDiagnostic { severity: Error, ... message: "...", ... }]
    // Extract human-readable messages from that format.
    const err = caught as { message?: string } | null;
    let errorMsg = err?.message || String(err);
    const rawMessages = [...errorMsg.matchAll(/message:\s*"((?:[^"\\]|\\.)+)"/g)].map((m) => m[1].replace(/\\(["\\])/g, "$1"));
    if (rawMessages.length > 0) errorMsg = rawMessages.join("\n");
    const fonts = usedProjectFonts();
    // The preview draws many damaged fonts; making a PDF is stricter, and doesn't say which file it was.
    const why = /process font/.test(errorMsg) ? `${errorMsg}. ` : caught instanceof WebAssembly.RuntimeError ? "" : null;
    if (msg.pdf && fonts.length && why !== null) errorMsg = `${why}A font of the project may be damaged: ${fonts.join(", ")}`;
    const notLoaded = caught instanceof LoadError ? caught.what : undefined;
    self.postMessage({ id: msg.id, type: "error", error: errorMsg, notLoaded, ...(perf && { perf: perf.report() }) });
  }
}

// Messages are handled one at a time, in arrival order.
let chain: Promise<void> = Promise.resolve();
self.onmessage = (e: MessageEvent) => {
  const msg = e.data;
  // Record the newest jump ids synchronously so older queued ones are answered without wasm calls.
  if (msg.type === "jump-click") jump.noteClick(msg.id);
  else if (msg.type === "jump-cursor") jump.noteCursor(msg.id);
  else if (msg.type === "text-at") jump.noteTextAt(msg.id);
  else if (msg.type === "compile") {
    jump.noteCompileArrival();
    // The files download starts when the request arrives, while an earlier init message may still be loading the compiler.
    if (msg.needsMount && !msg.pdf) filesPrefetch.start(filesAllUrl(msg.projectId, msg.shareToken, msg.templateSlug), prefetchPackagesOf);
  }
  chain = chain.then(() => handleMessage(e)).catch(() => {});
};
