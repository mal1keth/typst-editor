import { useRef, useEffect, memo, type RefObject } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { bindEditor, collabEditorExtension, notePresyncSave, type EditorBinding } from "@/lib/collaboration/editor-binding";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";
import { paperTheme, paperHighlight, typstLanguage } from "./editorTheme";

export interface EditorHandle {
  /** The editor's text was just sent in an HTTP save before the collaboration's first sync. */
  notePresyncSave(text: string): void;
}

interface EditorPanelProps {
  initialContent: string;
  onChange: (content: string) => void;
  readOnly?: boolean;
  collab?: CollabState | null;
  handleRef?: RefObject<EditorHandle | null>;
}

// React.memo prevents this component from re-rendering when parent state
// changes (e.g. compiler results, pages, artifactContent). Only re-renders
// when initialContent, onChange identity or collab changes. Since onChange uses the
// onChangeRef pattern, it stays stable — so the editor is fully isolated
// from compilation/preview updates.
export const EditorPanel = memo(function EditorPanel({ initialContent, onChange, readOnly = false, collab, handleRef }: EditorPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const bindingRef = useRef<EditorBinding | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!containerRef.current) return;

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        onChangeRef.current(update.state.doc.toString());
      }
    });

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        bracketMatching(),
        indentOnInput(),
        paperTheme,
        paperHighlight,
        typstLanguage(),
        collabEditorExtension(),
        keymap.of([...defaultKeymap, indentWithTab]),
        updateListener,
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
        // Named, and reachable with Tab even when read-only (not editable).
        EditorView.contentAttributes.of({ "aria-label": "Code", tabindex: "0" }),
        EditorView.theme({
          "&": { height: "100%" },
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

    const handle: EditorHandle = {
      notePresyncSave: (text) => {
        if (viewRef.current) notePresyncSave(viewRef.current, text);
      },
    };
    if (handleRef) handleRef.current = handle;

    return () => {
      bindingRef.current?.destroy();
      bindingRef.current = null;
      if (handleRef && handleRef.current === handle) handleRef.current = null;
      view.destroy();
      viewRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !collab) return;
    const binding = bindEditor(view, textSource(collab));
    bindingRef.current = binding;
    return () => {
      binding.destroy();
      if (bindingRef.current === binding) bindingRef.current = null;
    };
  }, [collab]);

  return <div ref={containerRef} className="h-full w-full bg-surface" />;
});
