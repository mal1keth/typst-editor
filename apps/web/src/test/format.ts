import { EditorSelection, EditorState } from "@codemirror/state";
import type { SelectionRange } from "@codemirror/state";
import { typstLanguage } from "@/components/Editor/editorTheme";
import type { FormatFn } from "@/components/Editor/formatCommands";
import { isRefusal } from "@/components/Editor/formatResult";
import { readText } from "./node";

/** An editor state from marker notation: ‹ › wrap a selection range, ‸ is an empty cursor. Several ranges are allowed. */
export function make(text: string): EditorState {
  let doc = "";
  let open = -1;
  const ranges: SelectionRange[] = [];
  for (const ch of text) {
    if (ch === "‹") open = doc.length;
    else if (ch === "›") ranges.push(EditorSelection.range(open, doc.length));
    else if (ch === "‸") ranges.push(EditorSelection.cursor(doc.length));
    else doc += ch;
  }
  return EditorState.create({
    doc,
    selection: EditorSelection.create(ranges),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  });
}

/** The state's text and selection in marker notation. */
export function render(state: EditorState): string {
  let out = "";
  let last = 0;
  const upTo = (pos: number) => {
    out += state.doc.sliceString(last, pos);
    last = pos;
  };
  for (const { from, to, empty } of state.selection.ranges) {
    upTo(from);
    out += empty ? "‸" : "‹";
    upTo(to);
    if (!empty) out += "›";
  }
  upTo(state.doc.length);
  return out;
}

/** What run() and docAfter() return for a refusal (D-039). */
export const REFUSED = "REFUSED";

/** Applies fn; returns the result in marker notation, null, or REFUSED. */
export function run(fn: FormatFn, text: string): string | null {
  const state = make(text);
  const spec = fn(state);
  if (spec === null) return null;
  if (isRefusal(spec)) return REFUSED;
  return render(state.update(spec).state);
}

/** Applies fn and returns only the document text (markers stripped), null or REFUSED. */
export function docAfter(fn: FormatFn, text: string): string | null {
  return run(fn, text)?.replace(/[‹›‸]/g, "") ?? null;
}

export const realisticReport = (): string =>
  readText(new URL("../components/Editor/__fixtures__/realistic-report.typ", import.meta.url));

/** Every word a double-click can select, as CodeMirror's wordAt finds them with the editor's language. */
export function wordsOf(doc: string): Array<{ from: number; to: number }> {
  const state = EditorState.create({ doc, extensions: [typstLanguage()] });
  const words = new Map<number, { from: number; to: number }>();
  for (let p = 0; p < doc.length; p++) {
    const w = state.wordAt(p);
    if (w && !words.has(w.from)) words.set(w.from, { from: w.from, to: w.to });
  }
  return [...words.values()];
}
