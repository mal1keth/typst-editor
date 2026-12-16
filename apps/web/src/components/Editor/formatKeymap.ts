import type { KeyBinding } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import { bold, italic, underline, setHeading, type FormatFn } from "./formatCommands";
import { isRefusal } from "./formatResult";

function run(fn: FormatFn) {
  return (view: EditorView): boolean => {
    const spec = fn(view.state);
    // SWARM-PATCH(V-02): commands now return FormatResult; dispatch only specs (V-04 adds the refusal UI).
    if (spec && !isRefusal(spec)) view.dispatch(spec);
    return true;
  };
}

export const formatKeymap: KeyBinding[] = [
  { key: "Mod-b", run: run(bold) },
  { key: "Mod-i", run: run(italic) },
  { key: "Mod-u", run: run(underline) },
  { key: "Mod-Alt-0", run: run((s) => setHeading(s, 0)) },
  { key: "Mod-Alt-1", run: run((s) => setHeading(s, 1)) },
  { key: "Mod-Alt-2", run: run((s) => setHeading(s, 2)) },
  { key: "Mod-Alt-3", run: run((s) => setHeading(s, 3)) },
];
