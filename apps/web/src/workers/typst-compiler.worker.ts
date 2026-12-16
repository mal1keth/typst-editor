/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import {
  createTypstCompiler,
  MemoryAccessModel,
  FetchPackageRegistry,
  initOptions,
  type TypstCompiler,
} from "@myriaddreamin/typst.ts";
import { compilerWasmUrl } from "@/lib/typst-wasm";
import { mapOffset } from "@/lib/textMap";
import type { WorkerPerf, WorkerResource } from "@/lib/perf";

let compiler: TypstCompiler | null = null;
let compilerInit: Promise<TypstCompiler> | null = null;
let currentVersion: string | null = null;
let mounted = false;

// Project text by path (no leading "/"), and the snapshot of it that the last
// successful compile used: jump offsets refer to `compiled`.
const sources = new Map<string, string>();
let compiled = new Map<string, string>();

type RawJump = {
  jump_from_click(page: number, x: number, y: number): unknown;
  jump_from_cursor(path: string, offset: number): unknown;
  clear_jump(): void;
};

/** The raw wasm TypstCompiler behind the typst.ts driver, if it has the jump API. */
function rawCompiler(c: TypstCompiler | null): RawJump | null {
  const raw = (c as unknown as { compiler?: Partial<RawJump> } | null)?.compiler;
  return raw && typeof raw.jump_from_click === "function" ? (raw as RawJump) : null;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function sameSources(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [path, text] of a) if (b.get(path) !== text) return false;
  return true;
}

function clearJump(c: TypstCompiler | null) {
  compiled = new Map();
  try {
    const raw = (c as unknown as { compiler?: Partial<RawJump> } | null)?.compiler;
    raw?.clear_jump?.();
  } catch {
    // jump state is best-effort
  }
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

/** The typst.ts default text fonts (Libertinus Serif, New Computer Modern and
 *  New CM Math, DejaVu Sans Mono): what the compiler loaded before the bundled
 *  fonts were added, so they must keep loading. */
const DEFAULT_FONT_ASSETS: "text"[] = ["text"];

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
 * Start downloading the typst.ts default text fonts now, so they arrive while
 * the wasm module does rather than after it (typst.ts runs font loaders only
 * once the wasm is initialised). The returned fetcher hands the prefetched
 * responses to typst.ts's own loader, so failure handling for the defaults is
 * unchanged.
 */
function prefetchDefaultFonts(): typeof fetch {
  const pending = new Map<string, Promise<Response>>();
  for (const url of initOptions._resolveAssets({ assets: DEFAULT_FONT_ASSETS })) {
    const p = fetch(url);
    p.catch(() => {}); // reported when typst.ts consumes it, not as an unhandled rejection
    pending.set(url, p);
  }
  return (input, init) => {
    const key = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const p = pending.get(key);
    if (p) {
      pending.delete(key);
      return p;
    }
    return fetch(input, init);
  };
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
    const packageRegistry = new FetchPackageRegistry(accessModel);

    // Font downloads start here, in parallel with the wasm fetch in c.init().
    const defaultFontFetcher = prefetchDefaultFonts();
    const bundledFonts = fetchBundledFonts();

    const c = createTypstCompiler();
    await c.init({
      getModule: () => compilerWasmUrl,
      getWrapper: () => import("@typst-editor/typst-ts-web-compiler"),
      beforeBuild: [
        initOptions.withAccessModel(accessModel),
        initOptions.withPackageRegistry(packageRegistry),
        // Naming `assets` here stops typst.ts appending its own default font
        // loader, so the defaults load once, through the prefetcher.
        timedStep(perf, "tp:worker:fonts-default",
          initOptions.loadFonts([], { assets: DEFAULT_FONT_ASSETS, fetcher: defaultFontFetcher })),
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
  const filesFetch = perf?.begin("tp:worker:files-fetch");

  // Fetch all file contents in a single request with retry for transient failures.
  const url = templateSlug
    ? `/api/templates/${encodeURIComponent(templateSlug)}/files-all`
    : shareToken
      ? `/api/shared/${shareToken}/files-all`
      : `/api/projects/${projectId}/files-all`;

  let data: { files: Array<{ path: string; content: string; binary: boolean }> } | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) {
        console.error(`files-all fetch failed (attempt ${attempt + 1}): ${res.status}`);
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        break;
      }
      data = await res.json();
      filesFetch?.end();
      break;
    } catch (e) {
      console.error(`Failed to fetch project files (attempt ${attempt + 1}):`, e);
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  sources.clear();
  clearJump(c);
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
        sources.set(file.path, stripBom(file.content));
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
        sources.set(msg.activeFilePath, stripBom(msg.activeFileContent));
        addSource?.end();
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
          if (!sameSources(sources, compiled)) clearJump(c);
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
          compiled = new Map(sources);
          const out = compileResult.result as Uint8Array;
          const result = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out : new Uint8Array(out);
          self.postMessage(
            { id: msg.id, type: "compiled", success: true, result, kind, generation: inc.generation, diagnostics: [], ...(perf && { perf: perf.report() }) },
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
      let target: unknown = null;
      try {
        const raw = rawCompiler(compiler);
        const r = raw?.jump_from_click(msg.page, msg.x, msg.y) as
          | { kind: string; package?: string | null; path?: string; offset?: number; url?: string; page?: number; x?: number; y?: number }
          | undefined
          | null;
        if (r?.kind === "file" && typeof r.path === "string" && typeof r.offset === "number") {
          const path = r.path.replace(/^\/+/, "");
          const text = compiled.get(path);
          if (r.package == null && text !== undefined) target = { kind: "file", path, offset: r.offset, compiledText: text };
        } else if (r?.kind === "url" && typeof r.url === "string") {
          target = { kind: "url", url: r.url };
        } else if (r?.kind === "position") {
          target = { kind: "position", page: r.page, x: r.x, y: r.y };
        }
      } catch {
        target = null;
      }
      self.postMessage({ id: msg.id, type: "jumped", target });
    } else if (msg.type === "jump-cursor") {
      let positions: unknown[] = [];
      try {
        const raw = rawCompiler(compiler);
        const text = compiled.get(msg.path);
        if (raw && text !== undefined) {
          const o = mapOffset(msg.text, text, msg.offset);
          const r = raw.jump_from_cursor(msg.path, o);
          positions = Array.isArray(r) ? r : [];
        }
      } catch {
        positions = [];
      }
      self.postMessage({ id: msg.id, type: "located", positions });
    } else if (msg.type === "init") {
      await ensureCompiler(msg.version, perf);
    } else if (msg.type === "reset") {
      // Full reset — discard compiler instance
      dropIncr();
      clearJump(compiler);
      compiler = null;
      compilerInit = null;
      currentVersion = null;
      mounted = false;
      self.postMessage({ id: msg.id, type: "reset" });
    }
  } catch (caught) {
    dropIncr();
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
  chain = chain.then(() => handleMessage(e)).catch(() => {});
};
