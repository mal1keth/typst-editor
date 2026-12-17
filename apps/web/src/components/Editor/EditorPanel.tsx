import { useRef, useEffect, useState, memo, type RefObject } from "react";
import { EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { bindEditor, isLocalUpdate, notePresyncSave, type EditorBinding } from "@/lib/collaboration/editor-binding";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";
import { editorExtensions } from "./editorExtensions";
import { FormatBar } from "./FormatBar";
import { formatKeymap } from "./formatKeymap";
import { jumpHighlight } from "./jumpHighlight";
import { jumpAnnotation } from "@/lib/jump";
import type { JumpReplacement } from "./jumpReplacement";
import { applyJump, createSyncRelay } from "./applyJump";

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
  /** Collaboration will be set up (a `collab` may not have arrived yet); a jump placed
   * before its first sync is re-placed then. */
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
  // A jump placed before the first sync, waiting to be re-placed then (D-036, D-037).
  const replRef = useRef<JumpReplacement | null>(null);
  const appliedRef = useRef<{ view: EditorView; seq: number } | null>(null);
  const [relay] = useState(createSyncRelay);
  const onUnmergedRef = useRef(onUnmergedEdits);
  onUnmergedRef.current = onUnmergedEdits;

  useEffect(() => {
    if (!containerRef.current) return;

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        // Format shortcuts (Mod-b/i/u, Mod-Alt-0..3) win over the default keymap.
        ...(readOnly ? [] : [Prec.high(keymap.of(formatKeymap))]),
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
        // Round the editor's corners to sit inside the card border.
        EditorView.theme({ "&": { borderRadius: "calc(var(--radius-card) - 1px)" } }),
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
      replRef.current?.end();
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
    const detach = relay.attach(textSource(collab));
    return () => {
      detach();
      binding.destroy();
      if (bindingRef.current === binding) bindingRef.current = null;
    };
  }, [collab, relay]);

  // Declared after the binding effect so its own sync transaction runs first. The jump is placed at once and
  // re-placed on the first sync (D-037).
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpTo) return;
    if (appliedRef.current?.view === view && appliedRef.current.seq === jumpTo.seq) return;
    replRef.current?.end(); // a new jump supersedes any waiting re-placement
    const { replacement } = applyJump({
      view,
      offset: jumpTo.offset,
      compiledText: jumpTo.compiledText,
      focus: jumpTo.focus,
      source: collabExpected ? relay.source : null,
      onEnd: () => {
        if (replRef.current === replacement) replRef.current = null;
        if (userActivityRef.current === endThis) userActivityRef.current = () => {};
      },
    });
    const endThis = () => replacement?.end();
    if (replacement) {
      replRef.current = replacement;
      userActivityRef.current = endThis;
    }
    appliedRef.current = { view, seq: jumpTo.seq };
    onJumpAppliedRef.current?.(jumpTo.seq);
  }, [jumpTo, collabExpected, relay]);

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
