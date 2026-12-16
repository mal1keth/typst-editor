import { useRef, useEffect, memo, type RefObject } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { bindEditor, isLocalUpdate, notePresyncSave, type EditorBinding } from "@/lib/collaboration/editor-binding";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";
import { editorExtensions } from "./editorExtensions";
import { jumpHighlight, setJumpLine } from "./jumpHighlight";
import { jumpAnnotation } from "@/lib/jump";
import { mapOffset } from "@/lib/textMap";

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
  /** Move the cursor to this offset of the text the preview was compiled from. */
  jumpTo?: { offset: number; compiledText: string; seq: number } | null;
  onJumpApplied?: (seq: number) => void;
  /** The user moved the cursor (click or keys, not typing or a jump). */
  onCursorActivity?: (offset: number, text: string) => void;
}

// React.memo prevents this component from re-rendering when parent state
// changes (e.g. compiler results, pages, artifactContent). Only re-renders
// when initialContent, onChange identity or collab changes. Since onChange uses the
// onChangeRef pattern, it stays stable — so the editor is fully isolated
// from compilation/preview updates.
export const EditorPanel = memo(function EditorPanel({ initialContent, onChange, onSyncLost, onUnmergedEdits, readOnly = false, collab, handleRef, jumpTo, onJumpApplied, onCursorActivity }: EditorPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const bindingRef = useRef<EditorBinding | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSyncLostRef = useRef(onSyncLost);
  onSyncLostRef.current = onSyncLost;
  const onJumpAppliedRef = useRef(onJumpApplied);
  onJumpAppliedRef.current = onJumpApplied;
  const onCursorRef = useRef(onCursorActivity);
  onCursorRef.current = onCursorActivity;
  const onUnmergedRef = useRef(onUnmergedEdits);
  onUnmergedRef.current = onUnmergedEdits;

  useEffect(() => {
    if (!containerRef.current) return;

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        editorExtensions({
          readOnly,
          onUpdate: (u) => {
            if (u.docChanged) onChangeRef.current(u.state.doc.toString(), isLocalUpdate(u));
            if (
              u.selectionSet &&
              onCursorRef.current &&
              u.transactions.some((t) => t.isUserEvent("select")) &&
              !u.transactions.some((t) => t.annotation(jumpAnnotation))
            ) {
              onCursorRef.current(u.state.selection.main.head, u.state.doc.toString());
            }
          },
        }),
        jumpHighlight(),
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

  // Declared after the binding effect so its own sync transaction runs first.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTo) return;
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    const apply = () => {
      if (cancelled || viewRef.current !== view) return;
      const pos = mapOffset(jumpTo.compiledText, view.state.doc.toString(), jumpTo.offset);
      view.dispatch({
        selection: { anchor: pos },
        effects: [EditorView.scrollIntoView(pos, { y: "center" }), setJumpLine.of(pos)],
        annotations: jumpAnnotation.of(true),
      });
      view.focus();
      onJumpAppliedRef.current?.(jumpTo.seq);
    };
    if (!collab) {
      apply();
    } else {
      const src = textSource(collab);
      if (src.synced()) {
        apply();
      } else {
        unsubscribe = src.onSync(() => {
          if (!src.synced()) return;
          unsubscribe?.();
          unsubscribe = null;
          queueMicrotask(apply);
        });
      }
    }
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [jumpTo, collab]);

  return <div ref={containerRef} className="h-full w-full bg-surface" />;
});
