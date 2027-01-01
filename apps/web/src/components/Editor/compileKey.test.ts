import "@/test/dom";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.restoreAllMocks());

// CodeMirror looks at the platform once, when it is loaded.
it.each(["Linux x86_64", "MacIntel"])("leaves Ctrl+Enter and Cmd+Enter to the page, Enter still breaks the line (%s)", async (platform) => {
  vi.resetModules();
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const { EditorView } = await import("@codemirror/view");
  const { editorExtensions } = await import("./editorExtensions");
  const view = new EditorView({ doc: "ab", selection: { anchor: 1 }, extensions: editorExtensions({ readOnly: false }), parent: document.body });
  /** The text after the key, and whether the editor took it. */
  const press = (keys: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true, ...keys });
    view.contentDOM.dispatchEvent(event);
    return [view.state.doc.toString(), event.defaultPrevented];
  };
  expect(press({ ctrlKey: true })).toEqual(["ab", false]);
  expect(press({ metaKey: true })).toEqual(["ab", false]);
  expect(press({})).toEqual(["a\nb", true]);
  expect(press({ shiftKey: true })).toEqual(["a\n\nb", true]);
  view.destroy();
});
