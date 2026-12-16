import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from "@codemirror/view";

const FLASH_MS = 1000;

/** Flash the line starting at this position (`null` clears it). */
export const setJumpLine = StateEffect.define<number | null>();

const lineDeco = Decoration.line({ class: "cm-jumpTarget" });

const jumpField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setJumpLine)) continue;
      if (e.value === null) {
        value = Decoration.none;
      } else {
        const from = tr.state.doc.lineAt(Math.min(e.value, tr.state.doc.length)).from;
        const cur = value.size ? value.iter().from : -1;
        // A repeat jump to a line still flashing keeps its animation.
        if (cur !== from) value = Decoration.set([lineDeco.range(from)]);
      }
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** One timer clears the flash 1000 ms after the latest jump; cleared on destroy. */
const clearTimer = ViewPlugin.fromClass(
  class {
    timer: ReturnType<typeof setTimeout> | null = null;
    constructor(readonly view: EditorView) {}
    update(u: import("@codemirror/view").ViewUpdate) {
      if (!u.transactions.some((t) => t.effects.some((e) => e.is(setJumpLine) && e.value !== null))) return;
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.view.dispatch({ effects: setJumpLine.of(null) });
      }, FLASH_MS);
    }
    destroy() {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
    }
  },
);

const theme = EditorView.baseTheme({
  ".cm-line.cm-jumpTarget": { position: "relative" },
  ".cm-line.cm-jumpTarget::after": {
    content: '""',
    position: "absolute",
    inset: "0",
    pointerEvents: "none",
    backgroundColor: "color-mix(in srgb, var(--accent) 12%, transparent)",
    animation: "cm-jumpTarget 1000ms linear both",
  },
  "@keyframes cm-jumpTarget": { "0%, 40%": { opacity: "1" }, "100%": { opacity: "0" } },
  "@media (prefers-reduced-motion: reduce)": {
    ".cm-line.cm-jumpTarget::after": { animation: "none" },
  },
});

export function jumpHighlight(): Extension {
  return [jumpField, clearTimer, theme];
}
