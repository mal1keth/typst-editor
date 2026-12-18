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

const ctrlShift = { ctrlKey: true, shiftKey: true };

describe("Ctrl+Shift+S toggles the file pane anywhere", () => {
  it("on the page", () => {
    const event = press(document.body, "S", ctrlShift);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("inside the code editor, leaving the text alone", () => {
    const view = editor("hello world");
    const event = press(view.contentDOM, "S", ctrlShift);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("hello world");
  });

  it.each(["input", "textarea"] as const)("in an <%s>", (tag) => {
    const event = press(field(tag), "S", ctrlShift);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("with a lowercase key, as some browsers report it", () => {
    press(document.body, "s", ctrlShift);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("by the physical S key when the layout types no Latin letter", () => {
    press(document.body, "Ы", { ...ctrlShift, code: "KeyS" });
    expect(toggle).toHaveBeenCalledTimes(1);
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

  it("Ctrl+S (left to the browser)", () => {
    const view = editor("hello world");
    for (const target of [document.body, view.contentDOM, field("input")]) {
      const event = press(target, "s", { ctrlKey: true });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(toggle).not.toHaveBeenCalled();
  });

  it("Ctrl+Shift+S with Alt, or Meta too, or held down (repeat)", () => {
    press(document.body, "S", { ...ctrlShift, altKey: true });
    press(document.body, "S", { ...ctrlShift, metaKey: true });
    press(document.body, "S", { ...ctrlShift, repeat: true });
    expect(toggle).not.toHaveBeenCalled();
  });

  it("the physical S key when it types another Latin letter (Dvorak's O)", () => {
    press(document.body, "O", { ...ctrlShift, code: "KeyS" });
    expect(toggle).not.toHaveBeenCalled();
  });

  it("once removed", () => {
    remove?.();
    remove = null;
    press(document.body, "S", ctrlShift);
    expect(toggle).not.toHaveBeenCalled();
  });
});

describe("on macOS the shortcut is ⌘⇧S", () => {
  beforeEach(() => install(true));

  it("Meta+Shift+S toggles, inside the editor too", () => {
    const view = editor("hello world");
    press(document.body, "s", { metaKey: true, shiftKey: true });
    press(view.contentDOM, "S", { metaKey: true, shiftKey: true });
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(view.state.doc.toString()).toBe("hello world");
  });

  it("Ctrl+Shift+S, ⌘S and ⌥⌘⇧S do not", () => {
    press(document.body, "S", ctrlShift);
    press(document.body, "s", { metaKey: true });
    press(document.body, "S", { metaKey: true, shiftKey: true, altKey: true });
    expect(toggle).not.toHaveBeenCalled();
  });
});

describe("labels", () => {
  it("name the platform's keys", () => {
    expect(filePaneShortcutLabel(true)).toBe("⌘⇧S");
    expect(filePaneShortcutLabel(false)).toBe("Ctrl+Shift+S");
    expect(filePaneAriaKeyShortcuts(true)).toBe("Meta+Shift+S");
    expect(filePaneAriaKeyShortcuts(false)).toBe("Control+Shift+S");
  });

  it("agree with what the matcher accepts", () => {
    const ev = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
    expect(isFilePaneShortcut(ev({ key: "S", metaKey: true, shiftKey: true }), true)).toBe(true);
    expect(isFilePaneShortcut(ev({ key: "S", ctrlKey: true, shiftKey: true }), false)).toBe(true);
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
