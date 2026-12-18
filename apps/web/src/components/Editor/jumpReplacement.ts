import type { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { jumpAnnotation } from "@/lib/jump";
import { mapOffset } from "@/lib/textMap";
import { setJumpLine } from "./jumpHighlight";

/** The re-placement scrolls only if it runs within this long of being started. */
export const RESCROLL_WINDOW_MS = 2000;

/** A sync handled later than this after the placement ends the replacement without re-placing. */
export const REPLACEMENT_LIFETIME_MS = 10_000;

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "OS"]);

export interface SyncSource {
  synced(): boolean;
  onSync(listener: () => void): () => void;
}

export interface JumpReplacementOptions {
  view: EditorView;
  source: SyncSource;
  compiledText: string;
  offset: number;
  now?: () => number;
  /** Called exactly once, when the replacement ends for any reason. */
  onEnd?: () => void;
}

export interface JumpReplacement {
  noteScroll(): void;
  end(): void;
  readonly ended: boolean;
}

export function startJumpReplacement(opts: JumpReplacementOptions): JumpReplacement {
  const { view, source, compiledText, offset, onEnd } = opts;
  const now = opts.now ?? Date.now;
  const placedAt = now();
  let scrolled = false;
  let ended = false;

  const onScrollEvent = () => repl.noteScroll();
  const onKeydown = (e: Event) => {
    if (MODIFIER_KEYS.has((e as KeyboardEvent).key)) return;
    repl.noteScroll();
  };
  const passive: AddEventListenerOptions = { passive: true };
  view.scrollDOM.addEventListener("wheel", onScrollEvent, passive);
  view.scrollDOM.addEventListener("touchmove", onScrollEvent, passive);
  view.scrollDOM.addEventListener("pointerdown", onScrollEvent);
  view.dom.addEventListener("keydown", onKeydown);

  const unsubscribe = source.onSync(() => {
    if (ended || !source.synced()) return;
    queueMicrotask(() => {
      if (ended) return;
      repl.end();
      if (now() - placedAt > REPLACEMENT_LIFETIME_MS) return;
      if (view.composing) return;
      const pos = mapOffset(compiledText, view.state.doc.toString(), offset);
      const spec: Parameters<EditorView["dispatch"]>[0] = {
        selection: { anchor: pos },
        annotations: jumpAnnotation.of(true),
      };
      const effects: StateEffect<unknown>[] = [setJumpLine.of(pos)];
      if (!scrolled && now() - placedAt <= RESCROLL_WINDOW_MS) {
        effects.unshift(EditorView.scrollIntoView(pos, { y: "center" }));
      }
      spec.effects = effects;
      view.dispatch(spec);
    });
  });

  const timer = setTimeout(() => repl.end(), REPLACEMENT_LIFETIME_MS);

  const repl: JumpReplacement = {
    noteScroll() {
      scrolled = true;
    },
    end() {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      unsubscribe();
      view.scrollDOM.removeEventListener("wheel", onScrollEvent, passive);
      view.scrollDOM.removeEventListener("touchmove", onScrollEvent, passive);
      view.scrollDOM.removeEventListener("pointerdown", onScrollEvent);
      view.dom.removeEventListener("keydown", onKeydown);
      onEnd?.();
    },
    get ended() {
      return ended;
    },
  };
  return repl;
}
