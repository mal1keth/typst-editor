import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { CommentAnchor, CommentThread, CommentWords } from "@/lib/api";
import { anchorAt, locate, MAX_WORDS, wordsAt, type Range } from "@/lib/collaboration/comments";
import type { textSource } from "@/lib/collaboration/yjs-setup";

/** Where a new comment goes: the selected passage. */
export interface CommentPlace {
  anchor: CommentAnchor;
  words: CommentWords;
}

export interface CommentsInEditor {
  /** The open threads of this file. */
  threads: CommentThread[];
  selected: number | null;
  /** Scroll to this thread once the marks are drawn, if it has one; then `onRevealed`. */
  reveal: { id: number; focus: boolean } | null;
  onRevealed(): void;
  onPick(id: number): void;
  /** The comment shortcut. */
  onComment(): void;
  /** The threads that have a mark, in the order of the text. */
  onPlaced(ids: number[]): void;
  onMoved(id: number, anchor: CommentAnchor): void;
}

/** What a tab knows of the marks beyond what is stored, as long as it has the document. */
export interface MarkMemory {
  /** The new anchors of threads whose stored ones don't lead to their text. */
  anchors: Map<number, CommentAnchor>;
  /** Only then are they stored (D-541): until a document is changed, each opening gives it another lineage. */
  edited: boolean;
}

const setMarks = StateEffect.define<DecorationSet>();
const marks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const e of tr.effects) if (e.is(setMarks)) value = e.value;
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** The marks' place in the editor, until `placeMarks` fills them in. */
export function commentMarks(on: { pick(id: number): void; changed(): void }): Extension {
  return [
    marks,
    EditorView.domEventHandlers({
      click(event, view) {
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        const id = pos === null ? null : commentAt(view, pos);
        if (id !== null) on.pick(id);
      },
    }),
    EditorView.updateListener.of((u) => u.docChanged && on.changed()),
    EditorView.baseTheme({
      ".cm-comment": {
        color: "inherit",
        backgroundColor: "color-mix(in srgb, var(--warning) 14%, transparent)",
        borderBottom: "2px solid color-mix(in srgb, var(--warning) 60%, transparent)",
      },
      ".cm-comment-selected": {
        backgroundColor: "color-mix(in srgb, var(--warning) 30%, transparent)",
        borderBottomColor: "var(--warning)",
      },
    }),
  ];
}

/** The mark at `pos`, the shortest if there are several. */
export function commentAt(view: EditorView, pos: number): number | null {
  let best: (Range & { id: number }) | null = null;
  view.state.field(marks).between(pos, pos, (from, to, mark) => {
    if (!best || to - from < best.to - best.from) best = { from, to, id: mark.spec.id };
  });
  return (best as { id: number } | null)?.id ?? null;
}

/** The selection as the place of a new comment; null when nothing is selected, or while the text is not the shared one. */
export function selectedPlace(view: EditorView, source: ReturnType<typeof textSource>): CommentPlace | null {
  const { from, to } = view.state.selection.main;
  const lineage = source.lineage();
  if (from === to || !lineage || view.state.doc.length !== source.text().length) return null;
  const range = { from, to: Math.min(to, from + MAX_WORDS) };
  return { anchor: anchorAt(source.text(), lineage, range), words: wordsAt(view.state.doc.toString(), range) };
}

/** Draws the marks of the threads that have a place in the shared text now, and returns them; null if it can't yet. */
export function placeMarks(
  view: EditorView,
  source: ReturnType<typeof textSource>,
  comments: CommentsInEditor,
  memory: MarkMemory,
): Map<number, Range> | null {
  const lineage = source.lineage();
  const text = view.state.doc.toString();
  // Not bound yet, or typing on its way into the shared text: another call follows.
  if (!source.synced() || !lineage || text.length !== source.text().length) return null;
  const placed = new Map<number, Range>();
  for (const thread of comments.threads) {
    const known = thread.anchor.lineage === lineage ? undefined : memory.anchors.get(thread.id);
    const at = locate(source.text(), lineage, text, { anchor: known ?? thread.anchor, words: thread.words });
    if (!at) continue;
    placed.set(thread.id, at);
    if (at.anchor) memory.anchors.set(thread.id, at.anchor);
    const anchor = at.anchor ?? known;
    if (anchor && memory.edited) comments.onMoved(thread.id, anchor);
  }
  const ranges = [...placed].sort(([, a], [, b]) => a.from - b.from);
  const drawn = ranges.map(([id, { from, to }]) => {
    const author = comments.threads.find((t) => t.id === id)!.comments[0].author;
    const chosen = id === comments.selected ? " cm-comment-selected" : "";
    return Decoration.mark({ id, tagName: "mark", class: `cm-comment${chosen}`, attributes: { title: `Comment by ${author}` } }).range(from, to);
  });
  view.dispatch({ effects: setMarks.of(Decoration.set(drawn, true)) });
  comments.onPlaced(ranges.map(([id]) => id));
  return placed;
}
