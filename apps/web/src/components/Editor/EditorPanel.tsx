import { useRef, useEffect, useState, useCallback, memo, type RefObject } from "react";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { ySyncAnnotation } from "y-codemirror.next";
import { EditorView, keymap } from "@codemirror/view";
import { bindAnnotation, bindEditor, isLocalUpdate, notePresyncSave, type EditorBinding } from "@/lib/collaboration/editor-binding";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";
import { openSearchPanel } from "@codemirror/search";
import { editorExtensions } from "./editorExtensions";
import { FormatBar } from "./FormatBar";
import { formatKeymap } from "./formatKeymap";
import { editorPrefs } from "./editorPrefs";
import { typstComplete, type ProjectPaths } from "./typstComplete";
import { useProjectStore } from "@/stores/projectStore";
import { clearMarks, commentAt, commentMarks, placeMarks, selectedPlace, selectMark, type CommentPlace, type CommentsInEditor, type MarkMemory } from "./commentMarks";
import { jumpHighlight } from "./jumpHighlight";
import { jumpAnnotation } from "@/lib/jump";
import type { JumpReplacement } from "./jumpReplacement";
import { applyJump, createSyncRelay } from "./applyJump";

export interface EditorHandle {
  /** The editor's text was just sent in an HTTP save before the collaboration's first sync. */
  notePresyncSave(text: string): void;
  /** Insert text at an offset as one ordinary change, leaving the cursor after it. */
  insertText(at: number, text: string): void;
  openFind(): void;
  cursor(): number;
  /** The selection as the place of a new comment, or the thread the cursor is in. */
  commentTarget(): { place: CommentPlace | null; thread: number | null };
}

/** How long after a change the marks are placed again; until then they move with the text. */
const PLACE_MARKS_MS = 500;

interface EditorPanelProps {
  initialContent: string;
  onChange: (content: string, local: boolean) => void;
  /** The binding failed and the editor was made read-only. */
  onSyncLost?: () => void;
  /** Edits made before connecting could not be merged; the text is this tab's version. */
  onUnmergedEdits?: (text: string) => void;
  readOnly?: boolean;
  /** Only the binding's own and remote changes apply; typing and commands are dropped (D-043). */
  locked?: boolean;
  /** Input was blocked by the lock (typing, paste, drop, or a dropped command) (D-044). */
  onLockedInput?: () => void;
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
  /** The format bar's button that scrolls the preview to the cursor. */
  onShowInPreview?: (offset: number, getText: () => string) => void;
  /** What `@` can name in the project's other files. */
  otherReferences?: () => Promise<string[]>;
  /** Families of the project's own fonts. */
  projectFonts?: string[];
  /** The file's comments; unset for those who may not see them. */
  comments?: CommentsInEditor;
  /** Image files were pasted or dropped at this offset; the handler takes them over. */
  onPasteFiles?: (files: File[], pos: number) => void;
}

function imageFiles(data: DataTransfer | null): File[] {
  return data ? Array.from(data.files).filter((f) => f.type.startsWith("image/")) : [];
}

function projectPaths(): ProjectPaths {
  const { currentProject, activeFilePath } = useProjectStore.getState();
  return { paths: currentProject?.files.filter((f) => !f.isDirectory).map((f) => f.path) ?? [], active: activeFilePath ?? "" };
}

// React.memo prevents this component from re-rendering when parent state
// changes (e.g. compiler results, pages, artifactContent). Only re-renders
// when initialContent, onChange identity or collab changes. Since onChange uses the
// onChangeRef pattern, it stays stable — so the editor is fully isolated
// from compilation/preview updates.
function lockExtensions(locked: boolean, notify: () => void, notifySync: () => void) {
  return locked
    ? [
        EditorState.readOnly.of(true),
        Prec.highest(
          EditorState.changeFilter.of(
            (tr) => {
              if (tr.annotation(bindAnnotation) === true || tr.annotation(ySyncAnnotation) !== undefined) return true;
              if (!tr.changes.empty) notify();
              return false;
            },
          ),
        ),
        EditorView.domEventHandlers({
          beforeinput: () => {
            notifySync();
            return false;
          },
        }),
      ]
    : [];
}

export const EditorPanel = memo(function EditorPanel({ initialContent, onChange, onSyncLost, onUnmergedEdits, readOnly = false, locked = false, onLockedInput, collab, collabExpected = false, handleRef, jumpTo, onJumpApplied, onCursorActivity, onShowInPreview, otherReferences, projectFonts, comments, onPasteFiles }: EditorPanelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const bindingRef = useRef<EditorBinding | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSyncLostRef = useRef(onSyncLost);
  onSyncLostRef.current = onSyncLost;
  const onJumpAppliedRef = useRef(onJumpApplied);
  onJumpAppliedRef.current = onJumpApplied;
  const onPasteFilesRef = useRef(onPasteFiles);
  onPasteFilesRef.current = onPasteFiles;
  const hasPasteHandler = !!onPasteFiles;
  const onCursorRef = useRef(onCursorActivity);
  onCursorRef.current = onCursorActivity;
  const userActivityRef = useRef<() => void>(() => {});
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const collabRef = useRef(collab);
  collabRef.current = collab;
  const textChangedRef = useRef<(local: boolean) => void>(() => {});
  const placeRef = useRef(() => {});
  // A jump placed before the first sync, waiting to be re-placed then (D-036, D-037).
  const replRef = useRef<JumpReplacement | null>(null);
  const appliedRef = useRef<{ view: EditorView; seq: number } | null>(null);
  const [relay] = useState(createSyncRelay);
  const [lockCompartment] = useState(() => new Compartment());
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const onLockedInputRef = useRef(onLockedInput);
  onLockedInputRef.current = onLockedInput;
  const notifyLocked = useCallback(() => {
    queueMicrotask(() => onLockedInputRef.current?.());
  }, []);
  const notifyLockedSync = useCallback(() => {
    onLockedInputRef.current?.();
  }, []);
  const onUnmergedRef = useRef(onUnmergedEdits);
  onUnmergedRef.current = onUnmergedEdits;

  useEffect(() => {
    if (!containerRef.current) return;

    const state = EditorState.create({
      doc: initialContent,
      extensions: [
        // Format shortcuts (Mod-b/i/u, Mod-Alt-0..6) win over the default keymap.
        ...(readOnly ? [] : [Prec.high(keymap.of(formatKeymap)), typstComplete(() => (lockedRef.current ? null : projectPaths()))]),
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
        editorPrefs(readOnly),
        jumpHighlight(),
        ...(readOnly
          ? []
          : [
              commentMarks({ pick: (id) => commentsRef.current?.onPick(id), changed: (local) => textChangedRef.current(local) }),
              keymap.of([{ key: "Mod-Alt-m", run: () => !!commentsRef.current && (commentsRef.current.onComment(), true) }]),
            ]),
        lockCompartment.of(lockExtensions(lockedRef.current, notifyLocked, notifyLockedSync)),
        ...(hasPasteHandler
          ? [
              EditorView.domEventHandlers({
                paste: (e, v) => {
                  // A locked editor (instant open, not yet verified) takes no input (D-044).
                  if (lockedRef.current) return false;
                  const files = imageFiles(e.clipboardData);
                  if (!files.length || !onPasteFilesRef.current) return false;
                  e.preventDefault();
                  onPasteFilesRef.current(files, v.state.selection.main.head);
                  return true;
                },
                drop: (e, v) => {
                  if (lockedRef.current) return false;
                  const files = imageFiles(e.dataTransfer);
                  if (!files.length || !onPasteFilesRef.current) return false;
                  e.preventDefault();
                  const pos =
                    v.posAtCoords({ x: e.clientX, y: e.clientY }) ?? v.state.selection.main.head;
                  onPasteFilesRef.current(files, pos);
                  return true;
                },
              }),
            ]
          : []),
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
      insertText: (at, text) => {
        const v = viewRef.current;
        if (!v) return;
        const pos = Math.max(0, Math.min(at, v.state.doc.length));
        v.dispatch({
          changes: { from: pos, insert: text },
          selection: { anchor: pos + text.length },
          userEvent: "input.paste",
        });
      },
      openFind: () => {
        if (viewRef.current) openSearchPanel(viewRef.current);
      },
      cursor: () => viewRef.current?.state.selection.main.head ?? 0,
      commentTarget: () => {
        const v = viewRef.current;
        const c = collabRef.current;
        if (!v || !c) return { place: null, thread: null };
        const place = selectedPlace(v, textSource(c));
        return { place, thread: place ? null : commentAt(v, v.state.selection.main.head) };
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
    viewRef.current?.dispatch({ effects: lockCompartment.reconfigure(lockExtensions(locked, notifyLocked, notifyLockedSync)) });
  }, [locked, lockCompartment, notifyLocked]);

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

  const markMemoryRef = useRef<{ of: typeof collab } & MarkMemory>(null);
  const threads = comments?.threads;
  // After the binding effect too: the marks need the shared text in the editor.
  useEffect(() => {
    const view = viewRef.current;
    if (view && !threads) clearMarks(view);
    if (!view || !collab || !threads) return;
    const source = textSource(collab);
    if (markMemoryRef.current?.of !== collab) markMemoryRef.current = { of: collab, anchors: new Map(), changed: false, edited: false };
    const memory = markMemoryRef.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const placeIn = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(place, ms);
    };
    const place = () => {
      clearTimeout(timer);
      const on = commentsRef.current;
      const placed = on && placeMarks(view, source, threads, memory, on.onMoved);
      if (!placed) return;
      on.onPlaced([...placed].sort(([, a], [, b]) => a.from - b.from).map(([id]) => id));
      if (!on.reveal) return;
      on.onRevealed();
      const at = placed.get(on.reveal.id);
      if (!at) return;
      view.dispatch({ selection: { anchor: at.from }, effects: EditorView.scrollIntoView(at.from, { y: "center" }) });
      if (on.reveal.focus) view.focus();
    };
    textChangedRef.current = (local) => {
      memory.changed = true;
      memory.edited ||= local;
      placeIn(PLACE_MARKS_MS);
    };
    placeRef.current = place;
    const stop = source.onSync(() => placeIn(0));
    place();
    return () => {
      clearTimeout(timer);
      stop();
      textChangedRef.current = placeRef.current = () => {};
      commentsRef.current?.onPlaced(null);
    };
  }, [collab, threads]);
  const reveal = comments?.reveal;
  useEffect(() => {
    if (reveal) placeRef.current();
  }, [reveal]);
  const selectedThread = comments?.selected ?? null;
  useEffect(() => viewRef.current?.dispatch({ effects: selectMark.of(selectedThread) }), [selectedThread]);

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
      {!readOnly && <FormatBar getView={() => viewRef.current} otherReferences={otherReferences} projectFonts={projectFonts} onShowInPreview={onShowInPreview} onComment={comments?.onComment} />}
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-hidden rounded-card border border-hairline bg-surface"
      />
    </div>
  );
});
