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
  /** Collaboration will be set up (a `collab` may not have arrived yet); a jump waits for it. */
  collabExpected?: boolean;
  handleRef?: RefObject<EditorHandle | null>;
  /** Move the cursor to this offset of the text the preview was compiled from. */
  jumpTo?: { offset: number; compiledText: string; seq: number; focus: boolean } | null;
  onJumpApplied?: (seq: number) => void;
  /** The user moved the cursor (click or keys, not typing or a jump). */
  onCursorActivity?: (offset: number, getText: () => string) => void;
}

// React.memo prevents this component from re-rendering when parent state
// changes (e.g. compiler results, pages, artifactContent). Only re-renders
// when initialContent, onChange identity or collab changes. Since onChange uses the
// onChangeRef pattern, it stays stable — so the editor is fully isolated
// from compilation/preview updates.
export const EditorPanel = memo(function EditorPanel({ initialContent, onChange, onSyncLost, onUnmergedEdits, readOnly = false, collab, collabExpected = false, handleRef, jumpTo, onJumpApplied, onCursorActivity }: EditorPanelProps) {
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
  const userActivityRef = useRef<() => void>(() => {});
  const arrivedRef = useRef<{ seq: number; at: number } | null>(null);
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
            if (u.docChanged) {
              const local = isLocalUpdate(u);
              if (local) userActivityRef.current();
              onChangeRef.current(u.state.doc.toString(), local);
            }
            if (
              u.selectionSet &&
              u.transactions.some((t) => t.isUserEvent("select")) &&
              !u.transactions.some((t) => t.annotation(jumpAnnotation))
            ) {
              userActivityRef.current();
              const v = u.view;
              onCursorRef.current?.(u.state.selection.main.head, () => v.state.doc.toString());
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
    let done = false;
    // The 2000 ms fallback placed the jump before the first sync; waiting to re-place it on sync.
    let replacing = false;
    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      const wasReplacing = replacing;
      done = true;
      replacing = false;
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearTimeout(timer);
      timer = null;
      if (userActivityRef.current === cancel) userActivityRef.current = () => {};
      if (wasReplacing) onJumpAppliedRef.current?.(jumpTo.seq);
    };
    // Any local edit or select event cancels the pending jump.
    const cancel = () => {
      if (done) return;
      cleanup();
      onJumpAppliedRef.current?.(jumpTo.seq); // drop it so a later collab change cannot revive it
    };
    const place = (first: boolean) => {
      const pos = mapOffset(jumpTo.compiledText, view.state.doc.toString(), jumpTo.offset);
      view.dispatch({
        selection: { anchor: pos },
        effects: first ? [EditorView.scrollIntoView(pos, { y: "center" }), setJumpLine.of(pos)] : [EditorView.scrollIntoView(pos, { y: "center" })],
        annotations: jumpAnnotation.of(true),
      });
      if (first && jumpTo.focus) view.focus();
    };
    const apply = (fallback = false) => {
      if (done || viewRef.current !== view) return;
      if (view.composing) {
        cancel();
        return;
      }
      if (fallback && collab && !textSource(collab).synced()) {
        // Keep the onSync subscription; re-place once on the first sync.
        if (timer) clearTimeout(timer);
        timer = null;
        replacing = true;
        place(true);
        return;
      }
      cleanup();
      place(true);
      onJumpAppliedRef.current?.(jumpTo.seq);
    };
    const replace = () => {
      if (done || !replacing || viewRef.current !== view) return;
      if (view.composing) {
        cancel();
        return;
      }
      cleanup();
      place(false);
      onJumpAppliedRef.current?.(jumpTo.seq);
    };
    userActivityRef.current = cancel;
    // Offline or slow sockets still get the jump, 2000 ms after it arrived (not after each re-run).
    if (arrivedRef.current?.seq !== jumpTo.seq) arrivedRef.current = { seq: jumpTo.seq, at: Date.now() };
    timer = setTimeout(() => apply(true), Math.max(0, arrivedRef.current.at + 2000 - Date.now()));
    if (!collab) {
      if (!collabExpected) apply();
    } else {
      const src = textSource(collab);
      if (src.synced()) {
        apply();
      } else {
        unsubscribe = src.onSync(() => {
          if (!src.synced()) return;
          unsubscribe?.();
          unsubscribe = null;
          queueMicrotask(replacing ? replace : apply);
        });
      }
    }
    return cleanup;
  }, [jumpTo, collab, collabExpected]);

  return <div ref={containerRef} className="h-full w-full bg-surface" />;
});
