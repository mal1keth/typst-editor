import type { KeyBinding } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import { applyFormatDetailed, toggleCommentIsolated } from "./formatRun";
import { bold, italic, underline, setHeading, type FormatFn } from "./formatCommands";

function run(fn: FormatFn) {
  return (view: EditorView): boolean => {
    const r = applyFormatDetailed(view, fn);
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
  { key: "Mod-Alt-0", run: run((s) => setHeading(s, 0)) },
  { key: "Mod-Alt-1", run: run((s) => setHeading(s, 1)) },
  { key: "Mod-Alt-2", run: run((s) => setHeading(s, 2)) },
  { key: "Mod-Alt-3", run: run((s) => setHeading(s, 3)) },
];
