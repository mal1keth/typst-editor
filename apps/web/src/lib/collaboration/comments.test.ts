import "@/test/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { commentAt, commentMarks, placeMarks, selectedPlace, type CommentsInEditor } from "@/components/Editor/commentMarks";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import type { CommentThread } from "@/lib/api";
import { anchorAt, locate, wordsAt } from "./comments";
import { bindEditor } from "./editor-binding";
import type { textSource } from "./registry";

const cleanups: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.useRealTimers();
});

const LEFT = "The first paragraph is long enough to tell where in the text something stands. ";
const RIGHT = " And after it comes a second one, which is just as long as the first one was, or longer.";
const TEXT = `${LEFT}quick brown fox${RIGHT}`;
const at = TEXT.indexOf("quick");

function text(content = TEXT) {
  const ytext = new Y.Doc().getText("content");
  ytext.insert(0, content);
  return ytext;
}
/** The same document in another tab, as the server would send it: without what only the first tab knows. */
function otherTab(ytext: Y.Text) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(ytext.doc!));
  return doc.getText("content");
}
/** A comment on `words`. */
function comment(ytext: Y.Text, words = "quick brown fox", lineage = "L") {
  const all = ytext.toString();
  const from = all.indexOf(words);
  const range = { from, to: from + words.length };
  return { anchor: anchorAt(ytext, lineage, range), words: wordsAt(all, range) };
}
function marked(ytext: Y.Text, c: ReturnType<typeof comment>, lineage = "L") {
  const all = ytext.toString();
  const found = locate(ytext, lineage, all, c);
  return found && { text: all.slice(found.from, found.to), moved: found.anchor };
}

it("stays with its words while others type before, after and at its edges, and takes in what is typed inside", () => {
  const ytext = text();
  const c = comment(ytext);
  const theirs = otherTab(ytext);
  theirs.insert(0, "New start. ");
  theirs.insert(theirs.length, " New end.");
  theirs.insert(theirs.toString().indexOf("quick"), "[");
  theirs.insert(theirs.toString().indexOf("fox") + 3, "]");
  theirs.insert(theirs.toString().indexOf("brown"), "dark ");
  Y.applyUpdate(ytext.doc!, Y.encodeStateAsUpdate(theirs.doc!));
  expect(marked(ytext, c)).toEqual({ text: "quick dark brown fox", moved: undefined });
  ytext.delete(ytext.toString().indexOf("quick"), 6);
  expect(marked(ytext, c)?.text).toBe("dark brown fox");
});

it("has no mark once its words are deleted, and an undo brings it back for every tab", () => {
  const ytext = text();
  const undo = new Y.UndoManager(ytext);
  const c = comment(ytext);
  ytext.delete(at, 15);
  expect(marked(ytext, c)).toBeNull();
  // Something new around it, so that the words alone would not do.
  ytext.insert(at, "X");
  undo.undo();
  const here = marked(ytext, c);
  expect(here?.text).toBe("quick brown fox");
  // The tab that undid it stores the new place; then the others find it.
  expect(here?.moved).toBeDefined();
  expect(marked(otherTab(ytext), { ...c, anchor: here!.moved! })).toEqual({ text: "quick brown fox", moved: undefined });
});

it("is found by its words under a new lineage, only where they stand with the same text around them, once", () => {
  const c = comment(text());
  const rebuilt = text(`Added above.\n${TEXT}`);
  const found = marked(rebuilt, c, "M");
  expect(found?.text).toBe("quick brown fox");
  expect(found?.moved).toEqual(comment(rebuilt, undefined, "M").anchor);

  expect(marked(text(`${TEXT}\n${TEXT}`), c, "M"), "twice").toBeNull();
  expect(marked(text(TEXT.replace("brown", "red")), c, "M"), "changed").toBeNull();
  expect(marked(text("Another quick brown fox somewhere else"), c, "M"), "elsewhere").toBeNull();
  // In a text too short to have enough around it, only if nothing changed.
  const short = comment(text("a b c"), "b");
  expect(marked(text("a b c"), short, "M")?.text).toBe("b");
  expect(marked(text("a b c d"), short, "M")).toBeNull();
});

it("keeps what an outside change leaves of its words, but takes in no chapter that change put between them", () => {
  // As the server does it: everything from the first to the last difference is replaced.
  const replaced = (from: number, to: number) => {
    const ytext = text();
    const c = comment(ytext);
    ytext.delete(from, to - from);
    ytext.insert(from, "z".repeat(5000));
    return marked(ytext, c);
  };
  expect(replaced(at + 6, TEXT.length)?.text).toBe("quick ");
  expect(replaced(at + 6, at + 14)).toBeNull();
});

it("ignores ids that are not in this text", () => {
  const ytext = text();
  for (const id of [[1, 2], [ytext.doc!.clientID, 1e6], [2 ** 53 - 1, 0]] as [number, number][]) {
    expect(marked(ytext, { anchor: { lineage: "L", start: id, end: id }, words: ["", "gone", ""] })).toBeNull();
  }
});

it("marks the open threads in the editor and takes a selection for a new one", () => {
  const ytext = text();
  const picked: number[] = [];
  const changed = vi.fn();
  const view = new EditorView({
    state: EditorState.create({
      doc: TEXT,
      extensions: [editorExtensions({ readOnly: false }), commentMarks({ pick: (id) => picked.push(id), changed })],
    }),
    parent: document.body,
  });
  const source = {
    text: () => ytext, synced: () => true, onSync: () => () => {}, onComments: () => () => {}, lineage: () => "L", cursors: undefined,
  } satisfies ReturnType<typeof textSource>;
  const binding = bindEditor(view, source);
  cleanups.push(() => (binding.destroy(), view.destroy()));

  expect(selectedPlace(view, source)).toBeNull();
  view.dispatch({ selection: { anchor: at + 15, head: at } });
  expect(selectedPlace(view, source)).toEqual(comment(ytext));

  const thread = (id: number, words: string, author: string): CommentThread => ({
    id, path: "main.typ", ...comment(ytext, words), resolved: false,
    comments: [{ id, author, mine: false, body: "", createdAt: "", edited: false }],
  });
  const comments: CommentsInEditor = {
    threads: [thread(1, "second one", "Bo"), thread(2, "quick brown fox", '"><img src=x>')],
    selected: 1, reveal: null, onRevealed() {}, onPick() {}, onComment() {}, onPlaced: vi.fn(), onMoved: vi.fn(),
  };
  const memory = { anchors: new Map(), edited: false };
  placeMarks(view, source, comments, memory);
  const marks = () => [...view.dom.querySelectorAll("mark")];
  expect(marks().map((m) => [m.textContent, m.title])).toEqual([["quick brown fox", 'Comment by "><img src=x>'], ["second one", "Comment by Bo"]]);
  expect(marks().map((m) => m.classList.contains("cm-comment-selected"))).toEqual([false, true]);
  expect(comments.onPlaced).toHaveBeenLastCalledWith([2, 1]);
  expect(comments.onMoved).not.toHaveBeenCalled();
  expect(commentAt(view, at + 3)).toBe(2);
  expect(commentAt(view, 3)).toBeNull();

  // Typing moves the marks at once; deleting the words and undoing it brings the mark back with a new place.
  view.dispatch({ changes: { from: at, to: at + 15 } });
  expect(marks().map((m) => m.textContent)).toEqual(["second one"]);
  expect(changed).toHaveBeenCalled();
  yUndoManagerKeymap.find((k) => k.key === "Mod-z")!.run!(view);
  memory.edited = true;
  placeMarks(view, source, comments, memory);
  expect(marks().map((m) => m.textContent)).toEqual(["quick brown fox", "second one"]);
  expect(comments.onMoved).toHaveBeenCalledWith(2, expect.objectContaining({ lineage: "L" }));

  // Under another lineage a new place is stored once the text is edited, also if the words have changed by then.
  vi.mocked(comments.onMoved).mockClear();
  const next = { ...source, lineage: () => "M" };
  const fresh = { anchors: new Map(), edited: false };
  placeMarks(view, next, comments, fresh);
  expect(marks()).toHaveLength(2);
  expect(comments.onMoved).not.toHaveBeenCalled();
  view.dispatch({ changes: { from: at + 5, insert: "est" } });
  fresh.edited = true;
  placeMarks(view, next, comments, fresh);
  expect(marks().map((m) => m.textContent)).toEqual(["quickest brown fox", "second one"]);
  expect(vi.mocked(comments.onMoved).mock.calls.map(([id, anchor]) => [id, anchor.lineage])).toEqual([[1, "M"], [2, "M"]]);
});
