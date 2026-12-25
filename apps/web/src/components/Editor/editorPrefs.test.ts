import "@/test/dom";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM, Vim } from "@replit/codemirror-vim";
import { bindEditor } from "@/lib/collaboration/editor-binding";
import { spellCheckChoice, textSizeChoice, vimChoice, wrapChoice } from "@/lib/viewChoices";
import { editorExtensions } from "./editorExtensions";
import { editorPrefs } from "./editorPrefs";

const open = (doc: string) =>
  new EditorView({ state: EditorState.create({ doc, extensions: [editorPrefs(false), ...editorExtensions({ readOnly: false })] }), parent: document.body });

afterEach(() => {
  for (const c of [wrapChoice, spellCheckChoice, vimChoice]) c.set("off");
  textSizeChoice.set("13");
});

it("applies the choices when the editor opens and again when they change", () => {
  spellCheckChoice.set("on");
  const view = open("text");
  expect(view.contentDOM.getAttribute("spellcheck")).toBe("true");
  expect(view.contentDOM.className).not.toContain("cm-lineWrapping");
  spellCheckChoice.set("off");
  wrapChoice.set("on");
  textSizeChoice.set("18");
  expect(view.contentDOM.getAttribute("spellcheck")).toBe("false");
  expect(view.contentDOM.className).toContain("cm-lineWrapping");
  expect(getComputedStyle(view.dom).fontSize).toBe("18px");
  view.destroy();
  wrapChoice.set("off"); // a closed editor no longer listens
});

it.each([false, true])("Vim keys edit, and u and Ctrl-r undo and redo (connected: %s)", async (connected) => {
  const view = open("one two");
  const ytext = new Y.Doc().getText("t");
  ytext.insert(0, "one two");
  const binding = connected ? bindEditor(view, { text: () => ytext, synced: () => true, onSync: () => () => {} }) : null;
  vimChoice.set("on");
  await vi.waitFor(() => expect(getCM(view)).toBeTruthy());
  const keys = (...all: string[]) => all.forEach((k) => Vim.handleKey(getCM(view) as never, k, "user"));
  const text = () => view.state.doc.toString();
  keys("d", "w");
  expect(text()).toBe("two");
  keys("u");
  expect(text()).toBe("one two");
  keys("w", "<C-r>");
  expect(view.state.selection.main.head).toBe(0);
  expect(text()).toBe("two");
  if (connected) expect(ytext.toString()).toBe("two");
  vimChoice.set("off");
  await vi.waitFor(() => expect(getCM(view)).toBeNull());
  binding?.destroy();
  view.destroy();
});
