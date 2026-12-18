import type { EditorView } from "@codemirror/view";
import { isRefusal } from "./formatResult";
import type { FormatFn } from "./formatCommands";

/**
 * Runs a format command on `view` and dispatches its result. Returns "refused" for a refusal (nothing dispatched),
 * "none" when the command did nothing, "applied" otherwise.
 */
export function applyFormat(view: EditorView, fn: FormatFn): "applied" | "none" | "refused" {
  const res = fn(view.state);
  if (res === null) return "none";
  if (isRefusal(res)) return "refused";
  view.dispatch(res);
  return "applied";
}
