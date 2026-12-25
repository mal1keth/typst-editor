import "@/test/dom";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { bindEditor, type TextSource } from "@/lib/collaboration/editor-binding";
import { editorExtensions } from "./editorExtensions";

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function makeView(doc: string): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: editorExtensions({ readOnly: false }) }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function tree(state: EditorState): string | undefined {
  return ensureSyntaxTree(state, state.doc.length, 5000)?.toString();
}

function freshTree(text: string): string | undefined {
  return tree(EditorState.create({ doc: text, extensions: editorExtensions({ readOnly: false }) }));
}

function fixedSource(text: Y.Text): TextSource {
  return { text: () => text, synced: () => true, onSync: () => () => {} };
}

const REMOTE = { remote: true };

function sync(from: Y.Doc, to: Y.Doc) {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), REMOTE);
}

describe("Typst language with the parser sync field", () => {
  it("a stream of remote multi-edit updates keeps editor, Y.Text and tree in step", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    const initial = "= Title\n\nSome *text* here.\n#let x = (1, 2)\n";
    a.getText("content").insert(0, initial);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
    const ya = a.getText("content");
    const yb = b.getText("content");
    const view = makeView(initial);
    bindEditor(view, fixedSource(ya));
    tree(view.state);

    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const inserts = ["*", "#", "x", "\n", "(", ")", "= "];
    for (let round = 0; round < 200; round++) {
      const n = 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < n; k++) {
        const len = yb.length;
        if (len > 4 && rnd() < 0.5) {
          yb.delete(Math.floor(rnd() * (len - 2)), 1 + Math.floor(rnd() * 2));
        } else {
          yb.insert(Math.floor(rnd() * (len + 1)), inserts[Math.floor(rnd() * inserts.length)]);
        }
      }
      expect(() => sync(b, a)).not.toThrow();
      expect(view.state.doc.toString()).toBe(ya.toString());
    }
    expect(tree(view.state)).toBe(freshTree(view.state.doc.toString()));
  });

  it("a local multi-change unbold at the end of the doc neither throws nor desyncs", () => {
    const doc = new Y.Doc();
    const yt = doc.getText("content");
    const initial = "= Title\n\nSome *text*";
    yt.insert(0, initial);
    const view = makeView(initial);
    bindEditor(view, fixedSource(yt));
    tree(view.state);
    const end = initial.length;
    expect(() =>
      view.dispatch({
        changes: [
          { from: end - 6, to: end - 5 },
          { from: end - 1, to: end },
        ],
      }),
    ).not.toThrow();
    expect(view.state.doc.toString()).toBe("= Title\n\nSome text");
    expect(yt.toString()).toBe("= Title\n\nSome text");
    expect(tree(view.state)).toBe(freshTree("= Title\n\nSome text"));
    view.dispatch({ changes: { from: view.state.doc.length, insert: "!" }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("= Title\n\nSome text!");
    expect(yt.toString()).toBe("= Title\n\nSome text!");
  });

  it("a rebind whose diff has two separate hunks converges and later remote edits apply", () => {
    const doc1 = new Y.Doc();
    const y1 = doc1.getText("content");
    y1.insert(0, "= Old title\n\nBody text here.\n\nOld end");
    const view = makeView(y1.toString());
    let current = y1;
    const listeners = new Set<() => void>();
    bindEditor(view, {
      text: () => current,
      synced: () => true,
      onSync: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    });
    tree(view.state);

    const doc2 = new Y.Doc();
    const y2 = doc2.getText("content");
    y2.insert(0, "== New title\n\nBody text here.\n\nNew end *bold*");
    current = y2;
    expect(() => listeners.forEach((l) => l())).not.toThrow();
    expect(view.state.doc.toString()).toBe(y2.toString());

    y2.insert(y2.length, " more");
    expect(view.state.doc.toString()).toBe(y2.toString());
    y2.delete(0, 1);
    expect(view.state.doc.toString()).toBe(y2.toString());
    expect(tree(view.state)).toBe(freshTree(y2.toString()));
  });

  it("a remote update deleting at offset 0 and appending at the end applies, then typing reaches the Y.Text", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    const initial = "= Title\n\nSome *text* here.";
    a.getText("content").insert(0, initial);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
    const ya = a.getText("content");
    const yb = b.getText("content");
    const view = makeView(initial);
    bindEditor(view, fixedSource(ya));
    tree(view.state);

    yb.delete(0, 2);
    yb.insert(yb.length, "delta");
    expect(() => sync(b, a)).not.toThrow();
    expect(view.state.doc.toString()).toBe(ya.toString());
    expect(ya.toString()).toBe("Title\n\nSome *text* here.delta");

    view.dispatch({ changes: { from: 0, insert: "k" }, userEvent: "input.type" });
    expect(ya.toString()).toBe("kTitle\n\nSome *text* here.delta");
    expect(view.state.doc.toString()).toBe(ya.toString());
  });

  it("two changes far apart in one local transaction neither throw nor break the tree", () => {
    const initial = "= Title\n\n" + "Some *text* here and more words follow. ".repeat(3) + "\n#let x = (1, 2)\n";
    const doc = new Y.Doc();
    const yt = doc.getText("content");
    yt.insert(0, initial);
    const view = makeView(initial);
    bindEditor(view, fixedSource(yt));
    tree(view.state);
    expect(() =>
      view.dispatch({
        changes: [
          { from: 2, to: 7, insert: "Head" },
          { from: 70, insert: "_new_ " },
        ],
      }),
    ).not.toThrow();
    expect(yt.toString()).toBe(view.state.doc.toString());
    expect(tree(view.state)).toBe(freshTree(view.state.doc.toString()));
    expect(() => view.dispatch({ changes: { from: 1, insert: "=" } })).not.toThrow();
    expect(tree(view.state)).toBe(freshTree(view.state.doc.toString()));
  });

  it("30 seeded rounds of 1-6 op remote updates with multibyte text keep editor, Y.Text and tree in step", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    const initial = "= Titre é\n\nSome *text* 😀 here.\n#let x = (1, 2)\n";
    a.getText("content").insert(0, initial);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE);
    const ya = a.getText("content");
    const yb = b.getText("content");
    const view = makeView(initial);
    bindEditor(view, fixedSource(ya));
    tree(view.state);

    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const inserts = ["é", "😀", "\n", "*", "#", "_", "= ", "x", "(", ")"];
    for (let round = 1; round <= 30; round++) {
      const n = 1 + Math.floor(rnd() * 6);
      for (let k = 0; k < n; k++) {
        const str = yb.toString();
        const len = str.length;
        // Positions never fall between the halves of a surrogate pair.
        const safe = (i: number) =>
          i <= 0 || i >= len || !(/[\ud800-\udbff]/.test(str[i - 1]) && /[\udc00-\udfff]/.test(str[i]));
        const pick = () => {
          let i = Math.floor(rnd() * (len + 1));
          while (!safe(i)) i++;
          return i;
        };
        if (len > 4 && rnd() < 0.4) {
          const from = pick();
          let to = Math.min(len, from + 1 + Math.floor(rnd() * 2));
          while (!safe(to)) to++;
          yb.delete(from, to - from);
        } else {
          yb.insert(pick(), inserts[Math.floor(rnd() * inserts.length)]);
        }
      }
      expect(() => sync(b, a)).not.toThrow();
      expect(view.state.doc.toString()).toBe(ya.toString());
      if (round % 5 === 0) expect(tree(view.state)).toBe(freshTree(view.state.doc.toString()));
    }
  });

  it("nodes looked up while typing in the middle of a document are where a fresh parse has them", () => {
    const view = makeView("= A\n\nfirst\n\n\n\nafter *b* #emph[c] text\n\n= B\nmore\n");
    tree(view.state);
    let pos = 12;
    const at = (state: EditorState) => {
      const path: string[] = [];
      for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) path.push(`${n.name} ${n.from}-${n.to}`);
      return path.join(" < ");
    };
    for (const ch of '#image("img/a.png") for it') {
      view.dispatch({ changes: { from: pos++, insert: ch }, selection: { anchor: pos } });
      const fresh = EditorState.create({ doc: view.state.doc, extensions: editorExtensions({ readOnly: false }) });
      tree(fresh);
      expect(at(view.state)).toBe(at(fresh));
    }
  });
});
