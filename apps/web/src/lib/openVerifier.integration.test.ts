import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { bindEditor, type EditorBinding, type TextSource } from "./collaboration/editor-binding";
import { createOpenVerifier } from "./openVerifier";

// jsdom lacks layout methods CodeMirror measures with.
const zeroRect = () =>
  ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} }) as DOMRect;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = zeroRect;
}
if (!Element.prototype.getClientRects) {
  Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
}

class FakeSource implements TextSource {
  isSynced = false;
  listeners = new Set<() => void>();
  constructor(public ytext: Y.Text) {}
  text() {
    return this.ytext;
  }
  synced() {
    return this.isSynced;
  }
  onSync(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  fireSync() {
    this.isSynced = true;
    for (const l of [...this.listeners]) l();
  }
}

const PROJECT = "proj";
const PATH = "ch.typ";
const C = "alpha\nbeta\n";
const S = "alpha\nbeta gamma\n";

const views: EditorView[] = [];
const bindings: EditorBinding[] = [];
afterEach(() => {
  for (const b of bindings.splice(0)) b.destroy();
  for (const v of views.splice(0)) v.destroy();
});

function setup(serverText: string) {
  const doc = new Y.Doc();
  const ytext = doc.getText("t");
  ytext.insert(0, serverText);
  const source = new FakeSource(ytext);
  const view = new EditorView({
    state: EditorState.create({ doc: C, extensions: editorExtensions({ readOnly: false }) }),
    parent: document.body,
  });
  views.push(view);
  const onVerified = vi.fn();
  const onMismatch = vi.fn();
  let resolveFetch!: (s: string) => void;
  const fetchText = vi.fn(
    () =>
      new Promise<string>((r) => {
        resolveFetch = r;
      }),
  );
  const verifier = createOpenVerifier({ fetchText, onVerified, onMismatch, online: null });
  verifier.openUnverified(PROJECT, PATH, C);
  bindings.push(bindEditor(view, source, {}));
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return {
    view,
    onVerified,
    onMismatch,
    verifier,
    flush,
    sync: () => {
      source.fireSync();
      verifier.markSynced(PATH);
    },
    resolve: (s: string) => resolveFetch(s),
  };
}
const doc = (v: EditorView) => v.state.doc.toString();

describe("open verifier with the real binding (stale compiled text)", () => {
  it("5. sync first: editor shows the server text; verified once; a later GET result calls nothing", async () => {
    const t = setup(S);
    expect(t.verifier.isVerified(PATH)).toBe(false);
    t.sync();
    await t.flush();
    expect(doc(t.view)).toBe(S);
    expect(t.onVerified).toHaveBeenCalledTimes(1);
    expect(t.onVerified).toHaveBeenCalledWith(PATH);
    expect(t.verifier.isVerified(PATH)).toBe(true);
    t.resolve(S);
    await t.flush();
    expect(t.onVerified).toHaveBeenCalledTimes(1);
    expect(t.onMismatch).not.toHaveBeenCalled();
  });

  it("6. GET first with different text: a mismatch with the server text, once", async () => {
    const t = setup(S);
    t.resolve(S);
    await t.flush();
    expect(t.onMismatch).toHaveBeenCalledTimes(1);
    expect(t.onMismatch).toHaveBeenCalledWith({ projectId: PROJECT, path: PATH, serverText: S });
    expect(t.onVerified).not.toHaveBeenCalled();
  });

  it("7. GET first with equal text: verified once, no mismatch", async () => {
    const t = setup(C);
    t.resolve(C);
    await t.flush();
    expect(t.onVerified).toHaveBeenCalledTimes(1);
    expect(t.onVerified).toHaveBeenCalledWith(PATH);
    expect(t.onMismatch).not.toHaveBeenCalled();
    expect(t.verifier.isVerified(PATH)).toBe(true);
  });
});
