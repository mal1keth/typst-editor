import { EditorSelection, StateEffect, StateField, type Extension, type Transaction } from "@codemirror/state";
import { EditorView, layer, RectangleMarker, type LayerMarker, type ViewUpdate } from "@codemirror/view";
import { ySyncAnnotation } from "y-codemirror.next";
import { PEER_COLOURS } from "./cursors";

/** One other person's cursor, at offsets of the editor's text. */
export interface RemoteCursor {
  name: string;
  colour: number;
  anchor: number;
  head: number;
  /** When it last moved, and when its name last came up. */
  movedAt: number;
  shownAt: number;
}
type Place = Pick<RemoteCursor, "name" | "colour" | "anchor" | "head">;

/** Places a peer's cursor, or (null) removes it. */
export const placeCursor = StateEffect.define<{ id: number; at: Place | null }>();

const NAME_MS = 2000;
/** The name comes up when a cursor moves after resting this long, so it does not stay up while its owner types on. */
const REST_MS = 1000;

function move(old: RemoteCursor | undefined, at: Place): RemoteCursor {
  if (old && old.anchor === at.anchor && old.head === at.head) return old;
  const now = Date.now();
  return { ...at, movedAt: now, shownAt: old && now - old.movedAt < REST_MS ? old.shownAt : now };
}

/** The cursor after `tr`'s changes. Its owner's typing arrives as text only, so a remote change at a cursor moves it. */
function follow(c: RemoteCursor, tr: Transaction): RemoteCursor {
  // Typed here, not by its owner: it moves as it does in the owner's own editor.
  if (tr.annotation(ySyncAnnotation) === undefined) {
    const { anchor, head } = EditorSelection.range(c.anchor, c.head).map(tr.changes);
    return { ...c, anchor, head };
  }
  const at = { ...c, anchor: tr.changes.mapPos(c.anchor, 1), head: tr.changes.mapPos(c.head, 1) };
  return tr.changes.touchesRange(c.head) ? move(c, at) : at;
}

export const remoteCursorField = StateField.define<ReadonlyMap<number, RemoteCursor>>({
  create: () => new Map(),
  update(cursors, tr) {
    if (tr.docChanged && cursors.size > 0) cursors = new Map([...cursors].map(([id, c]) => [id, follow(c, tr)]));
    for (const e of tr.effects) {
      if (!e.is(placeCursor)) continue;
      const next = new Map(cursors);
      if (e.value.at) next.set(e.value.id, move(cursors.get(e.value.id), e.value.at));
      else next.delete(e.value.id);
      cursors = next;
    }
    return cursors;
  },
});

/** The caret, with its name in a label that fades by itself. */
class Caret implements LayerMarker {
  constructor(
    readonly box: RectangleMarker,
    readonly name: string,
    readonly shownAt: number,
  ) {}
  eq(other: Caret) {
    return this.box.eq(other.box) && this.name === other.name && this.shownAt === other.shownAt;
  }
  draw() {
    const caret = this.box.draw();
    const label = caret.appendChild(document.createElement("span"));
    label.textContent = this.name;
    // Drawn again for whatever reason, the name still goes when it was due to.
    label.style.animationDelay = `${this.shownAt + NAME_MS - Date.now()}ms`;
    return caret;
  }
}

/** None once the binding is gone: a measure asked for before that still runs. */
const drawn = (view: EditorView) => [...(view.state.field(remoteCursorField, false)?.values() ?? [])];

function carets(view: EditorView): Caret[] {
  const { from, to } = view.viewport;
  const { scrollTop, scrollLeft, clientWidth } = view.scrollDOM;
  return drawn(view).flatMap((c) => {
    if (c.head < from || c.head > to) return [];
    return RectangleMarker.forRange(view, "", EditorSelection.cursor(c.head)).map((r) => {
      // The label stays inside the pane: below a caret at the top, to the left of one in the right half.
      const below = r.top - scrollTop < 20 ? " cm-peerCaret-below" : "";
      const left = r.left - scrollLeft > clientWidth / 2 ? " cm-peerCaret-left" : "";
      const box = new RectangleMarker(`cm-peerCaret cm-peer-${c.colour}${below}${left}`, r.left, r.top, null, r.height);
      return new Caret(box, c.name, c.shownAt);
    });
  });
}

function selections(view: EditorView): readonly RectangleMarker[] {
  return drawn(view).flatMap((c) =>
    c.anchor === c.head
      ? []
      : RectangleMarker.forRange(view, `cm-peerSelection cm-peer-${c.colour}`, EditorSelection.range(c.anchor, c.head)),
  );
}

const update = (u: ViewUpdate) =>
  u.docChanged || u.startState.field(remoteCursorField) !== u.state.field(remoteCursorField);

/** Draws the cursors in layers over and under the text, so nothing in the text itself changes. */
export const remoteCursors: Extension = [
  remoteCursorField,
  layer({ above: true, class: "cm-peerCarets", markers: carets, update }),
  layer({ above: false, class: "cm-peerSelections", markers: selections, update }),
  EditorView.baseTheme({
    ".cm-peerCarets, .cm-peerSelections": { pointerEvents: "none" },
    ".cm-peerCaret": { borderLeft: "2px solid var(--peer)", marginLeft: "-1px" },
    ".cm-peerCaret span": {
      position: "absolute",
      bottom: "100%",
      left: "-2px",
      maxWidth: "12em",
      padding: "0 4px",
      borderRadius: "3px",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      font: "11px/16px var(--font-sans)",
      color: "#fff",
      backgroundColor: "var(--peer)",
      // Reduced motion (globals.css) makes the fade instant; the name still stays up as long.
      animation: "cm-peerName .3s forwards",
    },
    ".cm-peerCaret-below span": { top: "100%", bottom: "auto" },
    ".cm-peerCaret-left span": { left: "auto", right: "0" },
    "@keyframes cm-peerName": { to: { opacity: 0, visibility: "hidden" } },
    ".cm-peerSelection": { backgroundColor: "color-mix(in srgb, var(--peer) 22%, transparent)" },
    ...Object.fromEntries(PEER_COLOURS.map((c, i) => [`.cm-peer-${i}`, { "--peer": c }])),
  }),
];
