import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { CommentAnchor, CommentThread, CommentWords } from "@/lib/api";
import { anchorsAt, locate, MAX_WORDS, wholeCharacter, wordsAt, type Range } from "@/lib/collaboration/comments";
import { isLocalUpdate } from "@/lib/collaboration/editor-binding";
import type { textSource } from "@/lib/collaboration/yjs-setup";

/** Where a new comment goes: the selected passage. */
export interface CommentPlace {
  anchor: CommentAnchor;
  words: CommentWords;
}

export interface CommentsInEditor {
  /** The threads of this file; those resolved have no mark. */
  threads: CommentThread[];
  selected: number | null;
  /** Scroll to this thread once it is found; then, or if it isn't, `onRevealed`. */
  reveal: { id: number; focus: boolean } | null;
  onRevealed(): void;
  onPick(id: number): void;
  /** The comment shortcut. */
  onComment(): void;
  /** The threads that were found, in the order of the text; null while that isn't known. */
  onPlaced(ids: number[] | null): void;
  /** The thread's passage is elsewhere, or reads differently, than what is stored. */
  onMoved(id: number, place: CommentPlace): void;
}

/** What a tab knows of the marks beyond what is stored, as long as it has the document. */
export interface MarkMemory {
  /** The new anchors of threads whose stored ones are of another lineage. */
  anchors: Map<number, CommentAnchor>;
  /** Somebody has changed the text since this tab opened it. Until then it stores passages that read differently. */
  changed: boolean;
  /** This tab has. From then on it stores new anchors (D-541). */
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

/** The thread whose mark stands out. */
export const selectMark = StateEffect.define<number | null>();
const selected = StateField.define<number | null>({
  create: () => null,
  update: (value, tr) => tr.effects.reduce((v, e) => (e.is(selectMark) ? e.value : v), value),
});

/** The marks' place in the editor, until `placeMarks` fills them in. `changed`: the text did, by this tab (`local`) or not. */
export function commentMarks(on: { pick(id: number): void; changed(local: boolean): void }): Extension {
  return [
    marks,
    selected,
    EditorView.decorations.compute([marks, selected], (state) => {
      const id = state.field(selected);
      for (const it = state.field(marks).iter(); id !== null && it.value; it.next()) {
        if (it.value.spec.id === id) return Decoration.set(Decoration.mark({ class: "cm-comment-selected" }).range(it.from, it.to));
      }
      return Decoration.none;
    }),
    EditorView.domEventHandlers({
      click(event, view) {
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        const id = pos === null ? null : commentAt(view, pos);
        if (id !== null) on.pick(id);
      },
    }),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) on.changed(isLocalUpdate(u));
    }),
    EditorView.baseTheme({
      ".cm-comment": {
        color: "inherit",
        backgroundColor: "color-mix(in srgb, var(--warning) 14%, transparent)",
        borderBottom: "2px solid color-mix(in srgb, var(--warning) 60%, transparent)",
      },
      ".cm-comment-selected": { backgroundColor: "color-mix(in srgb, var(--warning) 22%, transparent)" },
    }),
  ];
}

export const clearMarks = (view: EditorView) => view.dispatch({ effects: setMarks.of(Decoration.none) });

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
  const text = view.state.doc.toString();
  const range = { from, to: Math.min(to, wholeCharacter(text, from + MAX_WORDS - 1)) };
  return { anchor: anchorsAt(source.text(), lineage, [range])[0], words: wordsAt(text, range) };
}

/** Finds the threads in the shared text, draws the marks of the open ones, and returns where all are; null if it can't yet. */
export function placeMarks(
  view: EditorView,
  source: ReturnType<typeof textSource>,
  threads: CommentThread[],
  memory: MarkMemory,
  onMoved: CommentsInEditor["onMoved"],
): Map<number, Range> | null {
  const lineage = source.lineage();
  const text = view.state.doc.toString();
  // Not bound yet, or typing on its way into the shared text: another call follows.
  if (!source.synced() || !lineage || text.length !== source.text().length) return null;
  const known = (t: CommentThread) => (t.anchor.lineage === lineage ? undefined : memory.anchors.get(t.id));
  const placed = locate(source.text(), lineage, text, threads.map((t) => ({ ...t, anchor: known(t) ?? t.anchor })));
  const drawn = [];
  for (const thread of threads) {
    const at = placed.get(thread.id);
    if (!at) continue;
    const anchor = at.anchor ?? known(thread);
    if (anchor) memory.anchors.set(thread.id, anchor);
    const now = wordsAt(text, at);
    const words = now[1].length > MAX_WORDS ? thread.words : now;
    // Not what is left of a passage: the list shows what the comment was about.
    const reads = at.whole && String(words) !== String(thread.words);
    if (anchor ? memory.edited : !memory.changed && reads) onMoved(thread.id, { anchor: anchor ?? thread.anchor, words: at.whole ? words : thread.words });
    if (thread.resolved) continue;
    const attributes = { title: `Comment by ${thread.comments[0].author}` };
    drawn.push(Decoration.mark({ id: thread.id, tagName: "mark", class: "cm-comment", attributes }).range(at.from, at.to));
  }
  view.dispatch({ effects: setMarks.of(Decoration.set(drawn, true)) });
  return placed;
}
