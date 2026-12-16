import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState, StateField, type Transaction } from "@codemirror/state";
import { ySyncAnnotation } from "y-codemirror.next";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import {
  bindAnnotation,
  bindEditor,
  isLocalUpdate,
  notePresyncSave,
  type BindOptions,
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

function mkView(doc: string, extra: import("@codemirror/state").Extension[] = [], readOnly = false) {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [...editorExtensions({ readOnly }), ...extra] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function bound(view: EditorView, source: TextSource, options?: BindOptions) {
  const b = bindEditor(view, source, options);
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
    const view = mkView("Hello", [
      EditorView.updateListener.of((u) => {
        count += u.transactions.length;
      }),
    ]);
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
    const view = mkView("Hello", [], true);
    bound(view, new FakeSource(docA.getText("t")));
    docB.getText("t").insert(5, "!");
    net.flush();
    expect(text(view)).toBe("Hello!");
  });

  it("17. a pasted CRLF reaches the Y.Text as a plain line break", () => {
    const { ta, va } = pair("ab");
    va.dispatch({ changes: { from: 1, insert: "x\r\ny" }, userEvent: "input.paste" });
    expect(ta.toString()).toBe("ax\nyb");
    expect(text(va)).toBe("ax\nyb");
  });

  it("17b. a Y.Text holding CR or CRLF is rewritten on bind and when it arrives (D-026)", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const src = new FakeSource(makeDoc("a\r\nb\rc").getText("t"), false);
    const view = mkView("a");
    const onError = vi.fn();
    bound(view, src, { onError });
    src.isSynced = true;
    src.fireSync();
    expect(src.ytext.toString()).toBe("a\nb\rc"); // only the "\r" of the pair is deleted
    expect(text(view)).toBe("a\nb\nc");
    expect(onError).not.toHaveBeenCalled();

    const other = cloneDoc(src.ytext.doc!);
    const net = new Net(src.ytext.doc!, other);
    other.getText("t").insert(other.getText("t").length, "x\r\ny");
    net.flush();
    await sleep(1200);
    expect(src.ytext.toString()).toBe("a\nb\rcx\ny");
    expect(text(view)).toBe("a\nb\ncx\ny");
    expect(onError).not.toHaveBeenCalled();
  });

  it("17c. two docs normalising the same CRLF concurrently end equal, with no doubled break (D-026)", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const docA = makeDoc("a");
    const docB = cloneDoc(docA);
    const net = new Net(docA, docB);
    const va = mkView("a");
    const vb = mkView("a");
    const onError = vi.fn();
    bound(va, new FakeSource(docA.getText("t")), { onError });
    bound(vb, new FakeSource(docB.getText("t")), { onError });
    // A third doc brings the CRLF to both at once.
    const doc3 = cloneDoc(docA);
    doc3.getText("t").insert(1, "\r\nb");
    const u = Y.encodeStateAsUpdate(doc3);
    Y.applyUpdate(docA, u, REMOTE);
    Y.applyUpdate(docB, u, REMOTE);
    await sleep(50);
    net.flush();
    await sleep(50);
    net.flush();
    await sleep(1200);
    net.flush();
    expect(docA.getText("t").toString()).toBe("a\nb");
    expect(docB.getText("t").toString()).toBe("a\nb");
    expect(text(va)).toBe("a\nb");
    expect(text(vb)).toBe("a\nb");
    expect(onError).not.toHaveBeenCalled();
  });

  describe("review minors (L-16a)", () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

    it("N1a. a remote CRLF, then undo of the editor's own typing: no divergence, only the typing is undone", async () => {
      const spy = quiet();
      try {
        const docA = makeDoc("ab");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const ta = docA.getText("t");
        const va = mkView("ab");
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(va, new FakeSource(ta), { onUnmerged, onError });
        type(va, 2, "!");
        docB.getText("t").insert(1, "x\r\ny");
        net.flush();
        await sleep(20);
        expect(ta.toString()).toBe("ax\nyb!");
        expect(text(va)).toBe("ax\nyb!");
        undo(va);
        await sleep(1200);
        expect(text(va)).toBe("ax\nyb");
        expect(ta.toString()).toBe("ax\nyb");
        expect(onUnmerged).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("N1b. a remote insert ending in CR just before an existing LF is not a divergence", async () => {
      const spy = quiet();
      try {
        const docA = makeDoc("x\ny");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const va = mkView("x\ny");
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(va, new FakeSource(docA.getText("t")), { onUnmerged, onError });
        docB.getText("t").insert(1, "Q\r");
        net.flush();
        await sleep(1200);
        expect(text(va).length).toBe(docA.getText("t").length);
        expect(text(va)).toBe("xQ\n\ny");
        expect(onUnmerged).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("N1c. two bound docs receiving the same remote CRLF end equal with no CRLF and no doubled break", async () => {
      const spy = quiet();
      try {
        const docA = makeDoc("ab");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const va = mkView("ab");
        const vb = mkView("ab");
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(va, new FakeSource(docA.getText("t")), { onUnmerged, onError });
        bound(vb, new FakeSource(docB.getText("t")), { onUnmerged, onError });
        const doc3 = cloneDoc(docA);
        doc3.getText("t").insert(1, "x\r\ny");
        const u = Y.encodeStateAsUpdate(doc3);
        Y.applyUpdate(docA, u, REMOTE);
        Y.applyUpdate(docB, u, REMOTE);
        for (let i = 0; i < 3; i++) {
          await sleep(30);
          net.flush();
        }
        await sleep(1200);
        net.flush();
        const ta = docA.getText("t").toString();
        expect(ta).toBe(docB.getText("t").toString());
        expect(ta).toBe("ax\nyb");
        expect(ta.includes("\r")).toBe(false);
        expect(text(va)).toBe("ax\nyb");
        expect(text(vb)).toBe("ax\nyb");
        expect(onUnmerged).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("N1d. a lone CR received by two bound docs is not doubled", async () => {
      const spy = quiet();
      try {
        const docA = makeDoc("ab");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const va = mkView("ab");
        const vb = mkView("ab");
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(va, new FakeSource(docA.getText("t")), { onUnmerged, onError });
        bound(vb, new FakeSource(docB.getText("t")), { onUnmerged, onError });
        const doc3 = cloneDoc(docA);
        doc3.getText("t").insert(1, "\r");
        const u = Y.encodeStateAsUpdate(doc3);
        Y.applyUpdate(docA, u, REMOTE);
        Y.applyUpdate(docB, u, REMOTE);
        for (let i = 0; i < 3; i++) {
          await sleep(30);
          net.flush();
        }
        await sleep(1200);
        net.flush();
        const ta = docA.getText("t").toString();
        expect(ta).toBe(docB.getText("t").toString());
        expect(ta.length).toBe(3);
        expect(text(va)).toBe("a\nb");
        expect(text(vb)).toBe("a\nb");
        expect(onUnmerged).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("N5a. a read-only viewer whose remote apply throws once is not offered its stale text", async () => {
      const spy = quiet();
      try {
        let armed = false;
        const field = StateField.define<null>({
          create: () => null,
          update(v, tr) {
            if (armed && tr.annotation(ySyncAnnotation) !== undefined) {
              armed = false;
              throw new Error("boom");
            }
            return v;
          },
        });
        const docA = makeDoc("Hello");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const view = mkView("Hello", [field], true);
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(view, new FakeSource(docA.getText("t")), { onUnmerged, onError });
        armed = true;
        docB.getText("t").insert(0, "R");
        try {
          net.flush();
        } catch {
          // Yjs rethrows the observer's error.
        }
        await sleep(1200);
        expect(text(view)).toBe("RHello");
        expect(onUnmerged).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("N5b. the step-2 retry after the typing was written to the Y.Text offers nothing", () => {
      const spy = quiet();
      try {
        // Server "AAA mid BBB": pre-sync typing at the end is written; the server's own edits come back as 2 hunks.
        const field = StateField.define<null>({
          create: () => null,
          update(v, tr) {
            if (tr.annotation(bindAnnotation) === true) {
              let n = 0;
              tr.changes.iterChanges(() => {
                n++;
              });
              if (n > 1) throw new Error("boom");
            }
            return v;
          },
        });
        const doc = makeDoc("XAAA mid BBBY");
        const yt = doc.getText("t");
        const src = new FakeSource(yt, false);
        const view = mkView("AAA mid BBB", [field]);
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(view, src, { onUnmerged, onError });
        type(view, 11, "!");
        src.isSynced = true;
        src.fireSync();
        expect(yt.toString()).toMatch(/^XAAA mid BBB(!Y|Y!)$/);
        expect(text(view)).toBe(yt.toString());
        expect(onUnmerged).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("N6. a failed editor cannot be changed by a dispatch", () => {
      const spy = quiet();
      try {
        const field = StateField.define<null>({
          create: () => null,
          update(v, tr) {
            if (tr.annotation(bindAnnotation) === true) throw new Error("boom");
            return v;
          },
        });
        const view = mkView("Hello", [field]);
        const onError = vi.fn();
        bound(view, new FakeSource(makeDoc("World").getText("t")), { onError });
        expect(onError).toHaveBeenCalledTimes(1);
        const before = text(view);
        view.dispatch({ changes: { from: 0, insert: "X" } });
        expect(text(view)).toBe(before);
      } finally {
        spy.mockRestore();
      }
    });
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
  }, 60_000);

  describe("robustness (D-016)", () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const throwingField = (when: (tr: Transaction) => boolean) =>
      StateField.define<null>({
        create: () => null,
        update(v, tr) {
          if (when(tr)) throw new Error("boom");
          return v;
        },
      });
    const changeCount = (tr: Transaction) => {
      let n = 0;
      tr.changes.iterChanges(() => {
        n++;
      });
      return n;
    };
    const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

    it("a. a two-hunk rebind that throws falls back to one full replace and ends bound", () => {
      const spy = quiet();
      try {
        const field = throwingField((tr) => tr.annotation(bindAnnotation) === true && changeCount(tr) > 1);
        const src = new FakeSource(makeDoc("AAA mid BBB").getText("t"));
        const view = mkView("AAA mid BBB", [field]);
        const onError = vi.fn();
        bound(view, src, { onError });
        const newDoc = makeDoc("AXA mid BXB");
        src.ytext = newDoc.getText("t");
        src.fireSync();
        expect(text(view)).toBe("AXA mid BXB");
        expect(onError).not.toHaveBeenCalled();
        type(view, 11, "!");
        expect(newDoc.getText("t").toString()).toBe("AXA mid BXB!");
      } finally {
        spy.mockRestore();
      }
    });

    it("b. a field that throws on every bind transaction fails the binding", () => {
      const spy = quiet();
      try {
        const field = throwingField((tr) => tr.annotation(bindAnnotation) === true);
        const view = mkView("Hello", [field]);
        const onError = vi.fn();
        bound(view, new FakeSource(makeDoc("World").getText("t")), { onError });
        expect(onError).toHaveBeenCalledTimes(1);
        expect(view.state.readOnly).toBe(true);
        expect(view.state.facet(EditorView.editable)).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    it("c. a single throw while applying a remote change is repaired by one rebind", async () => {
      const spy = quiet();
      try {
        let armed = false;
        const field = throwingField((tr) => {
          if (armed && tr.annotation(ySyncAnnotation) !== undefined) {
            armed = false;
            return true;
          }
          return false;
        });
        const docA = makeDoc("Hello");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const view = mkView("Hello", [field]);
        const onError = vi.fn();
        bound(view, new FakeSource(docA.getText("t")), { onError });
        armed = true;
        docB.getText("t").insert(0, "R");
        try {
          net.flush();
        } catch {
          // Yjs rethrows the observer's error.
        }
        await sleep(1100);
        expect(text(view)).toBe(docA.getText("t").toString());
        expect(text(view)).toBe("RHello");
        type(view, 6, "!");
        expect(docA.getText("t").toString()).toBe("RHello!");
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("d. a field that throws on every remote change fails the second divergence", async () => {
      const spy = quiet();
      try {
        const field = throwingField((tr) => tr.annotation(ySyncAnnotation) !== undefined);
        const docA = makeDoc("Hello");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const view = mkView("Hello", [field]);
        const onError = vi.fn();
        bound(view, new FakeSource(docA.getText("t")), { onError });
        for (const ch of ["1", "2"]) {
          docB.getText("t").insert(0, ch);
          try {
            net.flush();
          } catch {
            // Yjs rethrows the observer's error.
          }
          await sleep(1100);
        }
        expect(onError).toHaveBeenCalledTimes(1);
        expect(view.state.readOnly).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("review fixes round 2 (D-023, D-025)", () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const throwingField = (when: (tr: Transaction) => boolean) =>
      StateField.define<null>({
        create: () => null,
        update(v, tr) {
          if (when(tr)) throw new Error("boom");
          return v;
        },
      });
    const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
    const changeCount = (tr: Transaction) => {
      let n = 0;
      tr.changes.iterChanges(() => {
        n++;
      });
      return n;
    };

    it("D-023a. after fail() undo does not touch the Y.Text and no observer is left", async () => {
      const spy = quiet();
      try {
        const field = throwingField((tr) => tr.annotation(ySyncAnnotation) !== undefined);
        const docA = makeDoc("Hello");
        const docB = cloneDoc(docA);
        const net = new Net(docA, docB);
        const ytA = docA.getText("t");
        const view = mkView("Hello", [field]);
        const onError = vi.fn();
        bound(view, new FakeSource(ytA), { onError });
        type(view, 5, "!");
        for (const ch of ["1", "2"]) {
          docB.getText("t").insert(0, ch);
          try {
            net.flush();
          } catch {
            // Yjs rethrows the observer's error.
          }
          await sleep(1100);
        }
        expect(onError).toHaveBeenCalledTimes(1);
        const before = ytA.toString();
        undo(view);
        expect(ytA.toString()).toBe(before);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((ytA as any)._eH.l.length).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    function presyncAmbiguous(extra: import("@codemirror/state").Extension[], onUnmerged = vi.fn()) {
      const doc = makeDoc("AAA mid BBB!");
      const yt = doc.getText("t");
      const src = new FakeSource(yt, false);
      const view = mkView("AAA mid BBB", extra);
      const onError = vi.fn();
      bound(view, src, { onUnmerged, onError });
      type(view, 0, "x");
      notePresyncSave(view, text(view));
      type(view, 1, "y");
      const mine = text(view);
      src.isSynced = true;
      src.fireSync();
      return { view, yt, onUnmerged, onError, mine };
    }

    it("D-025a. a throwing multi-range step 2 retries as the server's text and reports the typing", () => {
      const spy = quiet();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const field = throwingField((tr) => tr.annotation(bindAnnotation) === true && changeCount(tr) > 1);
        const { view, yt, onUnmerged, onError, mine } = presyncAmbiguous([field]);
        expect(text(view)).toBe("AAA mid BBB!");
        expect(yt.toString()).toBe("AAA mid BBB!");
        expect(onUnmerged).toHaveBeenCalledTimes(1);
        expect(onUnmerged).toHaveBeenCalledWith(mine);
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    });

    it("D-025b. a field throwing on every bind transaction reports the error and the typing", () => {
      const spy = quiet();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const field = throwingField((tr) => tr.annotation(bindAnnotation) === true);
        const { onUnmerged, onError, mine } = presyncAmbiguous([field]);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onUnmerged).toHaveBeenCalledTimes(1);
        expect(onUnmerged).toHaveBeenCalledWith(mine);
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    });

    it("D-025c. a crashed ySync is repaired by a rebind and the lost keystroke is offered", async () => {
      const spy = quiet();
      try {
        const doc = makeDoc("Hello");
        const yt = doc.getText("t");
        const view = mkView("Hello");
        const onUnmerged = vi.fn();
        const onError = vi.fn();
        bound(view, new FakeSource(yt), { onUnmerged, onError });
        vi.spyOn(yt, "insert").mockImplementationOnce(() => {
          throw new Error("ySync crashed");
        });
        type(view, 5, "!");
        expect(text(view)).toBe("Hello!");
        expect(yt.toString()).toBe("Hello");
        await sleep(1200);
        expect(text(view)).toBe(yt.toString());
        expect(onUnmerged).toHaveBeenCalledTimes(1);
        expect(onUnmerged).toHaveBeenCalledWith("Hello!");
        expect(onError).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("pre-sync exact-base rule (D-019)", () => {
    function run(opts: {
      initial: string;
      edits: (view: EditorView) => void;
      server: string;
    }) {
      const doc = makeDoc(opts.server);
      const yt = doc.getText("t");
      const src = new FakeSource(yt, false);
      const view = mkView(opts.initial);
      const onUnmerged = vi.fn();
      bound(view, src, { onUnmerged });
      opts.edits(view);
      src.isSynced = true;
      src.fireSync();
      return { view, yt, onUnmerged };
    }

    it("1. saved snapshot, none equals the server: the server wins and the typing is reported", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { view, yt, onUnmerged } = run({
          initial: "",
          edits: (v) => {
            type(v, 0, "hello world");
            notePresyncSave(v, "hello world");
          },
          server: "world",
        });
        expect(text(view)).toBe("world");
        expect(yt.toString()).toBe("world");
        expect(onUnmerged).toHaveBeenCalledTimes(1);
        expect(onUnmerged).toHaveBeenCalledWith("hello world");
      } finally {
        warn.mockRestore();
      }
    });

    it("2. the server contains the typing but the text still differs: reported (D-023)", () => {
      const { view, yt, onUnmerged } = run({
        initial: "",
        edits: (v) => {
          type(v, 0, "hello world");
          notePresyncSave(v, "hello world");
        },
        server: "hello world!",
      });
      expect(text(view)).toBe("hello world!");
      expect(yt.toString()).toBe("hello world!");
      expect(onUnmerged).toHaveBeenCalledTimes(1);
      expect(onUnmerged).toHaveBeenCalledWith("hello world");
    });

    it("2b. a pre-sync deletion the server never saw is reported (D-023)", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { view, yt, onUnmerged } = run({
          initial: "alpha beta gamma",
          edits: (v) => {
            v.dispatch({ changes: { from: 10, to: 16 }, userEvent: "delete.backward" });
            notePresyncSave(v, "alpha beta");
          },
          server: "alpha beta gamma delta",
        });
        expect(text(view)).toBe("alpha beta gamma delta");
        expect(yt.toString()).toBe("alpha beta gamma delta");
        expect(onUnmerged).toHaveBeenCalledTimes(1);
        expect(onUnmerged).toHaveBeenCalledWith("alpha beta");
      } finally {
        warn.mockRestore();
      }
    });

    it("3. the server equals the saved snapshot: only the later typing is written", () => {
      const { view, yt, onUnmerged } = run({
        initial: "Title\n",
        edits: (v) => {
          type(v, 6, "para one\n");
          notePresyncSave(v, text(v));
          type(v, text(v).length, "para two\n");
        },
        server: "Title\npara one\n",
      });
      expect(text(view)).toBe("Title\npara one\npara two\n");
      expect(yt.toString()).toBe("Title\npara one\npara two\n");
      expect(onUnmerged).not.toHaveBeenCalled();
    });

    it("4. the server equals the saved snapshot and nothing followed", () => {
      const { view, yt } = run({
        initial: "ab",
        edits: (v) => {
          type(v, 2, "c");
          notePresyncSave(v, "abc");
        },
        server: "abc",
      });
      expect(text(view)).toBe("abc");
      expect(yt.toString()).toBe("abc");
    });

    it("5. no save: a 3-way rebase onto the server's change", () => {
      const { view, yt } = run({
        initial: "Hello world",
        edits: (v) => type(v, 11, "!"),
        server: "> Hello world",
      });
      expect(text(view)).toBe("> Hello world!");
      expect(yt.toString()).toBe("> Hello world!");
    });
  });

  it("M2. isLocalUpdate tells remote and bind changes from typing", () => {
    const kinds: boolean[] = [];
    const docA = makeDoc("Hello");
    const docB = cloneDoc(docA);
    const net = new Net(docA, docB);
    const src = new FakeSource(docA.getText("t"), false);
    const view = mkView("Hello", [
      EditorView.updateListener.of((u) => {
        if (u.docChanged) kinds.push(isLocalUpdate(u));
      }),
    ]);
    bound(view, src);
    src.isSynced = true;
    src.fireSync();
    kinds.length = 0;
    docB.getText("t").insert(5, "!");
    net.flush();
    expect(kinds).toEqual([false]);
    kinds.length = 0;
    src.ytext = makeDoc("Other").getText("t");
    src.fireSync();
    expect(kinds).toEqual([false]);
    kinds.length = 0;
    type(view, 5, "x");
    expect(kinds).toEqual([true]);
  });

  it("M3. a paste is its own undo step", () => {
    const { va } = pair("");
    type(va, 0, "a");
    type(va, 1, "b");
    va.dispatch({ changes: { from: 2, insert: "XYZ" }, userEvent: "input.paste" });
    expect(text(va)).toBe("abXYZ");
    undo(va);
    expect(text(va)).toBe("ab");
  });
  it("D-022. undo after a remote change is a local update; the remote one is not", () => {
    const kinds: boolean[] = [];
    const docA = makeDoc("Hello");
    const docB = cloneDoc(docA);
    const net = new Net(docA, docB);
    const view = mkView("Hello", [
      EditorView.updateListener.of((u) => {
        if (u.docChanged) kinds.push(isLocalUpdate(u));
      }),
    ]);
    bound(view, new FakeSource(docA.getText("t")));
    docB.getText("t").insert(0, "R");
    net.flush();
    type(view, 6, "!");
    kinds.length = 0;
    undo(view);
    expect(text(view)).toBe("RHello");
    expect(kinds).toEqual([true]);
    kinds.length = 0;
    docB.getText("t").insert(0, "S");
    net.flush();
    expect(kinds).toEqual([false]);
  });
});
