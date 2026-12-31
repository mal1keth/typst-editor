import "@/test/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { commentAt, commentMarks, placeMarks, selectedPlace, selectMark, type CommentsInEditor, type MarkMemory } from "@/components/Editor/commentMarks";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import type { CommentThread } from "@/lib/api";
import { anchorsAt, locate, wordsAt } from "./comments";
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
  return { anchor: anchorsAt(ytext, lineage, [range])[0], words: wordsAt(all, range) };
}
function marked(ytext: Y.Text, c: ReturnType<typeof comment>, lineage = "L") {
  const all = ytext.toString();
  const found = locate(ytext, lineage, all, [{ id: 1, ...c }]).get(1);
  return found ? { text: all.slice(found.from, found.to), moved: found.anchor } : null;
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
  // Without its first character, what was typed inside before the rest can't be told from what replaced it.
  ytext.delete(ytext.toString().indexOf("quick"), 6);
  expect(marked(ytext, c)?.text).toBe("brown fox");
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

it("never cuts a character in half", () => {
  const all = "\u{1f98a}".repeat(100);
  expect(wordsAt(all, { from: 101, to: 103 }).map((s) => s.length)).toEqual([63, 2, 63]);
  // `encodeURI` refuses half a character, as the server does.
  for (const words of wordsAt(`x${all}`, { from: 99, to: 103 })) expect(() => encodeURI(words)).not.toThrow();
});

it("doesn't take in what is put in the place of its first words", () => {
  const ytext = text();
  const c = comment(ytext);
  // Selected from before the passage into it, and pasted over.
  ytext.delete(at - 10, 16);
  ytext.insert(at - 10, "A whole other sentence about cats.");
  expect(marked(ytext, c)?.text).toBe("brown fox");

  // From outside: a word far before it and one inside were changed, which replaces all between.
  const pulled = text();
  const d = comment(pulled);
  const now = TEXT.replace("first", "1st").replace("brown", "red");
  const [from, to] = [TEXT.indexOf("first"), at + 11];
  pulled.delete(from, to - from);
  pulled.insert(from, now.slice(from, now.length - (TEXT.length - to)));
  expect(pulled.toString()).toBe(now);
  expect(marked(pulled, d)?.text).toBe("fox");
});

it("finds many threads in a text of many pieces at once", () => {
  const ytext = text("");
  for (let i = 0; i < 20_000; i++) ytext.insert((i * 7919) % (ytext.length + 1), "ab");
  const threads = Array.from({ length: 300 }, (_, i) => {
    const range = { from: i * 100, to: i * 100 + 40 };
    return { id: i, range, anchor: null as never, words: wordsAt(ytext.toString(), range) };
  });
  anchorsAt(ytext, "L", threads.map((t) => t.range)).forEach((a, i) => (threads[i].anchor = a as never));
  const start = performance.now();
  const found = locate(ytext, "L", ytext.toString(), threads);
  expect(performance.now() - start).toBeLessThan(500); // it took seconds with a walk for each
  expect(threads.every((t) => found.get(t.id)?.from === t.range.from && found.get(t.id)?.to === t.range.to)).toBe(true);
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
  const onMoved = vi.fn<CommentsInEditor["onMoved"]>();
  let threads = [thread(1, "second one", "Bo"), thread(2, "quick brown fox", '"><img src=x>'), { ...thread(3, "paragraph", "Cy"), resolved: true }];
  let memory: MarkMemory;
  const open = () => (memory = { anchors: new Map(), changed: false, edited: false });
  const place = (from = source) => [...placeMarks(view, from, threads, memory, onMoved)!.keys()];
  open();
  expect(place()).toEqual([1, 2, 3]);
  view.dispatch({ effects: selectMark.of(1) });
  const marks = () => [...view.dom.querySelectorAll("mark")];
  expect(marks().map((m) => [m.textContent, m.title])).toEqual([["quick brown fox", 'Comment by "><img src=x>'], ["second one", "Comment by Bo"]]);
  expect(marks().map((m) => m.closest(".cm-comment-selected") !== null)).toEqual([false, true]);
  expect(onMoved).not.toHaveBeenCalled();
  expect(commentAt(view, at + 3)).toBe(2);
  expect(commentAt(view, 3)).toBeNull();

  // Typing moves the marks at once; deleting the words and undoing it brings the mark back with a new place.
  view.dispatch({ changes: { from: at, to: at + 15 } });
  expect(marks().map((m) => m.textContent)).toEqual(["second one"]);
  expect(changed).toHaveBeenLastCalledWith(true);
  yUndoManagerKeymap.find((k) => k.key === "Mod-z")!.run!(view);
  expect(changed).toHaveBeenLastCalledWith(true);
  memory!.changed = memory!.edited = true;
  place();
  expect(marks().map((m) => m.textContent)).toEqual(["quick brown fox", "second one"]);
  expect(onMoved.mock.calls).toEqual([[2, { anchor: expect.objectContaining({ lineage: "L" }), words: comment(ytext).words }]]);
  ytext.insert(0, "Theirs. ");
  expect(changed).toHaveBeenLastCalledWith(false);

  // Under another lineage a new place is stored once this tab edits the text, also if the words have changed by then.
  onMoved.mockClear();
  const next = { ...source, lineage: () => "M" };
  threads = threads.slice(0, 2).map((t) => ({ ...t, words: comment(ytext, t.words[1]).words }));
  open();
  expect(place(next)).toEqual([1, 2]);
  const quick = ytext.toString().indexOf("quick");
  view.dispatch({ changes: { from: quick + 5, insert: "est" } });
  memory!.changed = true;
  place(next);
  expect(marks().map((m) => m.textContent)).toEqual(["quickest brown fox", "second one"]);
  expect(onMoved).not.toHaveBeenCalled();
  memory!.edited = true;
  place(next);
  expect(onMoved.mock.calls.map(([id, { anchor, words }]) => [id, anchor.lineage, words[1]])).toEqual([
    [1, "M", "second one"],
    [2, "M", "quickest brown fox"],
  ]);

  // Whoever opens the file next stores how a passage reads now, but not what is left of one.
  onMoved.mockClear();
  threads = [{ ...thread(1, "quickest brown fox", "Bo"), words: comment(text()).words }];
  open();
  place();
  expect(onMoved.mock.calls).toEqual([[1, comment(ytext, "quickest brown fox")]]);
  onMoved.mockClear();
  memory!.changed = true;
  place();
  open();
  view.dispatch({ changes: { from: quick, to: quick + 9 } });
  place();
  expect(marks().map((m) => m.textContent)).toEqual(["brown fox"]);
  expect(onMoved).not.toHaveBeenCalled();
});
