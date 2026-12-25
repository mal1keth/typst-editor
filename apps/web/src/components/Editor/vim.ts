import { drawSelection, EditorView } from "@codemirror/view";
import { CodeMirror, vim } from "@replit/codemirror-vim";
import { ySyncFacet, yUndoManagerKeymap } from "y-codemirror.next";

// Vim's undo and redo use CodeMirror's history, which a connected editor replaces with the shared document's.
for (const [name, key] of [["undo", "Mod-z"], ["redo", "Mod-y"]] as const) {
  const own = CodeMirror.commands[name]!;
  const shared = yUndoManagerKeymap.find((b) => b.key === key)!.run!;
  CodeMirror.commands[name] = (cm: CodeMirror) => {
    if (!cm.cm6.state.facet(ySyncFacet)) return own(cm);
    if (cm.curOp) cm.curOp.$changeStart = undefined;
    shared(cm.cm6);
    // Like the package's own: the cursor goes to the start of the change.
    const at = cm.curOp?.$changeStart;
    if (at != null) cm.cm6.dispatch({ selection: { anchor: at }, scrollIntoView: true });
  };
}

/** Loaded only when Vim mode is switched on. It hides the browser's own selection, so ours is drawn. */
export const vimMode = [
  vim({ status: true }),
  drawSelection(),
  EditorView.theme({
    ".cm-fat-cursor": { background: "var(--accent) !important", color: "var(--surface) !important" },
    "&:not(.cm-focused) .cm-fat-cursor": { background: "none !important", color: "transparent !important", outlineColor: "var(--accent) !important" },
  }),
];
