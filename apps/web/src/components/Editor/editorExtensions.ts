import { EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { collabEditorExtension } from "@/lib/collaboration/editor-binding";
import { KBD_NAV_CLASS } from "@/lib/keyboardNav";
import { editorSearch } from "./editorSearch";
import { paperTheme, paperHighlight, typstLanguage } from "./editorTheme";

/** The editor's extension list: used by the app and by every test that builds a bound editor. */
export function editorExtensions(opts: {
  readOnly: boolean;
  onUpdate?: (update: ViewUpdate) => void;
}): Extension[] {
  return [
    lineNumbers(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    bracketMatching(),
    indentOnInput(),
    paperTheme,
    paperHighlight,
    typstLanguage(),
    collabEditorExtension(),
    editorSearch(),
    // Mod-Enter compiles (EditorLayout); here it would also put an empty line into the text.
    keymap.of([...defaultKeymap.filter((b) => b.key !== "Mod-Enter"), indentWithTab]),
    EditorView.updateListener.of((u) => opts.onUpdate?.(u)),
    EditorState.readOnly.of(opts.readOnly),
    EditorView.editable.of(!opts.readOnly),
    // Named, and reachable with Tab even when read-only (not editable).
    EditorView.contentAttributes.of({ "aria-label": "Code", tabindex: "0" }),
    EditorView.theme({
      "&": { height: "100%" },
      ".cm-scroller": { overflow: "auto" },
      // CodeMirror's own dotted focus outline is clipped by the panel;
      // draw the app's focus ring inside the pane instead, and only after
      // Tab navigation (`kbd-nav` on <html>, see lib/keyboardNav.ts): a
      // contenteditable matches :focus-visible on a click too.
      "&.cm-focused": { outline: "none" },
      [`html.${KBD_NAV_CLASS} &:has(.cm-content:focus-visible)`]: {
        outline: "2px solid var(--accent)",
        outlineOffset: "-2px",
      },
    }),
  ];
}
