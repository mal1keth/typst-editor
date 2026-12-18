import "@/test/dom";
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { KBD_NAV_CLASS, trackKeyboardNav } from "@/lib/keyboardNav";
import { editorExtensions } from "./editorExtensions";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function setup() {
  cleanups.push(trackKeyboardNav());
  const button = document.createElement("button");
  const parent = document.createElement("div");
  document.body.append(button, parent);
  const view = new EditorView({
    state: EditorState.create({ doc: "hello", extensions: editorExtensions({ readOnly: false }) }),
    parent,
  });
  cleanups.push(() => {
    view.destroy();
    button.remove();
    parent.remove();
  });
  // The selector of the editor's ring, as CodeMirror injected it.
  const selector = [...document.querySelectorAll("style")]
    .flatMap((s) => [...(s.sheet?.cssRules ?? [])])
    .map((r) => (r as CSSStyleRule).selectorText ?? "")
    .find((sel) => sel.includes(`html.${KBD_NAV_CLASS}`) && sel.includes(".cm-content"));
  expect(selector).toBeTruthy();
  const ring = () => view.dom.matches(selector!);
  // What the browser does on Tab: keydown on the focused element, then focus moves.
  const tabTo = (el: HTMLElement, shiftKey = false) => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }),
    );
    el.focus();
  };
  // What the browser does on a click: pointerdown and mousedown, then focus moves.
  const clickTo = (el: HTMLElement) => {
    el.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    el.focus();
  };
  return { view, button, ring, tabTo, clickTo };
}

describe("code editor focus ring", () => {
  it("shows after Tab, not after a click, and again after Tab away and back", () => {
    const { view, button, ring, tabTo, clickTo } = setup();

    tabTo(view.contentDOM);
    expect(view.hasFocus).toBe(true);
    expect(ring()).toBe(true);

    clickTo(view.contentDOM);
    expect(view.hasFocus).toBe(true);
    expect(ring()).toBe(false);

    button.focus();
    tabTo(view.contentDOM, true);
    expect(ring()).toBe(true);
  });

  it("indenting with Tab after a click shows no ring", () => {
    const { view, ring, clickTo } = setup();

    clickTo(view.contentDOM);
    view.contentDOM.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(view.state.doc.toString()).not.toBe("hello");
    expect(view.hasFocus).toBe(true);
    expect(ring()).toBe(false);
  });

  it("programmatic focus follows the last input", () => {
    const { view, button, ring, tabTo, clickTo } = setup();

    clickTo(button);
    view.focus();
    expect(ring()).toBe(false);

    button.focus();
    tabTo(button);
    view.focus();
    expect(ring()).toBe(true);
  });
});
