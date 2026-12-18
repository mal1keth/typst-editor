import { isolateHistory, toggleComment } from "@codemirror/commands";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { isRefusal } from "./formatResult";
import type { FormatFn } from "./formatCommands";

/**
 * Runs a format command on `view` and dispatches its result. Returns "refused" for a refusal (nothing dispatched),
 * "none" when the command did nothing, "applied" otherwise.
 */
export function applyFormat(view: EditorView, fn: FormatFn): "applied" | "none" | "refused" {
  return applyFormatDetailed(view, fn).status;
}

/** As applyFormat, but a refusal also carries its internal reason (for refusalMessage). */
export function applyFormatDetailed(
  view: EditorView,
  fn: FormatFn,
): { status: "applied" | "none" | "refused"; reason?: string } {
  const res = fn(view.state);
  if (res === null) return { status: "none" };
  if (isRefusal(res)) return { status: "refused", reason: res.reason };
  view.dispatch(res);
  return { status: "applied" };
}

/** The comment button / Mod-/: toggleComment with its transaction isolated, so it is its own undo step. */
export function toggleCommentIsolated(view: EditorView): boolean {
  return toggleComment({
    state: view.state,
    dispatch: (tr) =>
      view.dispatch({
        changes: tr.changes,
        selection: tr.selection,
        effects: tr.effects,
        userEvent: tr.annotation(Transaction.userEvent),
        annotations: isolateHistory.of("full"),
        scrollIntoView: tr.scrollIntoView,
      }),
  });
}
