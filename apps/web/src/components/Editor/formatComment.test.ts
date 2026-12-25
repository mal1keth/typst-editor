import { FakeSource, bound, makeView } from "@/test/editor";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditorState, EditorSelection } from "@codemirror/state";
import { editorExtensions } from "./editorExtensions";
import { toggleCommentIsolated } from "./formatRun";

function setup(doc: string, a: number, b = a) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText("t");
  ytext.insert(0, doc);
  const view = makeView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.single(a, b),
      extensions: editorExtensions({ readOnly: false }),
    }),
  });
  bound(view, new FakeSource(ytext));
  return { view, ytext };
}

describe("comment button (toggleCommentIsolated)", () => {
  it("comments one line", () => {
    const { view, ytext } = setup("hello\nworld", 2);
    expect(toggleCommentIsolated(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("// hello\nworld");
    expect(ytext.toString()).toBe("// hello\nworld");
  });
  it("comments several lines, then toggles them off", () => {
    const { view, ytext } = setup("a\nb\nc", 0, 5);
    toggleCommentIsolated(view);
    expect(ytext.toString()).toBe("// a\n// b\n// c");
    view.dispatch({ selection: EditorSelection.single(0, view.state.doc.length) });
    toggleCommentIsolated(view);
    expect(view.state.doc.toString()).toBe("a\nb\nc");
    expect(ytext.toString()).toBe("a\nb\nc");
  });
  it("uncomments a single commented line", () => {
    const { view, ytext } = setup("// x", 4);
    toggleCommentIsolated(view);
    expect(ytext.toString()).toBe("x");
  });
});
