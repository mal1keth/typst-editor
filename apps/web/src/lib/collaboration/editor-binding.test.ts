// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import {
  bindEditor,
  collabEditorExtension,
  notePresyncSave,
  type EditorBinding,
  type TextSource,
} from "./editor-binding";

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

const REMOTE = { remote: true };

class FakeSource implements TextSource {
  isSynced: boolean;
  listeners = new Set<() => void>();
  constructor(
    public ytext: Y.Text,
    synced = true,
  ) {
    this.isSynced = synced;
  }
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
    for (const l of [...this.listeners]) l();
  }
}

function makeDoc(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, text);
  return doc;
}

function cloneDoc(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

class Net {
  toA: Uint8Array[] = [];
  toB: Uint8Array[] = [];
  constructor(
    public a: Y.Doc,
    public b: Y.Doc,
  ) {
    a.on("update", (u: Uint8Array, _o: unknown, _d: Y.Doc, tr: Y.Transaction) => {
      if (tr.local) this.toB.push(u);
    });
    b.on("update", (u: Uint8Array, _o: unknown, _d: Y.Doc, tr: Y.Transaction) => {
      if (tr.local) this.toA.push(u);
    });
  }
  flush(origin: unknown = REMOTE) {
    const qa = this.toA;
    const qb = this.toB;
    this.toA = [];
    this.toB = [];
    for (const u of qa) Y.applyUpdate(this.a, u, origin);
    for (const u of qb) Y.applyUpdate(this.b, u, origin);
  }

  /** Applies the queued updates with Yjs's default (null) origin: no origin argument at all. */
  flushNoOrigin() {
    const qa = this.toA;
    const qb = this.toB;
    this.toA = [];
    this.toB = [];
    for (const u of qa) Y.applyUpdate(this.a, u);
    for (const u of qb) Y.applyUpdate(this.b, u);
  }
}

function countLocalUpdates(doc: Y.Doc) {
  const counter = { n: 0 };
  doc.on("update", (_u: Uint8Array, _o: unknown, _d: Y.Doc, tr: Y.Transaction) => {
    if (tr.local) counter.n++;
  });
  return counter;
}

const views: EditorView[] = [];
const bindings: EditorBinding[] = [];

function mkView(doc: string, extra: import("@codemirror/state").Extension = []) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [collabEditorExtension(), extra] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function bound(view: EditorView, source: TextSource) {
  const b = bindEditor(view, source);
  bindings.push(b);
  return b;
}

afterEach(() => {
  for (const b of bindings.splice(0)) b.destroy();
  for (const v of views.splice(0)) v.destroy();
});

const text = (v: EditorView) => v.state.doc.toString();

function type(view: EditorView, pos: number, insert: string) {
  view.dispatch({
    changes: { from: pos, insert },
    selection: { anchor: pos + insert.length },
    userEvent: "input.type",
  });
}

function undo(view: EditorView) {
  runScopeHandlers(view, new KeyboardEvent("keydown", { key: "z", ctrlKey: true }), "editor");
}
function redo(view: EditorView) {
  runScopeHandlers(view, new KeyboardEvent("keydown", { key: "y", ctrlKey: true }), "editor");
}

/** Two synced docs, each with a bound editor. */
function pair(initial: string) {
  const docA = makeDoc(initial);
  const docB = cloneDoc(docA);
  const net = new Net(docA, docB);
  const ta = docA.getText("t");
  const tb = docB.getText("t");
  const va = mkView(initial);
  const vb = mkView(initial);
  bound(va, new FakeSource(ta));
  bound(vb, new FakeSource(tb));
  return { docA, docB, net, ta, tb, va, vb };
}

function noLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

describe("editor binding", () => {
  it("1. binds at once to a synced source", () => {
    const { docA, docB, net, ta, tb, va } = pair("Hello");
    expect(text(va)).toBe("Hello");
    type(va, 5, "!");
    expect(ta.toString()).toBe("Hello!");
    net.flush();
    expect(tb.toString()).toBe("Hello!");

    const received = countLocalUpdates(docA);
    tb.insert(0, "X");
    net.flush();
    expect(text(va)).toBe("XHello!");
    expect(received.n).toBe(0);
    expect(docB.getText("t").toString()).toBe("XHello!");
  });

  it("2. an unsynced source: typing changes only the editor until the first sync", () => {
    const doc = makeDoc("Hello");
    const yt = doc.getText("t");
    const src = new FakeSource(yt, false);
    const view = mkView("Hello");
    bound(view, src);
    type(view, 5, "!");
    expect(text(view)).toBe("Hello!");
    expect(yt.toString()).toBe("Hello");
    src.isSynced = true;
    src.fireSync();
    expect(text(view)).toBe(yt.toString());
    type(view, text(view).length, "?");
    expect(yt.toString()).toBe(text(view));
    expect(yt.toString().endsWith("?")).toBe(true);
  });

  it("3. remote edits keep the cursor and selection on the same characters", () => {
    const { net, tb, va } = pair("Hello world");
    va.dispatch({ selection: { anchor: 8 } });
    tb.insert(0, "ZZ");
    net.flush();
    expect(text(va)).toBe("ZZHello world");
    expect(va.state.selection.main.head).toBe(10);
    tb.delete(0, 2);
    net.flush();
    expect(text(va)).toBe("Hello world");
    expect(va.state.selection.main.head).toBe(8);

    va.dispatch({ selection: { anchor: 6, head: 11 } });
    tb.insert(0, "abc");
    net.flush();
    const sel = va.state.selection.main;
    expect(va.state.sliceDoc(sel.from, sel.to)).toBe("world");
  });

  it("4. a format-bar wrap merges with a concurrent edit", () => {
    for (const [other, expected] of [
      ["insert", "Hello *woXrld*"],
      ["delete", "Hello **"],
    ] as const) {
      const { net, ta, tb, va, vb } = pair("Hello world");
      va.dispatch({
        changes: [
          { from: 6, insert: "*" },
          { from: 11, insert: "*" },
        ],
        annotations: isolateHistory.of("full"),
        userEvent: "input.format",
      });
      if (other === "insert") tb.insert(8, "X");
      else tb.delete(6, 5);
      net.flush();
      expect(text(va)).toBe(expected);
      expect(text(vb)).toBe(expected);
      expect(ta.toString()).toBe(expected);
      expect(tb.toString()).toBe(expected);
    }
  });

  it("5. undo after a remote edit undoes only the local edit; redo restores it", () => {
    const { net, ta, tb, va, vb } = pair("Hello world");
    type(va, 0, "L");
    tb.insert(tb.length, "!");
    net.flush();
    expect(text(va)).toBe("LHello world!");
    undo(va);
    net.flush();
    expect(text(va)).toBe("Hello world!");
    expect(text(vb)).toBe("Hello world!");
    expect(ta.toString()).toBe("Hello world!");
    expect(tb.toString()).toBe("Hello world!");
    redo(va);
    net.flush();
    expect(text(va)).toBe("LHello world!");
    expect(text(vb)).toBe("LHello world!");
  });

  it("6. undo does not undo a remote edit applied with the default null origin", () => {
    const { net, tb, va } = pair("Hello");
    tb.insert(5, "!");
    net.flushNoOrigin();
    expect(text(va)).toBe("Hello!");
    undo(va);
    expect(text(va)).toBe("Hello!");
  });

  it("7. isolateHistory: the wrap is its own undo step", () => {
    const { va, ta } = pair("");
    type(va, 0, "a");
    type(va, 1, "b");
    va.dispatch({
      changes: [
        { from: 0, insert: "*" },
        { from: 2, insert: "*" },
      ],
      annotations: isolateHistory.of("full"),
      userEvent: "input.format",
    });
    expect(text(va)).toBe("*ab*");
    undo(va);
    expect(text(va)).toBe("ab");
    undo(va);
    expect(text(va)).toBe("");
    expect(ta.toString()).toBe("");
  });

  it("8. rebinds to a new Y.Text", () => {
    const oldDoc = makeDoc("Hello world");
    const src = new FakeSource(oldDoc.getText("t"));
    const view = mkView("Hello world");
    bound(view, src);
    view.dispatch({ selection: { anchor: 3 } });
    const newDoc = makeDoc("Hello there");
    src.ytext = newDoc.getText("t");
    src.fireSync();
    expect(text(view)).toBe("Hello there");
    expect(view.state.selection.main.head).toBe(3);
    undo(view);
    expect(text(view)).toBe("Hello there");

    type(view, 11, "!");
    expect(newDoc.getText("t").toString()).toBe("Hello there!");
    expect(oldDoc.getText("t").toString()).toBe("Hello world");
    oldDoc.getText("t").insert(0, "OLD");
    expect(text(view)).toBe("Hello there!");
  });

  it("8b. rebind keeps the cursor in the common suffix and in an unchanged middle", () => {
    for (const [oldText, newText, cursor] of [
      ["abc world", "xyz world", 4],
      ["AAA mid BBB", "AXA mid BXB", 4],
    ] as const) {
      const src = new FakeSource(makeDoc(oldText).getText("t"));
      const view = mkView(oldText);
      bound(view, src);
      view.dispatch({ selection: { anchor: cursor } });
      src.ytext = makeDoc(newText).getText("t");
      src.fireSync();
      expect(text(view)).toBe(newText);
      expect(view.state.selection.main.head).toBe(cursor);
    }
  });

  it("9. fireSync with the same Y.Text dispatches nothing and keeps the history", () => {
    const doc = makeDoc("Hello");
    const src = new FakeSource(doc.getText("t"));
    let count = 0;
    const view = mkView(
      "Hello",
      EditorView.updateListener.of((u) => {
        count += u.transactions.length;
      }),
    );
    bound(view, src);
    type(view, 5, "!");
    const before = count;
    src.fireSync();
    expect(count).toBe(before);
    undo(view);
    expect(text(view)).toBe("Hello");
  });

  it("10. pre-sync typing, server text unchanged: one local transaction", () => {
    const doc = makeDoc("Hello");
    const yt = doc.getText("t");
    const src = new FakeSource(yt, false);
    const view = mkView("Hello");
    bound(view, src);
    type(view, 5, "!");
    type(view, 6, "?");
    const local = countLocalUpdates(doc);
    src.isSynced = true;
    src.fireSync();
    expect(local.n).toBe(1);
    expect(yt.toString()).toBe("Hello!?");
    expect(text(view)).toBe("Hello!?");
  });

  it("11. pre-sync typing with a co-writer's edit elsewhere keeps both once", () => {
    const doc = makeDoc("Hello world");
    const yt = doc.getText("t");
    yt.insert(yt.length, "!");
    const src = new FakeSource(yt, false);
    const view = mkView("Hello world");
    bound(view, src);
    type(view, 0, "A");
    src.isSynced = true;
    src.fireSync();
    expect(yt.toString()).toBe("AHello world!");
    expect(text(view)).toBe("AHello world!");
  });

  it("12. a saved pre-sync text is not doubled", () => {
    const doc = makeDoc("Hello wor");
    const yt = doc.getText("t");
    const src = new FakeSource(yt, false);
    const view = mkView("Hello");
    bound(view, src);
    type(view, 5, " wor");
    notePresyncSave(view, text(view));
    type(view, 9, "ld");
    src.isSynced = true;
    src.fireSync();
    expect(yt.toString()).toBe("Hello world");
    expect(text(view)).toBe("Hello world");
  });

  it("13. notePresyncSave ignores foreign text and does nothing once bound", () => {
    const doc = makeDoc("Hello");
    const yt = doc.getText("t");
    const src = new FakeSource(yt, false);
    const view = mkView("Hello");
    bound(view, src);
    type(view, 5, "!");
    notePresyncSave(view, "Hello"); // not the editor's text: ignored
    src.isSynced = true;
    src.fireSync();
    expect(yt.toString()).toBe("Hello!");
    expect(text(view)).toBe("Hello!");

    notePresyncSave(view, text(view));
    const other = makeDoc("Different");
    const local = countLocalUpdates(other);
    src.ytext = other.getText("t");
    src.fireSync();
    expect(local.n).toBe(0);
    expect(other.getText("t").toString()).toBe("Different");
    expect(text(view)).toBe("Different");
  });

  it("14. no typing before the first sync: the server's text wins, nothing is written", () => {
    const doc = makeDoc("Goodbye");
    const yt = doc.getText("t");
    const local = countLocalUpdates(doc);
    const src = new FakeSource(yt, false);
    const view = mkView("Hello");
    bound(view, src);
    src.isSynced = true;
    src.fireSync();
    expect(text(view)).toBe("Goodbye");
    expect(yt.toString()).toBe("Goodbye");
    expect(local.n).toBe(0);
  });

  it("15. destroy unbinds and restores CodeMirror's own history", () => {
    const doc = makeDoc("Hello");
    const yt = doc.getText("t");
    const src = new FakeSource(yt);
    const view = mkView("Hello");
    const b = bindEditor(view, src);
    type(view, 5, "!");
    expect(yt.toString()).toBe("Hello!");
    b.destroy();
    type(view, 6, "?");
    expect(yt.toString()).toBe("Hello!");
    yt.insert(0, "R");
    expect(text(view)).toBe("Hello!?");
    undo(view);
    expect(text(view)).toBe("Hello!");
    b.destroy();
    src.ytext = makeDoc("Other").getText("t");
    src.fireSync();
    expect(text(view)).toBe("Hello!");

    // after view.destroy()
    const v2 = mkView("Hello");
    const b2 = bindEditor(v2, new FakeSource(makeDoc("Hello").getText("t")));
    v2.destroy();
    expect(() => b2.destroy()).not.toThrow();
    expect(() => b2.destroy()).not.toThrow();
  });

  it("16. a read-only editor binds and shows remote edits", () => {
    const docA = makeDoc("Hello");
    const docB = cloneDoc(docA);
    const net = new Net(docA, docB);
    const view = mkView("Hello", EditorState.readOnly.of(true));
    bound(view, new FakeSource(docA.getText("t")));
    docB.getText("t").insert(5, "!");
    net.flush();
    expect(text(view)).toBe("Hello!");
  });

  it("17. CRLF text stays aligned between the editor and the Y.Text", () => {
    const initial = "l1\r\nl2\r\nl3\r\nl4";
    const errors: unknown[][] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const { net, ta, tb, va } = pair(initial);
      expect(text(va)).toBe(initial);
      expect(ta.toString()).toBe(initial);
      type(va, initial.indexOf("l3"), "X");
      expect(ta.toString()).toBe("l1\r\nl2\r\nXl3\r\nl4");
      expect(text(va)).toBe(ta.toString());
      net.flush();
      tb.insert(tb.length, "\r\nnew");
      net.flush();
      expect(text(va)).toBe("l1\r\nl2\r\nXl3\r\nl4\r\nnew");
      expect(ta.toString()).toBe(text(va));
      expect(tb.toString()).toBe(text(va));
    } finally {
      console.error = orig;
    }
    expect(errors).toEqual([]);
  });

  it("18. pre-sync typing undone after a save: the reverted text wins (D-012)", () => {
    const doc = makeDoc("XPPP\n");
    const yt = doc.getText("t");
    const src = new FakeSource(yt, false);
    const view = mkView("X");
    bound(view, src);
    type(view, 1, "PPP\n");
    notePresyncSave(view, text(view));
    undo(view);
    expect(text(view)).toBe("X");
    src.isSynced = true;
    src.fireSync();
    expect(text(view)).toBe("X");
    expect(yt.toString()).toBe("X");
  });

  it("19. pre-sync edits rebase over two separate server edits (D-011)", () => {
    const base = "AAAA\nBBBB\nCCCC";
    const server = "AAAX\nBBBB\nCCCY";
    for (const [edit, expected] of [
      [{ from: 7, insert: "Z" }, "AAAX\nBBZBB\nCCCY"],
      [{ from: 5, to: 9, insert: "" }, "AAAX\n\nCCCY"],
    ] as const) {
      const doc = makeDoc(server);
      const yt = doc.getText("t");
      const src = new FakeSource(yt, false);
      const view = mkView(base);
      bound(view, src);
      view.dispatch({ changes: edit, userEvent: "input.type" });
      src.isSynced = true;
      src.fireSync();
      expect(text(view)).toBe(expected);
      expect(yt.toString()).toBe(expected);
    }
  });

  it("20. rebind between emoji sharing a high surrogate (D-013)", () => {
    const src = new FakeSource(makeDoc("a😀b").getText("t"));
    const view = mkView("a😀b");
    bound(view, src);
    const newDoc = makeDoc("a😁b");
    src.ytext = newDoc.getText("t");
    src.fireSync();
    expect(text(view)).toBe("a😁b");
    expect(text(view)).toBe(newDoc.getText("t").toString());
  });

  it("21. pre-sync delete of an emoji the server changed leaves no lone surrogate (D-013)", () => {
    const doc = makeDoc("x😁y z");
    const yt = doc.getText("t");
    const src = new FakeSource(yt, false);
    const view = mkView("x😀y");
    bound(view, src);
    view.dispatch({ changes: { from: 1, to: 3, insert: "" }, userEvent: "delete" });
    expect(text(view)).toBe("xy");
    src.isSynced = true;
    src.fireSync();
    expect(text(view)).toBe(yt.toString());
    expect(noLoneSurrogate(text(view))).toBe(true);
    expect(noLoneSurrogate(yt.toString())).toBe(true);
    expect(text(view).endsWith(" z")).toBe(true);
  });

  it("22. random rebinds never produce a lone surrogate (D-013)", () => {
    const alphabet = ["a", "b", "\n", "😀", "😁", "🎉"];
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * n);
    };
    const gen = () => {
      let s = "";
      for (let n = rnd(13); n > 0; n--) s += alphabet[rnd(alphabet.length)];
      return s;
    };
    for (let i = 0; i < 300; i++) {
      const a = gen();
      const b = gen();
      const doc = makeDoc(b);
      const yt = doc.getText("t");
      const view = mkView(a);
      const binding = bound(view, new FakeSource(yt));
      expect(text(view), `${JSON.stringify(a)} -> ${JSON.stringify(b)}`).toBe(yt.toString());
      expect(noLoneSurrogate(text(view))).toBe(true);
      expect(noLoneSurrogate(yt.toString())).toBe(true);
      binding.destroy();
      view.destroy();
    }
  });
});
