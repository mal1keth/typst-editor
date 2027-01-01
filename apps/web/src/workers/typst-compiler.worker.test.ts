import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The real worker behind makePdf; a "PDF" lists the files it was compiled from. A project with fails.typ has none.
vi.mock("@myriaddreamin/typst.ts", async (original) => ({
  ...(await original<object>()),
  createTypstCompiler: () => {
    const files: Record<string, string> = {};
    const compiler = { jump_from_click() {}, clear_jump() {}, evict, add_source() {}, snapshot: () => ({ page_count: () => 1, get_pdf: (...args: unknown[]) => (pdfAskedWith(...args), made()), free: freed }) };
    return {
      compiler,
      init: () => start(),
      reset: async () => {},
      withIncrementalServer: (run: (server: object) => Promise<void>) => run({ setAttachDebugInfo() {}, reset() {} }),
      addSource: (path: string, text: string) => {
        files[path] = text;
        (compiler.add_source as (path: string, text: string) => void)(path, text);
      },
      mapShadow: (path: string, bytes: Uint8Array) => void (files[path] = new TextDecoder().decode(bytes)),
      setFonts: (fonts: { families: string[] }) => void (projectFonts = fonts.families.slice(0, -21)),
      unmapShadow: (path: string) => void delete files[path],
      compile: async () => (compiler.snapshot(), made()),
    };
    function made() {
        if ("/crashes.typ" in files) for (const font of usedFonts) font();
        if ("/crashes.typ" in files) throw new WebAssembly.RuntimeError("Unreachable code should not be executed");
        if ("/badfont.typ" in files) {
          for (const font of usedFonts) font();
          return { diagnostics: [{ path: "", severity: "error", range: "", message: "failed to process font Two (bad table), hints: make sure the font is valid" }] };
        }
        try {
          if ("/noto.typ" in files) usedFonts.at(-4)!();
        } catch {
          // The compiler takes another font.
        }
        return "/fails.typ" in files
          ? { diagnostics: [{ path: "/fails.typ", severity: "error", range: "0:7-0:16", message: NO_FILE }] }
          : { result: new TextEncoder().encode(JSON.stringify(files)) };
    }
  },
}));

const pdfAskedWith = vi.fn();
/** The families the compiler was last given, without the app's 21, which come last; a font file here is the head of one without tables, then the name of its family or "damaged". */
let projectFonts: string[];
let usedFonts: (() => unknown)[] = [];
const FONT_HEAD = "\0".repeat(12);
vi.mock("@typst-editor/typst-ts-web-compiler", () => ({
  default: async () => ({ memory: new WebAssembly.Memory({ initial: 1 }) }),
  get_font_info: (bytes: Uint8Array) => {
    const family = new TextDecoder().decode(bytes.subarray(12));
    return { info: family === "damaged" ? [] : [{ family }], conditions: [family] };
  },
  TypstFontResolverBuilder: class {
    families: string[] = [];
    blobs: (() => unknown)[] = [];
    add_lazy_font = ({ info }: { info: { family: string }[] }, blob: () => unknown) => {
      this.families.push(...info.map((f) => f.family));
      this.blobs.push(blob);
    };
    build = async () => ((usedFonts = this.blobs), { families: this.families, free() {} });
  },
}));

const NO_FILE = vi.hoisted(() => "failed to load file (access denied), hints: cannot read file outside of project root");
/** Starts the compiler. */
let start: () => Promise<void>;
const LOAD_FAILED = "Could not load the project's files. Try again.";
/** Answers the fonts, asked for ahead or by the compiler. */
const fontServer = vi.fn<(name: string) => { status: number; response: ArrayBuffer }>();
/** Answers files-all. */
let server: (signal: AbortSignal, listed: boolean) => Promise<Response>;
/** Answers the file route. */
const fileRoute = vi.fn<(path: string) => Promise<Response>>();
/** The texts of files left with unsaved changes. */
let unsaved: [string, string][];
vi.mock("@/lib/collaboration/registry", () => ({ unsavedTexts: () => unsaved }));
let makePdf: typeof import("@/hooks/useTypstCompiler").makePdf;
const onOffline = vi.fn();
/** Drops the compiler's old results; older compilers don't have it. */
let evict: ((maxAge: number) => void) | undefined;
/** Frees what a compile was made from. */
const freed = vi.fn();

const fontName = (url: string | URL) => String(url).split("/").pop()!;
const offline = () => {
  throw new TypeError("Failed to fetch");
};
const unreachable = async () => Promise.reject(new TypeError("Failed to fetch"));
const answer = (paths: string[], tooLarge: string[] = []) => async () =>
  Response.json({ files: paths.map((path) => ({ path, content: "loaded", binary: false })), tooLarge, maxBinaryBytes: 5 * 2 ** 20 });
const online = answer(["main.typ", "b.typ"]);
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
  start = async () => {};
  evict = undefined;
  freed.mockReset();
  fontServer.mockReset().mockReturnValue({ status: 200, response: new TextEncoder().encode("OTTO").buffer });
  unsaved = [];
  projectFonts = [];
  fileRoute.mockReset();
  for (const method of ["error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  const worker = {} as { onmessage?: (e: { data: unknown }) => void };
  const page = { postMessage: (data: unknown) => worker.onmessage?.({ data }) } as unknown as typeof worker;
  vi.stubGlobal("self", Object.assign(page, { location: { origin: "http://localhost" } }));
  const realFetch = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (String(url).startsWith("data:")) return realFetch(url);
    if (init?.signal?.aborted) return unreachable();
    const [, all, query, file] = /^\/api\/projects\/\w+\/files(?:(-all)(\?binaries=listed)?|\/(.+))$/.exec(String(url)) ?? [];
    return all ? server(init!.signal!, !!query) : file ? fileRoute(file) : Promise.resolve(url).then((u) => {
      const { status, response } = fontServer(fontName(u));
      return new Response(response, { status });
    });
  });
  vi.stubGlobal("XMLHttpRequest", class {
    url = "";
    open = (_: string, url: string) => void (this.url = url);
    send = () => void Object.assign(this, fontServer(fontName(this.url)));
  });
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

it.each([
  ["names the files left out as too large", ["big.png", "b.pdf", "c.ttf"], "failed to load file: it doesn't exist, or is one of those over 5 MB, which are left out: big.png, b.pdf"],
  ["keeps the compiler's words when none was left out", [], NO_FILE],
])("a file that can't be loaded: %s", async (_, tooLarge, message) => {
  server = answer(["fails.typ"], tooLarge);
  const replies = vi.fn();
  const worker = Object.assign(new Worker(""), { onmessage: replies });
  worker.postMessage({ type: "compile", projectId: "p", needsMount: true, mainFilePath: "fails.typ" });
  await vi.advanceTimersByTimeAsync(0);
  expect(replies.mock.lastCall![0].data.diagnostics).toMatchObject([{ path: "/fails.typ", message }]);
  vi.resetModules();
  expect(await pdf()).toBe(`fails.typ, line 1: ${message.replace(", hints: ", ". Hint: ")}`);
});

it("makes a PDF of the whole document without a standard unless it is asked for something else", async () => {
  server = online;
  await pdf();
  expect(pdfAskedWith.mock.lastCall).toEqual([new Uint32Array(), undefined, true]);
  const made = makePdf("p", "main.typ", "main.typ", "typed", {}, undefined, { pages: "2", standard: "a-2u" });
  await expect(made).rejects.toThrow("Write pages between 1 and 1");
  await makePdf("p", "main.typ", "main.typ", "typed", {}, undefined, { pages: "1", standard: "a-2u" });
  expect(pdfAskedWith.mock.lastCall).toEqual([new Uint32Array(), "a-2u", true]);
});

it("forgets the copy of a file that has become too large", async () => {
  await openProject();
  server = answer(["main.typ"], ["b.typ"]);
  expect(await pdf()).toEqual({ "/main.typ": "typed" });
});

it("forgets a file that is gone", async () => {
  await openProject();
  server = answer(["main.typ"]);
  expect(await pdf()).toEqual({ "/main.typ": "typed" });
});

it("asks only for the binary files that are new or changed", async () => {
  const withBinaries = (versions: Record<string, string>) => async (_: AbortSignal, listed: boolean) =>
    Response.json({
      files: Object.entries(versions).map(([path, version]) => ({ path, version, binary: true, ...(!listed && { content: btoa(`${path} ${version}`) }) })),
    });
  server = withBinaries({ "a.png": "1", "b.png": "1", "c.png": "1" });
  new Worker("").postMessage({ type: "compile", projectId: "p", needsMount: true, mainFilePath: "main.typ" });
  await vi.waitFor(() => vi.advanceTimersByTimeAsync(10));
  server = withBinaries({ "a.png": "1", "b.png": "2", "fig s/d.png": "1" });
  fileRoute.mockImplementation(async (path) => new Response(`${path} new`));
  const made = { "/main.typ": "typed", "/a.png": "a.png 1", "/b.png": "b.png new", "/fig s/d.png": "fig%20s/d.png new" };
  expect(await pdf()).toEqual(made);
  expect(await pdf()).toEqual(made);
  expect(fileRoute.mock.calls).toEqual([["b.png"], ["fig%20s/d.png"]]);

  // One arrives and the next doesn't: a second try asks only for that one.
  server = withBinaries({ "a.png": "2", "b.png": "3" });
  fileRoute.mockReset().mockImplementationOnce(async () => new Response("a.png newer")).mockImplementation(unreachable);
  expect(await pdf(onOffline)).toEqual({ ...made, "/a.png": "a.png newer" });
  expect(onOffline).toHaveBeenCalledTimes(1);
  expect(await pdf()).toBe(LOAD_FAILED);
  expect(fileRoute.mock.calls).toEqual([["a.png"], ["b.png"], ["b.png"]]);
});

it("gives the compiler the project's fonts as they are now, for the preview and for a PDF", async () => {
  const withFonts = (fonts: Record<string, string>, tooLarge: string[] = []) => async (_: AbortSignal, listed: boolean) =>
    Response.json({
      files: Object.entries(fonts).map(([path, family]) => ({ path, version: family, binary: true, ...(!listed && { content: btoa(FONT_HEAD + family) }) })),
      tooLarge,
      maxFontBytes: 10 * 2 ** 20,
    });
  const replies = vi.fn();
  const preview = async () => {
    const worker = new Worker("");
    const { onmessage } = worker;
    worker.onmessage = replies;
    replies.mockClear();
    worker.postMessage({ type: "compile", projectId: "p", needsMount: true, mainFilePath: "main.typ" });
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(10);
      expect(replies.mock.lastCall?.[0].data.type).toBe("compiled");
    });
    worker.onmessage = onmessage;
    return replies.mock.lastCall![0].data.fonts;
  };
  server = withFonts({ "a.ttf": "One", "b.OTF": "Two" });
  expect(await preview()).toEqual({ families: ["One", "Two"], problems: [] });
  expect(projectFonts).toEqual(["One", "Two"]);

  // Replaced, then deleted, before a PDF and before a preview.
  server = withFonts({ "a.ttf": "New", "b.OTF": "Two" });
  fileRoute.mockResolvedValue(new Response(`${FONT_HEAD}New`));
  await pdf();
  expect(projectFonts).toEqual(["New", "Two"]);
  expect(fileRoute.mock.calls).toEqual([["a.ttf"]]);
  server = withFonts({ "b.OTF": "Two" });
  await pdf();
  expect(projectFonts).toEqual(["Two"]);
  server = withFonts({ "b.OTF": "Three" });
  expect((await preview()).families).toEqual(["Three"]);
  expect(projectFonts).toEqual(["Three"]);
  // Compiled with a font that can't go into a PDF, then with one that makes the compiler crash.
  const fine = server;
  const also = (path: string): typeof server => async (...args) => {
    const all = await (await fine(...args)).json();
    return Response.json({ ...all, files: [...all.files, { path, content: "", binary: false }] });
  };
  server = also("badfont.typ");
  expect(await pdf()).toBe("failed to process font Two (bad table). A font of the project may be damaged: b.OTF");
  server = also("crashes.typ");
  freed.mockClear();
  expect(await pdf()).toBe("A font of the project may be damaged: b.OTF");
  expect(freed).not.toHaveBeenCalled(); // a crashed compiler can't be called any more
  server = withFonts({ "c.ttf": "damaged" }, ["b.OTF", "big.png"]);
  expect(await preview()).toEqual({
    families: [],
    problems: ["b.OTF is over 10 MB, the limit for fonts, so it is left out.", "c.ttf can't be read as a font. Typst takes TTF, OTF and TTC files."],
  });
  expect(projectFonts).toEqual([]);
});

it("gives the compiler a PDF 2.0 figure as 1.7", async () => {
  server = async () =>
    Response.json({ files: ["%PDF-2.0\n%%EOF", "%PDF-1.4\n%%EOF"].map((pdf, i) => ({ path: `${i}.pdf`, content: btoa(pdf), binary: true })) });
  expect(await pdf()).toEqual({ "/0.pdf": "%PDF-1.7\n%%EOF", "/1.pdf": "%PDF-1.4\n%%EOF", "/main.typ": "typed" });
});

it("takes the text of a file left with unsaved changes, and the open file's own", async () => {
  server = online;
  unsaved = [["b.typ", "left"], ["main.typ", "older"]];
  expect(await pdf()).toEqual({ "/main.typ": "typed", "/b.typ": "left" });
});

it.each([[true, { "/main.typ": "typed", "/b.typ": "left" }], [undefined, { "/main.typ": "loaded", "/b.typ": "left" }]])(
  "takes the open file's text for the first preview after a crash only (%s)",
  async (mended, files) => {
    server = online;
    const worker = new Worker("");
    let result: Uint8Array | undefined;
    worker.onmessage = ({ data }) => (result = data.result ?? result);
    worker.postMessage({ type: "compile", projectId: "p", needsMount: true, mainFilePath: "main.typ", activeFilePath: "main.typ", activeFileContent: "typed", unsaved: [["b.typ", "left"]], mended });
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(new TextDecoder().decode(result))).toEqual(files);
  },
);

it("works with a server that doesn't say what it left out", async () => {
  server = async () => Response.json({ files: [{ path: "main.typ", content: "loaded", binary: false }] });
  expect(await pdf()).toEqual({ "/main.typ": "typed" });
});

it.each([
  ["the compiler", "compiler", () => (start = unreachable)],
  ["a font the document uses", "font", () => ((server = answer(["noto.typ"])), fontServer.mockImplementation(offline))],
  ["a font the document uses, which the server doesn't have,", "font", () => ((server = answer(["noto.typ"])), fontServer.mockReturnValue({ status: 404, response: new ArrayBuffer() }))],
  ["no font the document uses", undefined, () => fontServer.mockImplementation(offline)],
  ["the project's files", "files", () => (server = unreachable)],
  ["the project's files, after they had been,", "files", async () => (await openProject(), (server = unreachable))],
])("says when %s could not be loaded, rather than calling it an error in the document", async (_, notLoaded, fail) => {
  server = online;
  await fail();
  const replies = vi.fn();
  Object.assign(new Worker(""), { onmessage: replies }).postMessage({ type: "compile", projectId: "p", needsMount: true, mainFilePath: "main.typ" });
  await vi.advanceTimersByTimeAsync(5000);
  expect(replies.mock.lastCall![0].data).toMatchObject(notLoaded ? { type: "error", notLoaded } : { success: true });
});

it("loads the fonts a document uses, and those of plain markup once a page is drawn", async () => {
  server = answer(["noto.typ"]);
  const replies = vi.fn();
  const worker = Object.assign(new Worker(""), { onmessage: replies });
  const asked: string[] = [];
  let line = false;
  fontServer.mockImplementation((name) => {
    asked.push(name);
    return line ? { status: 200, response: new TextEncoder().encode("OTTO").buffer } : offline();
  });
  /** The reply to a compile of `text`, the fonts asked for before it, and those after it. */
  const compile = async (text: string) => {
    asked.length = 0;
    let before = 0;
    replies.mockClear().mockImplementation(() => void (before = asked.length));
    worker.postMessage({ type: "compile", projectId: "p", mainFilePath: "noto.typ", activeFilePath: "noto.typ", activeFileContent: text });
    await vi.advanceTimersByTimeAsync(100);
    const { type, notLoaded } = replies.mock.lastCall![0].data;
    return [notLoaded ?? type, asked.slice(0, before), asked.slice(before)];
  };
  const first = ["LibertinusSerif-Regular.otf", "LibertinusSerif-Bold.otf"];
  const noto = ["NotoSans-Regular.ttf"];
  expect(await compile("one")).toEqual(["font", [...first, ...noto], []]);
  // Offline, only another text is compiled again: it may do without the font.
  expect(await compile("one")).toEqual(["font", noto, []]);
  expect(await compile("two")).toEqual(["font", [...noto, ...noto], []]);
  line = true;
  const markup = [/^LibertinusSerif-Italic/, /^LibertinusSerif-BoldItalic/, /^DejaVuSansMono/, /^DejaVuSansMono-Bold/, /^DejaVuSansMono-Oblique/, /^NewCMMath-Book/];
  expect(await compile("two")).toEqual(["compiled", noto, markup.map((name) => expect.stringMatching(name))]);
  expect(await compile("three")).toEqual(["compiled", [], []]);
});

it("stops giving the compiler its fonts anew after fifty texts without a font", async () => {
  server = answer(["noto.typ"]);
  fontServer.mockImplementation(offline);
  const worker = Object.assign(new Worker(""), { onmessage: () => {} });
  let given = 0;
  for (let i = 0; i < 60; i++) {
    const before = usedFonts;
    worker.postMessage({ type: "compile", projectId: "p", mainFilePath: "noto.typ", activeFilePath: "noto.typ", activeFileContent: `${i}` });
    await vi.advanceTimersByTimeAsync(10);
    if (usedFonts !== before) given++;
  }
  expect(given).toBe(51);
});

it.each([
  ["each preview and PDF", [false, true], ["compiled", "free", "evict 30", "compiled", "free"]],
  ["a compile without one of its fonts", [false], ["error", "free", "evict 30"]],
])("frees the compiler's memory after %s, once the answer is sent", async (_, pdfs, expected) => {
  const done: string[] = [];
  evict = (maxAge) => void done.push(`evict ${maxAge}`);
  freed.mockImplementation(() => void done.push("free"));
  server = answer(["noto.typ"]);
  if (expected[0] === "error") fontServer.mockImplementation(offline);
  const worker = Object.assign(new Worker(""), { onmessage: (e: MessageEvent) => e.data.type !== "started" && done.push(e.data.type) });
  for (const pdf of pdfs) worker.postMessage({ type: "compile", projectId: "p", mainFilePath: "noto.typ", pdf });
  await vi.advanceTimersByTimeAsync(5000);
  expect(done).toEqual(expected);
});
