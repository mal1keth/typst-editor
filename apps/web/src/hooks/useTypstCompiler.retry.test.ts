// @vitest-environment jsdom
import { act, createElement, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileEntry } from "@/lib/api";

const renderer = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock("@myriaddreamin/typst.ts", () => ({ createTypstRenderer: () => renderer }));
vi.mock("@/lib/render-doc", () => ({
  runOnRenderer: (_: unknown, task: () => unknown) => task(),
  openLiveDoc: async () => ({ apply: async () => {}, snapshot: () => ({ artifactId: 1, pages: [{ width: 1, height: 1 }] }), close() {} }),
}));

/** What each worker does with a compile, in the order they are made; the last one is used for all that follow. */
let workers: ("script fails" | "compiler fails" | "files fail" | "document fails" | "font fails" | "crashes" | "works")[];
let made: { sent: string[]; mounts: boolean[]; mended: (true | undefined)[]; terminated: boolean }[];
let hook: ReturnType<typeof import("./useTypstCompiler").useTypstCompiler>;
let root: Root;
let files: FileEntry[];
let answerAfter: number;
let refresh: () => void;
const contentRef = { current: null };

class FakeWorker {
  onmessage?: (e: { data: object }) => void;
  onerror?: (e: string) => void;
  sent: string[] = [];
  /** Whether each compile asked for the files. */
  mounts: boolean[] = [];
  mended: (true | undefined)[] = [];
  terminated = false;
  plan = workers.length > 1 ? workers.shift()! : workers[0];
  constructor() {
    made.push(this);
    if (this.plan === "script fails") setTimeout(() => this.onerror?.("no script"), 5);
  }
  postMessage({ id, type, needsMount, mended }: { id: number; type: string; needsMount: boolean; mended?: true }) {
    this.sent.push(type);
    if (type !== "compile" || this.plan === "script fails") return;
    this.mounts.push(needsMount);
    this.mended.push(mended);
    const reply = {
      "compiler fails": { type: "error", error: "Importing a module script failed.", notLoaded: "compiler" },
      "files fail": { type: "error", error: "Could not load", notLoaded: "files" },
      "document fails": { type: "compiled", success: false, diagnostics: [{ path: "main.typ", severity: "error", range: "1:1", message: "oops" }] },
      "font fails": { type: "error", error: "Could not load the font", notLoaded: "font" },
      crashes: { type: "error", error: "unreachable" },
      works: { type: "compiled", success: true, result: new Uint8Array(1), kind: "full", generation: 1 },
    }[this.plan];
    if (this.plan !== "compiler fails" && this.plan !== "files fail") this.onmessage?.({ data: { id, type: "started" } });
    if (this.plan === "files fail" || this.plan === "font fails") this.plan = "works";
    setTimeout(() => this.terminated || this.onmessage?.({ data: { id, ...reply } }), answerAfter);
  }
  terminate() {
    this.terminated = true;
  }
}

async function open(...args: [projectLoaded?: boolean, textSettled?: boolean]) {
  const { useTypstCompiler } = await import("./useTypstCompiler");
  const Page = () => ((refresh = useReducer((n: number) => n + 1, 0)[1]), (hook = useTypstCompiler("p", "main.typ", contentRef, files, "main.typ", undefined, undefined, ...args)), null);
  await act(async () => root.render(createElement(Page)));
  await wait(0);
}
/** `ms`, then what follows from it: React renders only between two steps. */
async function wait(ms: number) {
  for (const step of [ms, 1, 1, 30, 1, 1]) await act(async () => void (await vi.advanceTimersByTimeAsync(step)));
}
const state = () => ({ retrying: hook.retrying, error: hook.error, diagnostics: hook.diagnostics.length, pages: hook.pages.length });
const DRAWN = { retrying: false, error: null, diagnostics: 0, pages: 1 };
const RETRYING = { retrying: true, error: null, diagnostics: 0, pages: 0 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Worker", FakeWorker);
  for (const method of ["error", "warn"] as const) vi.spyOn(console, method).mockImplementation(() => {});
  localStorage.clear();
  made = [];
  files = [];
  answerAfter = 0;
  renderer.init.mockReset().mockResolvedValue(undefined);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["script", ["script fails", "script fails", "works"]],
  ["compiler", ["compiler fails", "compiler fails", "works"]],
] as const)("draws the page by itself after the %s failed twice, each time in a new worker", async (_, plan) => {
  workers = [...plan];
  await open();
  expect(state()).toEqual(RETRYING);
  await wait(2000);
  expect(state()).toEqual(RETRYING);
  await wait(4000);
  expect(state()).toEqual(DRAWN);
  expect(made.map((w) => w.terminated)).toEqual(plan.map((what) => what !== "works"));
  await wait(120_000);
  // The second has the editor's text, which may be newer than the files loaded for the first.
  expect(made.at(-1)!.sent.filter((type) => type === "compile")).toHaveLength(2);
});

it("tries again at once when the browser is online again", async () => {
  workers = ["compiler fails", "works"];
  await open();
  await act(async () => void window.dispatchEvent(new Event("online")));
  await wait(0);
  expect(state()).toEqual(DRAWN);
});

it("keeps the worker when only the project's files or the renderer didn't load", async () => {
  workers = ["files fail"];
  renderer.init.mockRejectedValue(new TypeError("Load failed"));
  await open();
  await wait(2000);
  expect(state()).toEqual(RETRYING);
  renderer.init.mockResolvedValue(undefined);
  await wait(4000);
  expect(state()).toEqual(DRAWN);
  expect(made).toHaveLength(1);
});

it("tries again without the files when only a font didn't load, and takes back an error in an earlier text", async () => {
  workers = ["document fails"];
  await open();
  expect(state().error).toContain("oops");
  const [worker] = made as FakeWorker[];
  worker.plan = "font fails";
  files = [{ path: "a.ttf", isDirectory: false, sizeBytes: 1 }];
  await act(async () => refresh());
  await wait(300);
  expect(state()).toMatchObject({ retrying: true, error: null });
  await wait(4000);
  expect(state()).toMatchObject({ retrying: false, error: null, pages: 1 });
  expect(worker.mounts).toEqual([true, true, false]);
  expect(made).toHaveLength(1);
});

it("shows an error in the document and doesn't try again", async () => {
  workers = ["document fails"];
  await open();
  await wait(120_000);
  expect(state()).toEqual({ retrying: false, error: "main.typ:1:1: oops", diagnostics: 1, pages: 0 });
  expect(made[0].sent.filter((type) => type === "compile")).toHaveLength(1);
});

it("compiles again when a font is added, not for another file", async () => {
  workers = ["works"];
  await open();
  const { mounts } = made.at(-1)!;
  const before = mounts.length;
  const add = async (path: string) => {
    files = [...files, { path, isDirectory: false, sizeBytes: 1 }];
    await act(async () => refresh());
    await wait(300);
  };
  await add("b.typ");
  expect(mounts).toHaveLength(before);
  answerAfter = 1000;
  await add("f/My.OTF");
  expect(mounts.slice(before)).toEqual([true]);
  // While the first one is still loading.
  await add("f/Other.OTF");
  await wait(1000);
  await wait(2000);
  expect(mounts.slice(before)).toEqual([true, true]);
});

it("compiles again when a font is deleted after the preview has given up on a crash", async () => {
  workers = ["crashes"];
  await open();
  for (let i = 0; i < 5; i++) await wait(1000);
  expect(state().error).toContain("may have run out of memory");
  workers = ["works"];
  files = [{ path: "good.ttf", isDirectory: false, sizeBytes: 1 }];
  await act(async () => refresh());
  await wait(300);
  expect(state()).toMatchObject({ error: null, pages: 1 });
});

const compiles = () => made.flatMap((w) => w.sent).filter((type) => type === "compile").length;
const MARK = "typst-compiling:project:p";

it("compiles nothing by itself after a compile that ended the tab, until it is asked to", async () => {
  localStorage.setItem(MARK, "1");
  workers = ["works"];
  await open();
  await act(async () => hook.triggerCompile());
  files = [{ path: "a.ttf", isDirectory: false, sizeBytes: 1 }];
  await act(async () => refresh());
  await wait(5000);
  expect([hook.held, compiles()]).toEqual([true, 0]);
  expect(localStorage.getItem(MARK)).toBe("1");
  await act(async () => hook.compileNow());
  await wait(300);
  expect(state()).toEqual(DRAWN);
  expect([hook.held, compiles(), localStorage.length]).toEqual([false, 1, 0]);
  await act(async () => hook.triggerCompile());
  await wait(5000);
  expect(compiles()).toBe(2);
  expect(made.at(-1)!.mended).toEqual([true, undefined]);
});

it.each(["works", "document fails", "font fails", "crashes"] as const)("marks the document while it compiles, and no longer once it %s", async (plan) => {
  workers = [plan, "works"];
  answerAfter = 1000;
  await open();
  await wait(300);
  expect(Object.keys(localStorage)).toEqual([MARK]);
  for (let i = 0; i < 5; i++) await wait(1000);
  expect(localStorage.length).toBe(0);
});

it("takes the mark away when the page is left or the compile takes too long", async () => {
  workers = ["works"];
  answerAfter = 1e9;
  await open();
  await wait(300);
  expect(localStorage.length).toBe(1);
  window.dispatchEvent(new Event("pagehide"));
  expect(localStorage.length).toBe(0);
  await act(async () => hook.triggerCompile());
  await wait(60_000);
  await wait(1000);
  expect(localStorage.length).toBe(1);
  await wait(60_000);
  expect(localStorage.length).toBe(0);
});

it("doesn't wait for another document's mark, nor without storage", async () => {
  for (const key of ["project:other", "share:p", "template:p"]) localStorage.setItem(`typst-compiling:${key}`, "1");
  workers = ["works"];
  await open();
  expect(state()).toEqual(DRAWN);
  expect(localStorage.length).toBe(3);
  await act(async () => root.render(null));
  vi.stubGlobal("localStorage", undefined);
  await open();
  expect(state()).toEqual(DRAWN);
});

it("marks the document for a PDF too, and says what a crash may mean", async () => {
  localStorage.setItem(MARK, "1");
  workers = ["crashes"];
  await open();
  const { makePdf } = await import("./useTypstCompiler");
  answerAfter = 1000;
  const pdf = makePdf("p", "main.typ", null, null, { shareToken: "s" }).catch((e: Error) => e.message);
  expect(localStorage.getItem("typst-compiling:share:s")).toBe("1");
  await wait(1000);
  expect(await pdf).toContain("may have run out of memory");
  expect(Object.keys(localStorage)).toEqual([MARK]);
});

it("stops when the editor closes", async () => {
  workers = ["compiler fails"];
  await open();
  await act(async () => root.render(null));
  await wait(120_000);
  expect(made).toHaveLength(1);
});

it.each([
  ["at once on a fast link", 100, false, 1],
  ["after the open file's text on a slow one", 5000, false, 0],
  ["with the text there on a slow one", 5000, true, 1],
])("loads the compiler %s", async (_, ms, textSettled, count) => {
  workers = ["works"];
  vi.spyOn(performance, "getEntriesByName").mockReturnValue([{ responseStart: 0, responseEnd: ms }] as never);
  await open(true, textSettled);
  expect(made).toHaveLength(count);
  expect(renderer.init).toHaveBeenCalledTimes(count);
});
