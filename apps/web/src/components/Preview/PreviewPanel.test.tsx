// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreviewPanel, type PreviewView } from "./PreviewPanel";

let resize: (width: number) => void;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("ResizeObserver", class {
    constructor(report: (entries: object[]) => void) {
      resize = (width) => act(() => report([{ contentRect: { width } }]));
    }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps its zoom and its place when it moves to another window or gets another width", async () => {
  const view = { current: { zoom: 1 } as PreviewView };
  const pages = [1, 2, 3].map(() => ({ width: 100, height: 150 })) as never;
  const open = async (width: number) => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () =>
      root.render(<PreviewPanel view={view} error={null} compiling={false} retrying={false} pages={pages} doc={null} reveal={null} />),
    );
    resize(width + 48);
    const scroller = host.querySelector<HTMLElement>("[tabindex]")!;
    const zoomIn = host.querySelector<HTMLElement>('[aria-label="Zoom in"]')!;
    return { scroller, zoomIn, close: () => act(async () => root.unmount()) };
  };
  const gap = 16;

  const pane = await open(400);
  expect(pane.scroller.scrollTop).toBe(0);
  act(() => pane.zoomIn.click());
  // Page 2 is 600 px tall at zoom 1; a quarter of it is above the view.
  pane.scroller.scrollTop = (600 + gap + 150) * 1.1;
  act(() => void pane.scroller.dispatchEvent(new Event("scroll")));
  await pane.close();

  const popup = await open(800);
  expect(view.current.zoom).toBe(1.1);
  expect(popup.scroller.scrollTop).toBeCloseTo((1200 + gap + 300) * 1.1);
  resize(200 + 48);
  expect(popup.scroller.scrollTop).toBeCloseTo((300 + gap + 75) * 1.1);
  await popup.close();
});

it("says why there is no preview, with a button, when it waits to be asked for", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const compile = vi.fn();
  const show = (onCompile?: () => void) =>
    act(async () => root.render(<PreviewPanel view={{ current: { zoom: 1 } }} error={null} compiling={false} retrying={false} pages={[]} doc={null} onCompile={onCompile} />));
  await show(compile);
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toContain("used up this device's memory");
  act(() => status.querySelector("button")!.click());
  expect(compile).toHaveBeenCalledTimes(1);
  await show();
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Start typing to see preview");
  await act(async () => root.unmount());
});
