import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { EditorState, EditorSelection, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { formatKeymap } from "@/components/Editor/formatKeymap";
import {
  filePaneAriaKeyShortcuts,
  filePaneShortcutLabel,
  installFilePaneShortcut,
  isFilePaneShortcut,
  readFilePaneCollapsed,
  writeFilePaneCollapsed,
} from "./filePane";

// Real bubbling keydowns on real targets, with the shortcut installed on the
// window the way EditorLayout installs it. The editor is built the way
// EditorPanel builds it (editorExtensions + Prec.high(formatKeymap)). Under
// jsdom navigator.platform is not Mac, so CodeMirror reads Mod as Ctrl.

let toggle: Mock<() => void>;
let remove: (() => void) | null = null;
const views: EditorView[] = [];

function install(isMac = false) {
  remove?.();
  remove = installFilePaneShortcut(window, toggle, isMac);
}

beforeEach(() => {
  toggle = vi.fn<() => void>();
  install();
});
afterEach(() => {
  remove?.();
  remove = null;
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
});

function editor(doc: string) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [...editorExtensions({ readOnly: false }), Prec.high(keymap.of(formatKeymap))],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function press(target: EventTarget, key: string, mods: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
  target.dispatchEvent(event);
  return event;
}

function field<K extends "input" | "textarea">(tag: K) {
  const el = document.createElement(tag);
  document.body.append(el);
  el.focus();
  return el;
}

const ctrl = { ctrlKey: true, code: "Backslash" };
const meta = { metaKey: true, code: "Backslash" };
const BS = "\\";

describe("Ctrl+\\ toggles the file pane anywhere", () => {
  it("on the page", () => {
    const event = press(document.body, BS, ctrl);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("inside the code editor, leaving the text alone", () => {
    const view = editor("hello world");
    const event = press(view.contentDOM, BS, ctrl);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("hello world");
  });

  it.each(["input", "textarea"] as const)("in an <%s>", (tag) => {
    const event = press(field(tag), BS, ctrl);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("by the physical Backslash key when the layout types another character", () => {
    press(document.body, "#", ctrl);
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});

describe("presses with no keyup between them", () => {
  beforeEach(() => install(true));

  it.each(["page", "editor"] as const)("each toggle once, repeats skipped (%s)", (where) => {
    const target = where === "page" ? document.body : editor("hello").contentDOM;
    press(target, BS, meta);
    press(target, BS, meta);
    expect(toggle).toHaveBeenCalledTimes(2);
    press(target, BS, { ...meta, repeat: true });
    expect(toggle).toHaveBeenCalledTimes(2);
    press(target, BS, meta);
    expect(toggle).toHaveBeenCalledTimes(3);
  });
});

describe("other keys do not toggle", () => {
  it("Ctrl+B inside the editor still makes the selection bold", () => {
    const view = editor("hello world");
    view.dispatch({ selection: EditorSelection.single(6, 11) });
    const event = press(view.contentDOM, "b", { ctrlKey: true });
    // The keydown reached CodeMirror's own handler: it ran Bold and cancelled the event.
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("hello *world*");
    expect(toggle).not.toHaveBeenCalled();
  });

  it("Ctrl+B on the page", () => {
    const event = press(document.body, "b", { ctrlKey: true });
    expect(toggle).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("Ctrl+S and Ctrl+Shift+S (left to the browser)", () => {
    const view = editor("hello world");
    for (const target of [document.body, view.contentDOM, field("input")]) {
      expect(press(target, "s", { ctrlKey: true }).defaultPrevented).toBe(false);
      press(target, "S", { ctrlKey: true, shiftKey: true });
    }
    expect(toggle).not.toHaveBeenCalled();
  });

  it("Ctrl+\\ with Shift or Alt", () => {
    press(document.body, BS, { ...ctrl, shiftKey: true });
    press(document.body, BS, { ...ctrl, altKey: true });
    expect(toggle).not.toHaveBeenCalled();
  });

  it("Shift+Ctrl+\\ still jumps to the matching bracket in the editor", () => {
    const view = editor("(a)");
    view.dispatch({ selection: EditorSelection.single(0) });
    press(view.contentDOM, BS, { ...ctrl, shiftKey: true });
    expect(view.state.selection.main.head).not.toBe(0);
    expect(toggle).not.toHaveBeenCalled();
  });

  it("once removed", () => {
    remove?.();
    remove = null;
    press(document.body, BS, ctrl);
    expect(toggle).not.toHaveBeenCalled();
  });
});

describe("on macOS the shortcut is ⌘\\", () => {
  beforeEach(() => install(true));

  it("Meta+\\ toggles, inside the editor too", () => {
    const view = editor("hello world");
    press(document.body, BS, meta);
    press(view.contentDOM, BS, meta);
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(view.state.doc.toString()).toBe("hello world");
  });

  it("Ctrl+\\, ⌘S and ⇧⌘S do not", () => {
    press(document.body, BS, ctrl);
    press(document.body, "s", { metaKey: true });
    press(document.body, "S", { metaKey: true, shiftKey: true });
    expect(toggle).not.toHaveBeenCalled();
  });
});

describe("labels", () => {
  it("name the platform's keys", () => {
    expect(filePaneShortcutLabel(true)).toBe("⌘\\");
    expect(filePaneShortcutLabel(false)).toBe("Ctrl+\\");
    expect(filePaneAriaKeyShortcuts(true)).toBe("Meta+\\");
    expect(filePaneAriaKeyShortcuts(false)).toBe("Control+\\");
  });

  it("agree with what the matcher accepts", () => {
    const ev = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
    expect(isFilePaneShortcut(ev({ key: BS, metaKey: true }), true)).toBe(true);
    expect(isFilePaneShortcut(ev({ key: BS, ctrlKey: true }), false)).toBe(true);
  });
});

describe("the remembered state", () => {
  afterEach(() => localStorage.clear());

  it("is null until written, then round-trips", () => {
    expect(readFilePaneCollapsed()).toBeNull();
    writeFilePaneCollapsed(true);
    expect(localStorage.getItem("typst-file-pane-collapsed")).toBe("1");
    expect(readFilePaneCollapsed()).toBe(true);
    writeFilePaneCollapsed(false);
    expect(localStorage.getItem("typst-file-pane-collapsed")).toBe("0");
    expect(readFilePaneCollapsed()).toBe(false);
  });

  it("ignores values it did not write", () => {
    localStorage.setItem("typst-file-pane-collapsed", "yes");
    expect(readFilePaneCollapsed()).toBeNull();
  });

  it("survives storage that throws", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      expect(readFilePaneCollapsed()).toBeNull();
      expect(() => writeFilePaneCollapsed(true)).not.toThrow();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});
