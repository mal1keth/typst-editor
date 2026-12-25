import "./dom";
import { afterEach } from "vitest";
import type * as Y from "yjs";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, type EditorViewConfig } from "@codemirror/view";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { setJumpLine } from "@/components/Editor/jumpHighlight";
import { bindEditor, type EditorBinding, type TextSource } from "@/lib/collaboration/editor-binding";
import { jumpAnnotation } from "@/lib/jump";

const views: EditorView[] = [];
const bindings: EditorBinding[] = [];
afterEach(() => {
  for (const b of bindings.splice(0)) b.destroy();
  for (const v of views.splice(0)) v.destroy();
});

/** A view in the page, destroyed after the test. */
export function makeView(config: EditorViewConfig): EditorView {
  const view = new EditorView({ parent: document.body, ...config });
  views.push(view);
  return view;
}

/** A view with the extensions of `editorExtensions`; EditorPanel adds its keymap, completion and settings to them. */
export const editorView = (doc: string, extra: Extension[] = [], readOnly = false): EditorView =>
  makeView({ state: EditorState.create({ doc, extensions: [...editorExtensions({ readOnly }), ...extra] }) });

/** bindEditor, undone after the test. */
export function bound(...args: Parameters<typeof bindEditor>): EditorBinding {
  const b = bindEditor(...args);
  bindings.push(b);
  return b;
}

/** The sync half of a collaboration's text source. */
export class FakeSync {
  listeners = new Set<() => void>();
  constructor(public isSynced = false) {}
  synced() {
    return this.isSynced;
  }
  onSync(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  fire() {
    for (const l of [...this.listeners]) l();
  }
}

/** A collaboration's text source over `ytext`. */
export class FakeSource extends FakeSync implements TextSource {
  constructor(
    public ytext: Y.Text,
    isSynced = true,
  ) {
    super(isSynced);
  }
  text() {
    return this.ytext;
  }
}

/** One transaction, as the jump tests see it. */
export interface Rec {
  anchor: number;
  jump: boolean;
  scroll: boolean;
  flash: boolean;
  flashAt: number | null | undefined;
}

export const sameType = (a: unknown, b: unknown) => (a as { type: unknown }).type === (b as { type: unknown }).type;

export function recordedView(doc: string): { view: EditorView; recs: Rec[] } {
  const recs: Rec[] = [];
  const recorder = EditorView.updateListener.of((u) => {
    for (const tr of u.transactions) {
      const fe = tr.effects.find((e) => e.is(setJumpLine));
      recs.push({
        anchor: u.state.selection.main.anchor,
        jump: tr.annotation(jumpAnnotation) === true,
        scroll: tr.effects.some((e) => sameType(e, EditorView.scrollIntoView(0))),
        flash: fe !== undefined,
        flashAt: fe ? (fe.value as number | null) : undefined,
      });
    }
  });
  return { view: makeView({ state: EditorState.create({ doc, extensions: [recorder] }) }), recs };
}

export const settle = () => new Promise<void>((r) => setTimeout(r, 0));
