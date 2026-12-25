import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";

const theme = EditorView.theme({
  ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--ink)" },
  ".cm-panels-top": { borderBottom: "1px solid var(--hairline)" },
  ".cm-panel.cm-search": {
    padding: "4px 36px 4px 8px",
    font: "13px var(--font-sans)",
    "& input, & button, & label": { margin: "2px 5px 2px 0" },
    "& label": { display: "inline-block", lineHeight: "28px", fontSize: "inherit", color: "var(--muted)" },
    "& input[type=checkbox]": { margin: "0 4px 0 0", verticalAlign: "-2px", accentColor: "var(--accent)" },
    "& .cm-textfield, & .cm-button": {
      height: "28px",
      boxSizing: "border-box",
      border: "1px solid var(--control)",
      borderRadius: "var(--radius-control)",
      background: "var(--surface)",
      color: "inherit",
      fontSize: "inherit",
    },
    // Narrow enough for a phone to fit the buttons beside it.
    "& .cm-textfield": { width: "max(120px, min(170px, 100% - 200px))" },
    "& .cm-button:hover, & [name=close]:hover": {
      background: "color-mix(in srgb, var(--ink) 6%, var(--surface))",
    },
    "& [name=select]": { display: "none" },
    "& [name=close]": {
      top: "6px",
      right: "6px",
      width: "28px",
      height: "28px",
      borderRadius: "var(--radius-control)",
      fontSize: "18px",
    },
  },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--warning) 18%, transparent)" },
  ".cm-searchMatch-selected": { outline: "2px solid var(--warning)" },
  "@media (pointer: coarse)": {
    ".cm-panel.cm-search": {
      paddingRight: "52px",
      "& .cm-textfield, & .cm-button, & [name=close]": { height: "44px", minWidth: "44px" },
      // Below 16 px, phones zoom the page when a field gets focus.
      "& .cm-textfield": { fontSize: "16px" },
      "& label": { lineHeight: "44px" },
    },
  },
});

/** Find and replace in the open file (Mod-F): CodeMirror's own panel in the app's look. */
export function editorSearch(): Extension {
  return [
    search({ top: true, literal: true }),
    keymap.of([
      // Without the package's selection and go-to-line keys: the editor has one selection.
      ...searchKeymap.filter((b) => b.scope),
      // Mod-Enter compiles (EditorLayout); the panel would also take it as Enter and replace a match.
      { key: "Mod-Enter", scope: "search-panel", run: () => true },
    ]),
    EditorState.phrases.of({
      next: "Next",
      previous: "Prev",
      "match case": "Case",
      regexp: "Regex",
      "by word": "Word",
      replace: "Replace",
      "replace all": "Replace all",
      close: "Close",
    }),
    // Each replace is one undo step, apart from the typing around it.
    EditorState.transactionExtender.of((tr) =>
      tr.isUserEvent("input.replace") ? { annotations: isolateHistory.of("full") } : null,
    ),
    theme,
  ];
}
