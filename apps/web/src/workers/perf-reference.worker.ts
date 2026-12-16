/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import {
  createTypstCompiler,
  MemoryAccessModel,
  FetchPackageRegistry,
  initOptions,
} from "@myriaddreamin/typst.ts";

// Independent of the app's worker on purpose (see perf-reference.ts).
type ReferenceSource = { projectId: string } | { templateSlug: string } | { shareToken: string };

const COMPILER_URL =
  "https://cdn.jsdelivr.net/npm/@myriaddreamin/typst-ts-web-compiler@0.7.0-rc2/pkg/typst_ts_web_compiler_bg.wasm";

const FONT_FILES = [
  "NotoSans-Regular.ttf",
  "NotoSans-Bold.ttf",
  "NotoSans-Italic.ttf",
  "NotoSans-BoldItalic.ttf",
];

function isFontFile(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  return tag === "\0\x01\0\0" || tag === "true" || tag === "OTTO";
}

async function fetchFonts(): Promise<Uint8Array[]> {
  const faces: Array<Uint8Array | null> = await Promise.all(
    FONT_FILES.map(async (name): Promise<Uint8Array | null> => {
      try {
        const res = await fetch(new URL(`/fonts/typst/${name}`, self.location.origin).href);
        if (!res.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        return isFontFile(bytes) ? bytes : null;
      } catch {
        return null;
      }
    }),
  );
  return faces.filter((f): f is Uint8Array => f !== null);
}

function filesUrl(source: ReferenceSource): string {
  if ("templateSlug" in source) return `/api/templates/${encodeURIComponent(source.templateSlug)}/files-all`;
  if ("shareToken" in source) return `/api/shared/${encodeURIComponent(source.shareToken)}/files-all`;
  return `/api/projects/${encodeURIComponent(source.projectId)}/files-all`;
}

async function base64ToBytes(b64: string): Promise<Uint8Array> {
  const res = await fetch(`data:application/octet-stream;base64,${b64}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function run(source: ReferenceSource, mainFile: string) {
  const res = await fetch(filesUrl(source), { credentials: "include" });
  if (!res.ok) throw new Error(`files-all fetch failed: HTTP ${res.status}`);
  const data = (await res.json()) as { files: Array<{ path: string; content: string; binary: boolean }> };
  const noto = await fetchFonts();

  const accessModel = new MemoryAccessModel();
  const compiler = createTypstCompiler();
  await compiler.init({
    getModule: () => COMPILER_URL,
    beforeBuild: [
      initOptions.withAccessModel(accessModel),
      initOptions.withPackageRegistry(new FetchPackageRegistry(accessModel)),
      initOptions.loadFonts(noto, { assets: ["text"] }),
    ],
  });

  const seen = new Set<string>();
  for (let i = data.files.length - 1; i >= 0; i--) {
    const file = data.files[i];
    const vfsPath = "/" + file.path;
    if (seen.has(vfsPath)) continue;
    seen.add(vfsPath);
    if (file.binary) compiler.mapShadow(vfsPath, await base64ToBytes(file.content));
    else compiler.addSource(vfsPath, file.content);
  }

  const t0 = performance.now();
  const out = await compiler.compile({
    mainFilePath: "/" + mainFile,
    root: "/",
    format: 0,
    diagnostics: "full",
  });
  const compileMs = performance.now() - t0;
  if (!out.result) {
    const error =
      (out.diagnostics ?? [])
        .filter((d) => d.severity === "error")
        .map((d) => `${d.path}:${d.range}: ${d.message}`)
        .join("\n") || "compile failed";
    return { ok: false as const, error };
  }
  const artifact = new Uint8Array(out.result);
  return { ok: true as const, artifact, compileMs };
}

self.onmessage = async (e: MessageEvent<{ source: ReferenceSource; mainFile: string }>) => {
  try {
    const reply = await run(e.data.source, e.data.mainFile);
    if (reply.ok) self.postMessage(reply, [reply.artifact.buffer]);
    else self.postMessage(reply);
  } catch (caught) {
    const err = caught as { message?: string } | null;
    self.postMessage({ ok: false, error: String(err?.message ?? caught) });
  }
};
