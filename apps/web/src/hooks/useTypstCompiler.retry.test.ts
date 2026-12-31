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
let workers: ("script fails" | "compiler fails" | "files fail" | "document fails" | "works")[];
let made: { sent: string[]; terminated: boolean }[];
let hook: ReturnType<typeof import("./useTypstCompiler").useTypstCompiler>;
let root: Root;
let files: FileEntry[];
let refresh: () => void;
const contentRef = { current: null };

class FakeWorker {
  onmessage?: (e: { data: object }) => void;
  onerror?: (e: string) => void;
  sent: string[] = [];
  terminated = false;
  plan = workers.length > 1 ? workers.shift()! : workers[0];
  constructor() {
    made.push(this);
    if (this.plan === "script fails") setTimeout(() => this.onerror?.("no script"), 5);
  }
  postMessage({ id, type }: { id: number; type: string }) {
    this.sent.push(type);
    if (type !== "compile" || this.plan === "script fails") return;
    const reply = {
      "compiler fails": { type: "error", error: "Importing a module script failed.", notLoaded: "compiler" },
      "files fail": { type: "error", error: "Could not load", notLoaded: "files" },
      "document fails": { type: "compiled", success: false, diagnostics: [{ path: "main.typ", severity: "error", range: "1:1", message: "oops" }] },
      works: { type: "compiled", success: true, result: new Uint8Array(1), kind: "full", generation: 1 },
    }[this.plan];
    if (this.plan === "files fail") this.plan = "works";
    setTimeout(() => this.terminated || this.onmessage?.({ data: { id, ...reply } }));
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
  made = [];
  files = [];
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
  const compiles = () => made.at(-1)!.sent.filter((type) => type === "compile").length;
  const before = compiles();
  files = [{ path: "b.typ", isDirectory: false, sizeBytes: 1 }];
  await act(async () => refresh());
  await wait(300);
  expect(compiles()).toBe(before);
  files = [...files, { path: "f/My.OTF", isDirectory: false, sizeBytes: 1 }];
  await act(async () => refresh());
  await wait(300);
  expect(compiles()).toBe(before + 1);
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
