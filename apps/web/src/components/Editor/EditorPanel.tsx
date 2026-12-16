import { useRef, useEffect, memo } from "react";
import { EditorState, Prec, type ChangeSet } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { FormatBar } from "./FormatBar";
import { formatKeymap } from "./formatKeymap";
import { paperTheme, paperHighlight, typstLanguage } from "./editorTheme";

interface EditorPanelProps {
  initialContent: string;
  onChange: (content: string, changes: ChangeSet) => void;
  readOnly?: boolean;
}

// React.memo prevents this component from re-rendering when parent state
// changes (e.g. compiler results, pages, artifactContent). Only re-renders
// when initialContent or onChange identity changes. Since onChange uses the
// onChangeRef pattern, it stays stable — so the editor is fully isolated
// from compilation/preview updates.
export const EditorPanel = memo(function EditorPanel({ initialContent, onChange, readOnly = false }: EditorPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!containerRef.current) return;

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        onChangeRef.current(update.state.doc.toString(), update.changes);
      }
    });

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        history(),
        bracketMatching(),
        indentOnInput(),
        paperTheme,
        paperHighlight,
        typstLanguage(),
        ...(readOnly ? [] : [Prec.high(keymap.of(formatKeymap))]),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        updateListener,
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        // Named, and reachable with Tab even when read-only (not editable).
        EditorView.contentAttributes.of({ "aria-label": "Code", tabindex: "0" }),
        EditorView.theme({
          "&": { height: "100%", borderRadius: "calc(var(--radius-card) - 1px)" },
          ".cm-scroller": { overflow: "auto" },
          // CodeMirror's own dotted focus outline is clipped by the panel;
          // draw the app's focus ring inside the pane instead.
          "&.cm-focused": { outline: "none" },
          "&:has(.cm-content:focus-visible)": {
            outline: "2px solid var(--accent)",
            outlineOffset: "-2px",
          },
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex h-full w-full flex-col gap-2">
      {!readOnly && <FormatBar getView={() => viewRef.current} />}
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-hidden rounded-card border border-hairline bg-surface"
      />
    </div>
  );
});
