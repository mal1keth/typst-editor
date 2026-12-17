import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { bindEditor, type EditorBinding, type TextSource } from "./collaboration/editor-binding";
import { createOpenVerifier, instantOpenMode } from "./openVerifier";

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
  const save = vi.fn();
  const onMismatch = vi.fn();
  const onUnmerged = vi.fn();
  let resolveFetch!: (s: string) => void;
  const fetchText = vi.fn(
    () =>
      new Promise<string>((r) => {
        resolveFetch = r;
      }),
  );
  const verifier = createOpenVerifier({ fetchText, save, onMismatch });
  verifier.openUnverified(PATH, C);
  const bind = () => {
    const b = bindEditor(view, source, { onUnmerged });
    bindings.push(b);
  };
  const sync = () => {
    source.fireSync();
    verifier.markSynced(PATH);
  };
  const typeX = () => {
    view.dispatch({ changes: { from: 0, insert: "X" }, selection: { anchor: 1 }, userEvent: "input.type" });
    verifier.requestSave(PATH, view.state.doc.toString());
  };
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return {
    ytext, view, save, onMismatch, onUnmerged, verifier, bind, sync, typeX, flush,
    resolve: (s: string) => resolveFetch(s),
  };
}
const doc = (v: EditorView) => v.state.doc.toString();

describe("open verifier with the real binding", () => {
  it("1. no typing, sync first: editor shows the server text; the GET then does nothing", async () => {
    const t = setup(S);
    t.bind();
    t.sync();
    await t.flush();
    expect(doc(t.view)).toBe(S);
    t.resolve(S);
    await t.flush();
    expect(t.save).not.toHaveBeenCalled();
    expect(t.onMismatch).not.toHaveBeenCalled();
  });

  it("2. typing, sync first: typing rebased onto the server text", async () => {
    const t = setup(S);
    t.bind();
    t.typeX();
    t.sync();
    await t.flush();
    expect(doc(t.view)).toBe("Xalpha\nbeta gamma\n");
    expect(t.ytext.toString()).toBe("Xalpha\nbeta gamma\n");
    expect(t.onUnmerged).not.toHaveBeenCalled();
    t.resolve(S);
    await t.flush();
    expect(t.save).not.toHaveBeenCalled();
  });

  it("2b. conflicting typing is never lost", async () => {
    const S2 = "alpha\nBETA\n";
    const t = setup(S2);
    t.bind();
    // Replace "beta" (offsets 6-10 in C) with "bets", overlapping the server's change.
    t.view.dispatch({ changes: { from: 6, to: 10, insert: "bets" }, userEvent: "input.type" });
    t.verifier.requestSave(PATH, t.view.state.doc.toString());
    t.sync();
    await t.flush();
    // Observed branch: D-019 step 2 rebase; Y.Text becomes "alpha\nBETAbets\n" and onUnmerged is not called.
    const inText = t.ytext.toString().includes("bets");
    const offered = t.onUnmerged.mock.calls.length === 1 && String(t.onUnmerged.mock.calls[0][0]).includes("bets");
    expect(inText || offered).toBe(true);
    t.resolve(S2);
    await t.flush();
    expect(t.save).not.toHaveBeenCalled();
  });

  it("3. typing, GET first: mismatch reported with the held content, nothing saved", async () => {
    const t = setup(S);
    t.bind();
    t.typeX();
    t.resolve(S);
    await t.flush();
    expect(t.onMismatch).toHaveBeenCalledTimes(1);
    expect(t.onMismatch).toHaveBeenCalledWith({ path: PATH, serverText: S, heldContent: "X" + C });
    expect(t.save).not.toHaveBeenCalled();
  });

  it("4. fresh text, typing, GET first: the held content is saved once", async () => {
    const t = setup(C);
    t.bind();
    t.typeX();
    t.resolve(C);
    await t.flush();
    expect(t.save).toHaveBeenCalledTimes(1);
    expect(t.save).toHaveBeenCalledWith(PATH, "X" + C);
    expect(t.onMismatch).not.toHaveBeenCalled();
  });

  it("5. fresh text, typing, sync first: typing is replayed into the Y.Text; no HTTP save", async () => {
    const t = setup(C);
    t.bind();
    t.typeX();
    t.sync();
    await t.flush();
    expect(t.ytext.toString()).toBe("X" + C);
    expect(t.onUnmerged).not.toHaveBeenCalled();
    t.resolve(C);
    await t.flush();
    expect(t.save).not.toHaveBeenCalled();
  });

  it("6. instantOpenMode", () => {
    expect(instantOpenMode({ readOnly: true })).toBe("trust");
    expect(instantOpenMode({ readOnly: false, shareToken: "t" })).toBe("trust");
    expect(instantOpenMode({ readOnly: false, templateSlug: "x" })).toBe("trust");
    expect(instantOpenMode({ readOnly: false })).toBe("verify");
    expect(instantOpenMode({ readOnly: false, shareToken: null, templateSlug: null })).toBe("verify");
  });

  it("7. trust mode holds nothing and a stale-text sync still ends on the server text", async () => {
    const t = setup(S);
    t.verifier.openVerified(PATH);
    t.bind();
    t.verifier.requestSave(PATH, "X" + C);
    expect(t.save).toHaveBeenCalledWith(PATH, "X" + C);
    expect(t.verifier.isVerified(PATH)).toBe(true);
    t.sync();
    await t.flush();
    expect(doc(t.view)).toBe(S);
  });
});
