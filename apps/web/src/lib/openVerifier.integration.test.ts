import { FakeSource, bound, editorView } from "@/test/editor";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { EditorView } from "@codemirror/view";
import { createOpenVerifier } from "./openVerifier";

const PROJECT = "proj";
const PATH = "ch.typ";
const C = "alpha\nbeta\n";
const S = "alpha\nbeta gamma\n";

function setup(serverText: string) {
  const doc = new Y.Doc();
  const ytext = doc.getText("t");
  ytext.insert(0, serverText);
  const source = new FakeSource(ytext, false);
  const view = editorView(C);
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
  bound(view, source, {});
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return {
    view,
    onVerified,
    onMismatch,
    verifier,
    flush,
    sync: () => {
      source.isSynced = true;
      source.fire();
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
