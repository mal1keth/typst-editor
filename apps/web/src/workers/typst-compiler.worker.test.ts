import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The real worker behind makePdf; a "PDF" lists the files it was compiled from.
vi.mock("@myriaddreamin/typst.ts", async (original) => ({
  ...(await original<object>()),
  createTypstCompiler: () => {
    const files: Record<string, string> = {};
    return {
      init: async () => {},
      reset: async () => {},
      withIncrementalServer: (use: (server: object) => Promise<void>) => use({ setAttachDebugInfo() {}, reset() {} }),
      addSource: (path: string, text: string) => void (files[path] = text),
      compile: async () => ({ result: new TextEncoder().encode(JSON.stringify(files)) }),
    };
  },
}));

const LOAD_FAILED = "Could not load the project's files. Try again.";
/** Answers files-all; the worker's font requests all fail. */
let server: (signal: AbortSignal) => Promise<Response>;
let makePdf: typeof import("@/hooks/useTypstCompiler").makePdf;
const onOffline = vi.fn();

const unreachable = async () => Promise.reject(new TypeError("Failed to fetch"));
const online = async () =>
  Response.json({ files: ["main.typ", "b.typ"].map((path) => ({ path, content: "loaded", binary: false })) });
/** The files in the PDF made with "typed" in main.typ, or why there is none. */
async function pdf(fallback?: () => void, projectId = "p") {
  const made = makePdf(projectId, "main.typ", "main.typ", "typed", {}, fallback).then(
    async (blob) => JSON.parse(await blob.text()),
    (e: Error) => e.message,
  );
  await vi.advanceTimersByTimeAsync(45_000);
  return made;
}
/** Loads the files as opening the project does: a compile for the preview. */
async function openProject() {
  server = online;
  new Worker("").postMessage({ type: "compile", projectId: "p", needsMount: true, mainFilePath: "main.typ" });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  onOffline.mockClear();
  for (const method of ["error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  const worker = {} as { onmessage?: (e: { data: unknown }) => void };
  const page = { postMessage: (data: unknown) => worker.onmessage?.({ data }) } as unknown as typeof worker;
  vi.stubGlobal("self", Object.assign(page, { location: { origin: "http://localhost" } }));
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    url.endsWith("/files-all") && !init?.signal?.aborted ? server(init!.signal!) : unreachable(),
  );
  vi.stubGlobal("Worker", function () {
    return Object.assign(worker, { postMessage: (data: unknown) => page.onmessage?.({ data }) });
  });
  await import("./typst-compiler.worker");
  ({ makePdf } = await import("@/hooks/useTypstCompiler"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hanging = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
const stalling = async (signal: AbortSignal) =>
  new Response(new ReadableStream({ start: (body) => signal.addEventListener("abort", () => body.error(signal.reason)) }));

it.each([
  ["fails", unreachable],
  ["hangs", hanging],
  ["stalls in the answer", stalling],
])("uses the loaded files when the connection %s, only for a download", async (_, offline) => {
  await openProject();
  server = offline;
  expect(await pdf(onOffline)).toEqual({ "/main.typ": "typed", "/b.typ": "loaded" });
  expect(onOffline).toHaveBeenCalledTimes(1);
  expect(await pdf()).toBe(LOAD_FAILED);
});

it("fails when the server answers with an error", async () => {
  await openProject();
  server = async () => new Response("", { status: 500 });
  expect(await pdf(onOffline)).toBe(LOAD_FAILED);
  expect(onOffline).not.toHaveBeenCalled();
});

it("fails offline when this project's files were never loaded", async () => {
  server = unreachable;
  expect(await pdf(onOffline)).toBe(LOAD_FAILED);
  server = online;
  await pdf(onOffline, "another");
  server = unreachable;
  expect(await pdf(onOffline)).toBe(LOAD_FAILED);
  expect(onOffline).not.toHaveBeenCalled();
});
