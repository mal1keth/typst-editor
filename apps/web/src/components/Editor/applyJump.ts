import { EditorView } from "@codemirror/view";
import { jumpAnnotation } from "@/lib/jump";
import { mapOffset } from "@/lib/textMap";
import { setJumpLine } from "./jumpHighlight";
import { startJumpReplacement, type JumpReplacement, type SyncSource } from "./jumpReplacement";

export interface SyncRelay {
  /** Sync events of whichever source is attached; synced() is false while none is. */
  readonly source: SyncSource;
  /** Forwards `src`'s sync events until the returned detach is called. */
  attach(src: SyncSource): () => void;
}

export function createSyncRelay(): SyncRelay {
  const listeners = new Set<() => void>();
  let current: { src: SyncSource; unsubscribe: () => void } | null = null;

  const emit = () => {
    for (const l of [...listeners]) l();
  };

  const detachCurrent = (att: { src: SyncSource; unsubscribe: () => void }) => {
    if (current !== att) return;
    current = null;
    att.unsubscribe();
  };

  const source: SyncSource = {
    synced: () => current?.src.synced() ?? false,
    onSync(l) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
  };

  return {
    source,
    attach(src) {
      if (current) detachCurrent(current);
      const att = { src, unsubscribe: src.onSync(emit) };
      current = att;
      if (src.synced()) emit();
      return () => detachCurrent(att);
    },
  };
}

export interface ApplyJumpOptions {
  view: EditorView;
  offset: number;
  compiledText: string;
  focus: boolean;
  /** Sync events of the collaboration this editor is or will be bound to; null when none is expected. */
  source: SyncSource | null;
  now?: () => number;
  onEnd?: () => void;
}

export interface ApplyJumpResult {
  placed: boolean;
  replacement: JumpReplacement | null;
}

export function applyJump(opts: ApplyJumpOptions): ApplyJumpResult {
  const { view, offset, compiledText, focus, source, now, onEnd } = opts;
  if (view.composing) return { placed: false, replacement: null };
  const pos = mapOffset(compiledText, view.state.doc.toString(), offset);
  view.dispatch({
    selection: { anchor: pos },
    effects: [EditorView.scrollIntoView(pos, { y: "center" }), setJumpLine.of(pos)],
    annotations: jumpAnnotation.of(true),
  });
  if (focus) view.focus();
  const replacement =
    source !== null && !source.synced() ? startJumpReplacement({ view, source, compiledText, offset, now, onEnd }) : null;
  return { placed: true, replacement };
}
