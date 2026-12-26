// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileEntry } from "@/lib/api";
import { FileTree } from "./FileTree";

let root: Root;
let host: HTMLElement;

const files = ["main.typ", "b.typ", "img/a.png", "chapters/one.typ", "chapters/deep/two.typ"].map((path) => ({ path, isDirectory: false }));
const entries = [...files, { path: "chapters", isDirectory: true }, { path: "empty", isDirectory: true }] as FileEntry[];
const on = {
  onSelectFile: vi.fn(), onCreateFile: vi.fn(), onDeleteFile: vi.fn(), onSetMainFile: vi.fn(), onDoubleClickFile: vi.fn(),
  onDownloadFile: vi.fn(), onResetFile: vi.fn(), onMoveFile: vi.fn(), onDuplicateFile: vi.fn(), onUploadFiles: vi.fn(),
};

const render = (props: Partial<ComponentProps<typeof FileTree>> = {}) =>
  act(async () =>
    root.render(<FileTree files={entries} activeFilePath="b.typ" mainFile="main.typ" modifiedFiles={new Set(["b.typ"])} {...on} {...props} />),
  );
/** A row's button by its name, or its drag and menu target with `row`. */
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.querySelector(".truncate")?.textContent === name)!;
const row = (name: string) => button(name).closest<HTMLElement>("[draggable]")!;
const rows = () => [...host.querySelectorAll(".truncate")].map((n) => n.textContent);
const labelled = (label: string) => host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
const eye = (name: string) => host.querySelector(`[aria-label="Set ${name} as main file"]`);
const click = (el: Element) => act(async () => (el as HTMLElement).click());
/** Sends a mouse or drag event; true if the tree took it over from the browser. */
const fire = async (el: Element, type: string, init: object = {}) => {
  const e = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 7, clientY: 9 });
  await act(async () => void el.dispatchEvent(Object.assign(e, init)));
  return e.defaultPrevented;
};
const key = (el: Element, name: string) =>
  act(async () => void el.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true })));
const fill = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
const menu = () => [...host.querySelectorAll<HTMLElement>(".fixed button")];
const openMenu = async (name: string) => {
  await fire(row(name), "contextmenu");
  return menu().map((b) => b.textContent);
};
const pick = async (name: string, item: string) => {
  await openMenu(name);
  await click(menu().find((b) => b.textContent === item)!);
  expect(menu()).toEqual([]);
};
const transfer = (dropped: File[] = []) => ({
  dataTransfer: { types: dropped.length ? ["Files"] : [], files: dropped, setData: vi.fn(), getData: () => "", dropEffect: "", effectAllowed: "" },
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.confirm = vi.fn(() => true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("FileTree", () => {
  it("lists folders that have their own entry first, then files by path, and folds them", async () => {
    await render();
    expect(rows()).toEqual(["chapters", "deep", "two.typ", "one.typ", "empty", "b.typ", "img", "a.png", "main.typ"]);
    expect(row("two.typ").style.paddingLeft).toBe("44px");
    expect(row("chapters").style.paddingLeft).toBe("8px");
    await click(button("chapters"));
    expect(button("chapters").getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toEqual(["chapters", "empty", "b.typ", "img", "a.png", "main.typ"]);
  });

  it("marks the open, the main and the modified file", async () => {
    await render();
    expect(host.querySelectorAll('[aria-current="true"]')).toHaveLength(1);
    expect(button("b.typ").getAttribute("aria-current")).toBe("true");
    expect(button("main.typ").textContent).toBe("main.typ(main file)");
    expect(row("b.typ").textContent).toBe("b.typMModified");
    expect(["main.typ", "b.typ", "a.png"].map((n) => eye(n)?.getAttribute("aria-pressed"))).toEqual(["true", "false", undefined]);
  });

  it("opens a file, sets the main file with the eye and shows a file's history on a double click", async () => {
    await render();
    await click(button("one.typ"));
    expect(on.onSelectFile.mock.calls).toEqual([["chapters/one.typ"]]);
    await click(eye("one.typ")!);
    await click(eye("main.typ")!);
    await fire(eye("one.typ")!, "dblclick");
    expect(on.onSetMainFile.mock.calls).toEqual([["chapters/one.typ"]]);
    expect(on.onSelectFile).toHaveBeenCalledTimes(1);
    await fire(row("one.typ"), "dblclick");
    expect(on.onDoubleClickFile.mock.calls).toEqual([["chapters/one.typ"]]);
  });

  it("offers in the menu what fits the row", async () => {
    await render();
    expect(await openMenu("b.typ")).toEqual(["Show file history", "Download", "Set as main file", "Reset changes", "Rename", "Duplicate", "Delete"]);
    expect(menu()[0]!.parentElement!.style.cssText).toBe("left: 7px; top: 9px;");
    expect(await openMenu("main.typ")).toEqual(["Show file history", "Download", "Rename", "Duplicate", "Delete"]);
    expect(await openMenu("a.png")).toEqual(["Show file history", "Download", "Rename", "Duplicate", "Delete"]);
    expect(await openMenu("chapters")).toEqual(["Rename", "Upload here", "Delete"]);
    await fire(menu()[0]!, "mousedown");
    expect(menu()).toHaveLength(3);
    await fire(document.body, "mousedown");
    expect(menu()).toEqual([]);
  });

  it("runs the menu's actions, and asks before it resets or deletes", async () => {
    await render();
    await pick("b.typ", "Show file history");
    await pick("b.typ", "Download");
    await pick("b.typ", "Set as main file");
    await pick("b.typ", "Duplicate");
    await pick("b.typ", "Reset changes");
    await pick("chapters", "Delete");
    for (const f of [on.onDoubleClickFile, on.onDownloadFile, on.onSetMainFile, on.onDuplicateFile, on.onResetFile])
      expect(f.mock.calls).toEqual([["b.typ"]]);
    expect(on.onDeleteFile.mock.calls).toEqual([["chapters"]]);
    expect(vi.mocked(window.confirm).mock.calls).toEqual([['Reset "b.typ" to last saved version?'], ['Delete "chapters"?']]);
    vi.mocked(window.confirm).mockReturnValue(false);
    await pick("b.typ", "Reset changes");
    await pick("b.typ", "Delete");
    expect(on.onResetFile).toHaveBeenCalledTimes(1);
    expect(on.onDeleteFile).toHaveBeenCalledTimes(1);
  });

  it("only opens files when that is all the visitor may do", async () => {
    await act(async () => root.render(<FileTree files={entries} activeFilePath={null} mainFile="main.typ" onSelectFile={on.onSelectFile} />));
    await click(button("b.typ"));
    expect(on.onSelectFile.mock.calls).toEqual([["b.typ"]]);
    expect(await fire(button("b.typ"), "contextmenu")).toBe(false);
    expect(host.querySelector(".fixed")).toBeNull();
    expect(host.querySelector('[draggable="true"], input, h2 + div > *')).toBeNull();
    expect(button("b.typ").querySelector("span")!.title).toBe("");
  });

  it("renames a file or a folder in its row, unless the name is empty, the same or a path", async () => {
    await render();
    const rename = async (name: string, to: string, end = "Enter") => {
      await pick(name, "Rename");
      const input = labelled(`Rename ${name}`);
      input.value = to;
      await key(input, end);
      expect(labelled(`Rename ${name}`)).toBeNull();
    };
    await pick("one.typ", "Rename");
    const input = labelled("Rename one.typ");
    expect(eye("one.typ")).toBeNull();
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3]);
    expect(input.closest("[draggable]")!.getAttribute("draggable")).toBe("false");
    await key(input, "Escape");
    await rename("one.typ", " uno.typ ");
    await rename("chapters", "parts");
    for (const same of ["b.typ", " ", "x/y.typ"]) await rename("b.typ", same);
    await rename("b.typ", "c.typ", "Escape");
    expect(on.onMoveFile.mock.calls).toEqual([["chapters/one.typ", "chapters/uno.typ"], ["chapters", "parts"]]);
  });

  it("creates files and folders by name", async () => {
    await render();
    await click(labelled("New folder"));
    expect(labelled("New folder").getAttribute("aria-pressed")).toBe("true");
    await fill(labelled("New folder name"), "figures/");
    await key(labelled("New folder name"), "Enter");
    expect(labelled("New folder name")).toBeNull();
    await click(labelled("New file"));
    expect(labelled("New file name").placeholder).toBe("filename.typ");
    await key(labelled("New file name"), "Enter");
    await fill(labelled("New file name"), "x.typ");
    await key(labelled("New file name"), "Enter");
    expect(on.onCreateFile.mock.calls).toEqual([["figures", true], ["x.typ", false]]);
    await click(labelled("New file"));
    await click(labelled("New file"));
    expect(labelled("New file name")).toBeNull();
    await click(labelled("New file"));
    await click(labelled("New folder"));
    await key(labelled("New folder name"), "Escape");
    expect(host.querySelector('input[type="text"]')).toBeNull();
  });

  it("uploads picked files to the top or to a folder", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const open = vi.spyOn(input, "click").mockImplementation(() => {});
    const x = new File(["x"], "x.png");
    const choose = async (chosen: File[]) => {
      Object.defineProperty(input, "files", { value: chosen, configurable: true });
      await act(async () => void input.dispatchEvent(new window.Event("change", { bubbles: true })));
    };
    await click(host.querySelector('[title="Upload files"]')!);
    await choose([x]);
    await pick("img", "Upload here");
    await choose([x]);
    await choose([]);
    expect(open).toHaveBeenCalledTimes(2);
    expect(on.onUploadFiles.mock.calls).toEqual([["", [x]], ["img", [x]]]);
  });

  it("moves a dragged row into a folder, but not into itself or where it already is", async () => {
    await render();
    const top = row("b.typ").parentElement!;
    const marked = (el: Element) => el.className.includes("outline-ink/30") || el.className.includes("bg-ink/[.04]");
    /** Drags a row onto another; the browser only drops where `dragover` was taken. */
    const drag = async (name: string, target: Element, folder = target) => {
      const t = transfer();
      await fire(row(name), "dragstart", t);
      const taken = await fire(target, "dragover", t);
      const shown = marked(folder);
      if (shown && target !== top) expect(t.dataTransfer.dropEffect).toBe("move");
      if (taken) await fire(target, "drop", t);
      await fire(row(name), "dragend", t);
      return shown;
    };
    expect(await drag("b.typ", row("chapters"))).toBe(true);
    expect(await drag("one.typ", row("two.typ"), row("deep"))).toBe(true);
    expect(await drag("one.typ", top)).toBe(true);
    // Refused by the row, these fall through to the list, which is the top folder.
    expect(await drag("chapters", row("deep"))).toBe(false);
    expect(await drag("one.typ", row("chapters"))).toBe(false);
    expect(on.onMoveFile.mock.calls).toEqual([
      ["b.typ", "chapters/b.typ"],
      ["chapters/one.typ", "chapters/deep/one.typ"],
      ["chapters/one.typ", "one.typ"],
    ]);
    expect(marked(top)).toBe(false);
    expect(host.innerHTML).not.toContain("outline-ink/30");
  });

  it("uploads files dropped on a row or beside the rows, and unfolds a folder held over", async () => {
    vi.useFakeTimers();
    await render();
    const x = new File(["x"], "x.png");
    await fire(row("one.typ"), "drop", transfer([x]));
    const over = transfer([x]);
    await click(button("chapters"));
    await fire(row("chapters"), "dragover", over);
    expect(over.dataTransfer.dropEffect).toBe("copy");
    await act(async () => void vi.advanceTimersByTime(599));
    expect(rows()).not.toContain("one.typ");
    await act(async () => void vi.advanceTimersByTime(1));
    expect(rows()).toContain("one.typ");
    const top = row("b.typ").parentElement!;
    await fire(top, "dragover", over);
    expect(top.className).toContain("bg-ink/[.04]");
    await fire(top, "drop", over);
    expect(top.className).not.toContain("bg-ink/[.04]");
    expect(on.onUploadFiles.mock.calls).toEqual([["chapters", [x]], ["", [x]]]);
  });
});
