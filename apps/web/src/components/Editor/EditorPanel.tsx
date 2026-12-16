import { useRef, useEffect, memo, type RefObject } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { bindEditor, isLocalUpdate, notePresyncSave, type EditorBinding } from "@/lib/collaboration/editor-binding";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";
import { editorExtensions } from "./editorExtensions";

export interface EditorHandle {
  /** The editor's text was just sent in an HTTP save before the collaboration's first sync. */
  notePresyncSave(text: string): void;
}

interface EditorPanelProps {
  initialContent: string;
  onChange: (content: string, local: boolean) => void;
  /** The binding failed and the editor was made read-only. */
  onSyncLost?: () => void;
  /** Edits made before connecting could not be merged; the text is this tab's version. */
  onUnmergedEdits?: (text: string) => void;
  readOnly?: boolean;
  collab?: CollabState | null;
  handleRef?: RefObject<EditorHandle | null>;
}

// React.memo prevents this component from re-rendering when parent state
// changes (e.g. compiler results, pages, artifactContent). Only re-renders
// when initialContent, onChange identity or collab changes. Since onChange uses the
// onChangeRef pattern, it stays stable — so the editor is fully isolated
// from compilation/preview updates.
export const EditorPanel = memo(function EditorPanel({ initialContent, onChange, onSyncLost, onUnmergedEdits, readOnly = false, collab, handleRef }: EditorPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const bindingRef = useRef<EditorBinding | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSyncLostRef = useRef(onSyncLost);
  onSyncLostRef.current = onSyncLost;
  const onUnmergedRef = useRef(onUnmergedEdits);
  onUnmergedRef.current = onUnmergedEdits;

  useEffect(() => {
    if (!containerRef.current) return;

    const state = EditorState.create({
      doc: initialContent,
      extensions: editorExtensions({
        readOnly,
        onUpdate: (u) => {
          if (u.docChanged) onChangeRef.current(u.state.doc.toString(), isLocalUpdate(u));
        },
      }),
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
    const binding = bindEditor(view, textSource(collab), {
      onError: () => onSyncLostRef.current?.(),
      onUnmerged: (text) => onUnmergedRef.current?.(text),
    });
    bindingRef.current = binding;
    return () => {
      binding.destroy();
      if (bindingRef.current === binding) bindingRef.current = null;
    };
  }, [collab]);

  return <div ref={containerRef} className="h-full w-full bg-surface" />;
});
