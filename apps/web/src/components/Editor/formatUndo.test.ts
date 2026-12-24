import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState, EditorSelection, Prec } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { SearchQuery, replaceAll, replaceNext, setSearchQuery } from "@codemirror/search";
import { editorExtensions } from "./editorExtensions";
import { formatKeymap } from "./formatKeymap";
import { applyFormat, toggleCommentIsolated } from "./formatRun";
import { bold, italic, math, insertReference, setHeading, setTextColour, toggleList, type FormatFn } from "./formatCommands";
import { bindEditor, type EditorBinding, type TextSource } from "@/lib/collaboration/editor-binding";

// Builds the editor the way EditorPanel does: editorExtensions + Prec.high(formatKeymap), bound to a Y.Text by bindEditor.
// Timing: lib0/time binds Date.now at load, so vi.setSystemTime does NOT move Yjs's clock. A capture boundary is made
// by rewinding um.lastChange past captureTimeout. No stopCapturing() in the test.

function source(ytext: Y.Text): TextSource {
  return { text: () => ytext, synced: () => true, onSync: () => () => {} };
}

const views: EditorView[] = [];
const bindings: EditorBinding[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
});
afterEach(() => {
  for (const b of bindings.splice(0)) b.destroy();
  for (const v of views.splice(0)) v.destroy();
  vi.useRealTimers();
});

function setup(doc: string) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText("t");
  ytext.insert(0, doc);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [...editorExtensions({ readOnly: false }), Prec.high(keymap.of(formatKeymap))],
    }),
    parent: document.body,
  });
  views.push(view);
  // y-codemirror.next does not export yUndoManagerFacet; its plugin calls addTrackedOrigin on the bound UndoManager.
  const found: Y.UndoManager[] = [];
  const orig = Y.UndoManager.prototype.addTrackedOrigin;
  const spy = vi.spyOn(Y.UndoManager.prototype, "addTrackedOrigin").mockImplementation(function (this: Y.UndoManager, o) {
    found.push(this);
    return orig.call(this, o);
  });
  bindings.push(bindEditor(view, source(ytext)));
  spy.mockRestore();
  const um = found[0];
  if (!um) throw new Error("no UndoManager found");
  return { view, ytext, um };
}

const text = (v: EditorView) => v.state.doc.toString();
function key(view: EditorView, k: string, mods: KeyboardEventInit) {
  runScopeHandlers(view, new KeyboardEvent("keydown", { key: k, ...mods }), "editor");
}
const undo = (v: EditorView) => key(v, "z", { ctrlKey: true });
const redo = (v: EditorView) => key(v, "y", { ctrlKey: true });

type Click = (view: EditorView) => void;
const fn = (f: FormatFn): Click => (v) => {
  applyFormat(v, f);
};

interface Case {
  name: string;
  doc: string;
  /** The typed edit made before the click: inserts at the end of the document. */
  typed: string;
  select: (docAfterTyping: string) => EditorSelection;
  click: Click;
  expectAfter?: string;
}
const sel = (a: number, b = a) => EditorSelection.single(a, b);
const at = (s: string, w: string) => s.indexOf(w);

const cases: Case[] = [
  {
    name: "bold on a selected word",
    doc: "hello world",
    typed: "!",
    select: (d) => sel(at(d, "world"), at(d, "world") + 5),
    click: fn(bold),
    expectAfter: "hello *world*!",
  },
  {
    name: "bold on a collapsed cursor inside a word",
    doc: "hello world",
    typed: "!",
    select: (d) => sel(at(d, "world") + 2),
    click: fn(bold),
  },
  {
    name: "remove bold from *word*",
    doc: "hello *world*",
    typed: "!",
    select: (d) => sel(at(d, "world"), at(d, "world") + 5),
    click: fn(bold),
  },
  {
    name: "italic",
    doc: "hello world",
    typed: "!",
    select: (d) => sel(at(d, "world"), at(d, "world") + 5),
    click: fn(italic),
  },
  {
    name: "colour",
    doc: "hello world",
    typed: "!",
    select: (d) => sel(at(d, "world"), at(d, "world") + 5),
    click: fn((s) => setTextColour(s, "red")),
  },
  {
    name: "setHeading on a paragraph line",
    doc: "title\n\nbody",
    typed: "!",
    select: () => sel(2),
    click: fn((s) => setHeading(s, 2)),
  },
  {
    name: "toggleList over three selected lines",
    doc: "one\ntwo\nthree",
    typed: "!",
    select: (d) => sel(0, d.length),
    click: fn((s) => toggleList(s, "-")),
  },
  {
    name: "maths",
    doc: "let x be",
    typed: " end",
    select: (d) => sel(at(d, "x"), at(d, "x") + 1),
    click: fn(math),
  },
  {
    name: "insertReference",
    doc: "see <fig> here",
    typed: "!",
    select: (d) => sel(d.length),
    click: fn((s) => insertReference(s, "fig")),
  },
  {
    name: "comment button on a line",
    doc: "hello world",
    typed: "!",
    select: () => sel(2),
    click: (v) => {
      toggleCommentIsolated(v);
    },
    expectAfter: "// hello world!",
  },
  {
    name: "Mod-/ through the keymap",
    doc: "hello world",
    typed: "!",
    select: () => sel(2),
    click: (v) => key(v, "/", { ctrlKey: true }),
    expectAfter: "// hello world!",
  },
  {
    name: "Mod-b through the keymap",
    doc: "hello world",
    typed: "!",
    select: (d) => sel(at(d, "world"), at(d, "world") + 5),
    click: (v) => key(v, "b", { ctrlKey: true }),
  },
  {
    name: "replace all",
    doc: "cat Cat concat cat",
    typed: "!",
    select: () => sel(0),
    click: (v) => {
      v.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "cat", replace: "dog", wholeWord: true, caseSensitive: true })) });
      replaceAll(v);
    },
    expectAfter: "dog Cat concat dog!",
  },
  {
    name: "replace one match with a regex capture",
    doc: "fig-1 fig-2",
    typed: "!",
    select: () => sel(0, 5),
    click: (v) => {
      v.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "fig-(\\d)", replace: "table $1", regexp: true })) });
      replaceNext(v);
    },
    expectAfter: "table 1 fig-2!",
  },
];

describe.each([
  ["with a capture boundary before the click", true],
  ["click right after typing (no boundary)", false],
] as const)("one click is one undo step, %s", (_label, boundary) => {
  it.each(cases)("$name", (c) => {
    const { view, ytext, um } = setup(c.doc);
    // The typed edit: a separate prior step.
    view.dispatch({
      changes: { from: view.state.doc.length, insert: c.typed },
      selection: { anchor: view.state.doc.length + c.typed.length },
      userEvent: "input.type",
    });
    const beforeClick = text(view);
    expect(ytext.toString()).toBe(beforeClick);
    expect(um.undoStack.length).toBe(1);

    if (boundary) um.lastChange -= um.captureTimeout + 100;
    view.dispatch({ selection: c.select(beforeClick) });
    const stepsBefore = um.undoStack.length;

    c.click(view);
    const afterClick = text(view);
    expect(afterClick).not.toBe(beforeClick);
    if (c.expectAfter) expect(afterClick).toBe(c.expectAfter);
    // 1. the edits reached the Y.Text.
    expect(ytext.toString()).toBe(afterClick);
    // 2. the click is exactly one step.
    expect(um.undoStack.length).toBe(stepsBefore + 1);

    undo(view);
    expect(text(view)).toBe(beforeClick);
    expect(ytext.toString()).toBe(beforeClick);
    redo(view);
    expect(text(view)).toBe(afterClick);
    expect(ytext.toString()).toBe(afterClick);
  });
});

describe("the capture boundary is real", () => {
  it.each([
    [false, 1],
    [true, 2],
  ])("a plain non-isolated edit after typing (boundary=%s) leaves %i undo step(s)", (boundary, steps) => {
    const { view, um } = setup("abc");
    view.dispatch({ changes: { from: 3, insert: "d" }, userEvent: "input.type" });
    expect(um.undoStack.length).toBe(1);
    if (boundary) um.lastChange -= um.captureTimeout + 100;
    view.dispatch({ changes: { from: 4, insert: "e" }, userEvent: "input.type" });
    expect(um.undoStack.length).toBe(steps);
  });
});

it("replace all merges with another person's edits, and undoing it keeps them", () => {
  const { view, ytext } = setup("a cat, a cat, a cat");
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ytext.doc!));
  const theirs = other.getText("t");
  theirs.insert(6, "s and dogs");
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "cat", replace: "bird" })) });
  replaceAll(view);
  Y.applyUpdate(other, Y.encodeStateAsUpdate(ytext.doc!));
  Y.applyUpdate(ytext.doc!, Y.encodeStateAsUpdate(other));
  expect(text(view)).toBe("a bird,s and dogs a bird, a bird");
  expect(theirs.toString()).toBe(text(view));
  undo(view);
  expect(text(view)).toBe("a cat,s and dogs a cat, a cat");
});

it("before the editor is bound, Mod-F opens the panel and replace all is its own undo step", () => {
  const view = new EditorView({
    state: EditorState.create({ doc: "a cat", extensions: editorExtensions({ readOnly: false }) }),
    parent: document.body,
  });
  views.push(view);
  key(view, "f", { ctrlKey: true });
  expect(view.dom.querySelector(".cm-search")).not.toBeNull();
  view.dispatch({ changes: { from: 5, insert: ", a cat" }, userEvent: "input.type" });
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "cat", replace: "dog" })) });
  replaceAll(view);
  expect(text(view)).toBe("a dog, a dog");
  undo(view);
  expect(text(view)).toBe("a cat, a cat");
});
