import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BinaryFileView } from "./BinaryFileView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
const made: Blob[] = [];
const revoked: string[] = [];
const fetchFile = vi.fn<(url: string) => Promise<Response>>();

const show = (props: Partial<Parameters<typeof BinaryFileView>[0]> = {}) =>
  act(async () =>
    root.render(<BinaryFileView key={props.path} path="figures/a b.PDF" projectId="p1" canDownload onDownload={() => {}} {...props} />),
  );
const button = (text: string) => [...host.querySelectorAll<HTMLElement>("button, a")].find((b) => b.textContent === text);

beforeEach(() => {
  made.length = revoked.length = 0;
  vi.stubGlobal("fetch", fetchFile);
  fetchFile.mockReset().mockImplementation(async () => new Response("<script>alert(1)</script>", { headers: { "Content-Type": "text/html" } }));
  URL.createObjectURL = (blob) => `blob:${made.push(blob as Blob)}`;
  URL.revokeObjectURL = (url) => void revoked.push(url);
  vi.stubGlobal("navigator", { pdfViewerEnabled: true, userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows a PDF as a PDF, whatever the file says it is, and lets go of it when another file is opened", async () => {
  await show();
  expect(fetchFile.mock.calls[0]![0]).toBe("/api/projects/p1/files/figures/a%20b.PDF");
  expect(made.map((b) => b.type)).toEqual(["application/pdf"]);
  expect(host.querySelector("iframe")!.getAttribute("src")).toMatch(/^blob:1#/);
  expect(button("Open")!.getAttribute("href")).toBe("blob:1");
  expect(revoked).toEqual([]);
  await show({ path: "b.pdf" });
  expect(revoked).toEqual(["blob:1"]);
  expect(host.querySelector("iframe")!.getAttribute("src")).toMatch(/^blob:2#/);
  await show({ path: "c.ttf" });
  expect(revoked).toEqual(["blob:1", "blob:2"]);
  expect(host.textContent).toContain("can't be edited here");
});

it("works for share links and templates, without Download", async () => {
  await show({ shareToken: "t/1", canDownload: false });
  await show({ path: "b.pdf", templateSlug: "letter", canDownload: false });
  expect(fetchFile.mock.calls.map(([url]) => url)).toEqual(["/api/shared/t%2F1/files/figures/a%20b.PDF", "/api/templates/letter/files/b.pdf"]);
  expect(button("Download")).toBeUndefined();
  expect(button("Open")).toBeDefined();
});

it.each([
  ["no viewer", { pdfViewerEnabled: false }],
  ["an iPhone", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)" }],
  ["an iPad", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 }],
])("offers Open where the browser can't show a PDF inside a page: %s", async (_, browser) => {
  vi.stubGlobal("navigator", { pdfViewerEnabled: true, userAgent: "", maxTouchPoints: 0, ...browser });
  await show();
  expect(host.querySelector("iframe")).toBeNull();
  expect(button("Open")!.getAttribute("href")).toBe("blob:1");
  expect(button("Download")).toBeDefined();
});

it("says that it is loading, and a load that failed can be tried again", async () => {
  let answer!: (r: Response) => void;
  fetchFile.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  await show();
  expect(host.textContent).toContain("Loading a b.PDF…");
  await act(async () => answer(new Response("no", { status: 500 })));
  expect(host.textContent).toContain("could not be loaded");
  expect(made).toEqual([]);
  await act(async () => button("Try again")!.click());
  expect(host.querySelector("iframe")).not.toBeNull();
});

it("makes no blob for a file that was left while it loaded", async () => {
  let answer!: (r: Response) => void;
  fetchFile.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  await show();
  await show({ path: "c.ttf" });
  await act(async () => answer(new Response("late")));
  expect(made).toEqual([]);
});
