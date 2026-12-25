import type { KeyBinding } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import { applyFormat, toggleCommentIsolated } from "./formatRun";
import { bold, italic, underline, setHeading, type FormatFn } from "./formatCommands";

function run(fn: FormatFn) {
  return (view: EditorView): boolean => {
    const r = applyFormat(view, fn);
    if (r.status === "refused") {
      view.dom.dispatchEvent(new CustomEvent("tp-format-refused", { bubbles: true, detail: { reason: r.reason } }));
    }
    return true;
  };
}

export const formatKeymap: KeyBinding[] = [
  { key: "Mod-/", run: toggleCommentIsolated },
  { key: "Mod-b", run: run(bold) },
  { key: "Mod-i", run: run(italic) },
  { key: "Mod-u", run: run(underline) },
  ...([0, 1, 2, 3, 4, 5, 6] as const).map((n) => ({ key: `Mod-Alt-${n}`, run: run((s) => setHeading(s, n)) })),
];
