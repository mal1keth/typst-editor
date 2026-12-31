import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PagedList } from "./PagedList";

let root: Root;
let host: HTMLElement;
const onPick = vi.fn();
const load = vi.fn<(page: number) => Promise<string[]>>();
const rows = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
const list = () => host.querySelector("input")!.nextElementSibling!;
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const show = async () => {
  await act(async () => root.render(<PagedList what="things" load={load} name={(s) => s} onPick={onPick} />));
  await settle();
};
const search = (value: string) =>
  act(async () => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
/** jsdom has no layout: each row is 40 px high, in a list of 400. */
const layOut = () => {
  Object.defineProperty(list(), "clientHeight", { value: 400 });
  Object.defineProperty(list(), "scrollHeight", { get: () => 40 * list().children.length });
};
const paged = (names: string[]) => load.mockImplementation(async (page) => names.slice(100 * (page - 1), 100 * page));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("PagedList", () => {
  it.each([[0, 1], [1, 2], [51, 2], [100, 2], [250, 4]])("shows all of %i after %i requests", async (count, pages) => {
    paged(Array.from({ length: count }, (_, i) => `o/r${i}`));
    await show();
    expect(rows()).toHaveLength(count);
    expect(load).toHaveBeenCalledTimes(pages);
    expect(host.textContent!.includes("No things found.")).toBe(count === 0);
    expect(host.textContent).not.toContain("Loading");
  });

  it("loads the next page near the end, and the rest when a search leaves the list short", async () => {
    const names = Array.from({ length: 3000 }, (_, i) => `o/r${i}`);
    names[2950] = "Größe/feature/Übung";
    paged(names);
    let first!: (page: string[]) => void;
    load.mockReturnValueOnce(new Promise((resolve) => (first = resolve)));
    await show();
    layOut();
    await act(async () => first(names.slice(0, 100)));
    expect(rows()).toHaveLength(100);
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      list().scrollTop = 40 * 95;
      list().dispatchEvent(new window.Event("scroll"));
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(200);

    await search("übung");
    await settle();
    expect(rows()).toEqual(["Größe/feature/Übung"]);
    expect(load).toHaveBeenCalledTimes(31);
    await search("r29");
    expect(load).toHaveBeenCalledTimes(31);
    await search("übung");
    await act(async () => host.querySelector("button")!.click());
    expect(onPick).toHaveBeenCalledWith("Größe/feature/Übung");
  });

  it("loads more when the window grows, and nothing while it is hidden", async () => {
    paged(Array.from({ length: 300 }, (_, i) => `o/r${i}`));
    const render = (hidden: boolean) =>
      act(async () => root.render(<PagedList what="things" load={load} name={(s) => s} onPick={onPick} hidden={hidden} />));
    await render(true);
    layOut();
    expect(load).not.toHaveBeenCalled();
    await render(false);
    expect(load).toHaveBeenCalledTimes(1);
    Object.defineProperty(list(), "scrollTop", { value: 3900 });
    await act(async () => void window.dispatchEvent(new window.Event("resize")));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps what it has after a failure, tries again when asked, and shows nothing twice", async () => {
    const page = Array.from({ length: 100 }, (_, i) => `o/r${i}`);
    load
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(new Error("Limit used up"))
      .mockResolvedValueOnce(["o/r99", "o/last"])
      .mockResolvedValueOnce([]);
    await show();
    expect(host.textContent).toContain("Limit used up");
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => [...host.querySelectorAll("button")].at(-1)!.click());
    await settle();
    expect(load.mock.calls.map((c) => c[0])).toEqual([1, 2, 2, 3]);
    expect(rows()).toEqual([...page, "o/last"]);
  });
});
