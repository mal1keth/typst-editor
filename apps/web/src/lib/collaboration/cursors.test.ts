import "@/test/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { editorExtensions } from "@/components/Editor/editorExtensions";
import { createCursors, MAX_PEERS, PEER_COLOURS, type Cursors, type Position } from "./cursors";
import { bindEditor, isLocalUpdate, type EditorBinding } from "./editor-binding";
import { remoteCursorField } from "./remote-cursors";
import { decodeServerMessage } from "./wire";

const cleanups: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** An editor bound to a text of its own, with the cursor channel a socket would drive. */
function open(text: string) {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  const sent: { anchor: Position; head: Position }[] = [];
  const cursors = createCursors((m) => sent.push(JSON.parse(m).selection) > 0);
  let localEdits = 0;
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: editorExtensions({ readOnly: false, onUpdate: (u) => void (u.docChanged && isLocalUpdate(u) && localEdits++) }),
    }),
    parent: document.body,
  });
  let onSync = () => {};
  const source = {
    ytext: doc.getText("content"),
    text: () => source.ytext,
    synced: () => true,
    onSync: (listener: () => void) => ((onSync = listener), () => {}),
    cursors,
  };
  const binding: EditorBinding = bindEditor(view, source);
  cleanups.push(() => (binding.destroy(), view.destroy()));
  return {
    doc, view, cursors, sent, binding, source,
    sync: () => onSync(),
    localEdits: () => localEdits,
    drawn: () => [...view.state.field(remoteCursorField).values()],
    /** Selects, and lets the throttled send go out. */
    select(anchor: number, head = anchor) {
      view.dispatch({ selection: { anchor, head } });
      vi.advanceTimersByTime(100);
    },
  };
}

/** A relayed cursor as the server sends it. */
function relay(cursors: Cursors, from: number, selection: unknown, more: object = {}) {
  const msg = decodeServerMessage(JSON.stringify({ type: "awareness", from, userId: `u${from}`, name: `P${from}`, selection, ...more }));
  if (msg?.type === "awareness") cursors.receive(msg);
  return msg !== null;
}
const others = (cursors: Cursors, yes = true, left?: number) => cursors.receive({ type: "peers", others: yes, left });
const at = (doc: Y.Doc, anchor: number, head = anchor) => {
  const id = (i: number) => {
    const { item } = Y.createRelativePositionFromTypeIndex(doc.getText("content"), i);
    return item && [item.client, item.clock];
  };
  return { anchor: id(anchor), head: id(head) };
};

it("sends this tab's cursor only while someone is there, only when it moved, and at most ten times a second", () => {
  const e = open("Hello world");
  e.select(3);
  expect(e.sent).toHaveLength(0);

  others(e.cursors);
  vi.advanceTimersByTime(100);
  expect(e.sent).toEqual([at(e.doc, 3)]);
  for (let i = 0; i < 1000; i++) {
    e.view.dispatch({ selection: { anchor: i % 11 } });
    vi.advanceTimersByTime(1);
  }
  expect(e.sent.length).toBeGreaterThan(5);
  expect(e.sent.length).toBeLessThanOrEqual(11);

  e.select(5, 11);
  expect(e.sent.at(-1)).toEqual(at(e.doc, 5, 11));
  const n = e.sent.length;
  e.select(5, 11);
  // Typing by someone else elsewhere moves the offset, not the character the cursor stands at.
  e.doc.transact(() => e.doc.getText("content").insert(0, ">> "), "remote");
  vi.advanceTimersByTime(60_000);
  expect(e.sent).toHaveLength(n);

  others(e.cursors, false);
  e.select(1);
  expect(e.sent).toHaveLength(n);
});

it("moving cursors, one's own or others', is no edit: not in the text, its history, undo or the autosave", () => {
  const e = open("Hello world");
  others(e.cursors);
  const type = (from: number) => e.view.dispatch({ changes: { from, insert: "x" }, userEvent: "input.type" });
  type(0);
  const before = { text: e.view.state.doc, state: Y.encodeStateAsUpdate(e.doc) };
  relay(e.cursors, 1, at(e.doc, 2, 7));
  e.select(4, 9);
  relay(e.cursors, 1, at(e.doc, 5));
  e.cursors.receive({ type: "peers", others: true, left: 1 });
  expect(e.sent).toHaveLength(1);
  expect(e.view.state.doc).toBe(before.text);
  expect(Y.encodeStateAsUpdate(e.doc)).toEqual(before.state);
  expect(e.localEdits()).toBe(1);
  // Typing on is still the same undo step.
  type(3);
  yUndoManagerKeymap.find((k) => k.key === "Mod-z")!.run!(e.view);
  expect(e.view.state.doc.toString()).toBe("Hello world");
});

it("another's cursor follows the text, survives a rebind, and goes when its owner does", () => {
  const e = open("Hello world");
  relay(e.cursors, 1, at(e.doc, 6, 11), { name: "Ada" });
  expect(e.drawn()).toMatchObject([{ name: "Ada", anchor: 6, head: 11 }]);
  e.view.dispatch({ changes: { from: 0, insert: "Oh. " }, userEvent: "input.type" });
  e.doc.transact(() => e.doc.getText("content").delete(4, 6), "remote");
  expect(e.view.state.doc.toString()).toBe("Oh. world");
  expect(e.drawn()).toMatchObject([{ anchor: 4, head: 9 }]);

  // The same history in a new document, as after a refused restore.
  const next = new Y.Doc();
  Y.applyUpdate(next, Y.encodeStateAsUpdate(e.doc));
  e.source.ytext = next.getText("content");
  e.sync();
  expect(e.drawn()).toMatchObject([{ name: "Ada", anchor: 4, head: 9 }]);

  relay(e.cursors, 2, at(next, 0));
  others(e.cursors, true, 1);
  expect(e.drawn()).toMatchObject([{ name: "P2" }]);
  relay(e.cursors, 2, null);
  expect(e.drawn()).toEqual([]);
  relay(e.cursors, 2, at(next, 0));
  e.cursors.reset();
  expect(e.drawn()).toEqual([]);
});

it("an editor that leaves the file takes its cursor back", () => {
  const e = open("Hello world");
  others(e.cursors);
  e.select(3);
  e.binding.destroy();
  expect(e.sent).toEqual([at(e.doc, 3), null]);
});

it("ignores positions that make no sense, without an error", () => {
  const errors = vi.spyOn(console, "error");
  const e = open("Hello world");
  relay(e.cursors, 1, at(e.doc, 3));
  const good = at(e.doc, 1).anchor!;
  const bad: unknown[] = [
    undefined, 7, "x", [], {}, { anchor: good }, { anchor: good, head: 3 }, { anchor: good, head: [good[0]] },
    { anchor: good, head: [good[0], -1] }, { anchor: good, head: [good[0], 0.5] }, { anchor: good, head: ["1", 0] },
    { anchor: good, head: [good[0], 1e300] }, { anchor: good, head: { tname: "other" } }, { anchor: good, head: [good[0], 0, 0] },
  ];
  for (const selection of bad) expect(relay(e.cursors, 1, selection), JSON.stringify(selection)).toBe(false);
  expect(relay(e.cursors, 1, at(e.doc, 1), { pad: "x".repeat(1024) })).toBe(false);
  expect(relay(e.cursors, "1" as unknown as number, at(e.doc, 1))).toBe(false);
  // Well formed, but no character of this text.
  relay(e.cursors, 1, { anchor: [good[0], 1_000_000], head: [12345, 0] });
  expect(e.drawn()).toMatchObject([{ anchor: 3, head: 3 }]);
  expect([...e.doc.share.keys()]).toEqual(["content"]);
  expect(errors).not.toHaveBeenCalled();
});

it("draws a limited number of cursors, each with its own name as text and cut short", () => {
  vi.spyOn(EditorView.prototype, "coordsAtPos").mockReturnValue({ left: 9, right: 9, top: 40, bottom: 56 });
  const e = open("Hello world");
  for (let i = 1; i <= MAX_PEERS + 5; i++) relay(e.cursors, i, at(e.doc, 1), { name: `<img src=x>${"😀".repeat(90)}` });
  expect(e.drawn()).toHaveLength(MAX_PEERS);
  expect(new Set(e.drawn().slice(0, PEER_COLOURS.length).map((c) => c.colour)).size).toBe(PEER_COLOURS.length);
  vi.advanceTimersByTime(50); // the editor's next measure draws
  const labels = [...e.view.dom.querySelectorAll(".cm-peerCaret span")];
  expect(labels).toHaveLength(MAX_PEERS);
  expect(labels[0]).toMatchObject({ childElementCount: 0, textContent: `<img src=x>${"😀".repeat(29)}` });
  expect(e.view.contentDOM.querySelector("[class*=cm-peer]")).toBeNull();
});

it("a name comes up when its cursor starts to move, by hand or by typing, and not again while it goes on", () => {
  const e = open("Hello world");
  const type = (text: string) => e.doc.transact(() => e.doc.getText("content").insert(e.drawn()[0].head, text), "remote");
  relay(e.cursors, 1, at(e.doc, 5));
  const first = e.drawn()[0].shownAt;
  for (let i = 0; i < 10; i++) {
    vi.advanceTimersByTime(500);
    type("x");
  }
  expect(e.drawn()[0].shownAt).toBe(first);
  vi.advanceTimersByTime(1500);
  e.doc.transact(() => e.doc.getText("content").insert(0, "y"), "remote"); // not at the cursor
  expect(e.drawn()[0].shownAt).toBe(first);
  type("z");
  expect(e.drawn()[0].shownAt).toBeGreaterThan(first);
});

it("typing right at someone's resting cursor leaves it where its owner has it, and its name down", () => {
  const e = open("Hello world");
  relay(e.cursors, 1, at(e.doc, 5));
  relay(e.cursors, 2, at(e.doc, 5, 8));
  const before = e.drawn();
  vi.advanceTimersByTime(5000);
  e.view.dispatch({ changes: { from: 5, insert: "abc" }, userEvent: "input.type" });
  expect(e.drawn()).toMatchObject([{ anchor: 5, head: 5 }, { anchor: 8, head: 11 }]);
  // The owner's tab says where it is by the new character it now stands before.
  relay(e.cursors, 1, at(e.doc, 5));
  expect(e.drawn().map((c) => c.shownAt)).toEqual(before.map((c) => c.shownAt));
});

it("typing in a large document stays fast with every cursor in it, and so does placing them", () => {
  vi.useRealTimers();
  const e = open("A line of the document.\n".repeat(20_000));
  // Edited all over, as after a long session: a position is found by walking these pieces.
  e.doc.transact(() => {
    for (let i = 0; i < 2000; i++) e.doc.getText("content").insert(i * 200, "y");
  }, "remote");
  const length = e.view.state.doc.length;
  /** The best of five rounds: a busy machine makes some slow. */
  const best = (n: number, round: () => void) =>
    Math.min(...Array.from({ length: 5 }, () => {
      const t = performance.now();
      round();
      return (performance.now() - t) / n;
    }));
  const type = () =>
    best(10, () => {
      for (let i = 0; i < 10; i++) e.view.dispatch({ changes: { from: 1000 + i, insert: "x" }, userEvent: "input.type" });
    });
  const alone = type();
  let step = 0;
  const perMove = best(MAX_PEERS, () => {
    step++;
    for (let i = 1; i <= MAX_PEERS; i++) relay(e.cursors, i, at(e.doc, i, length - step));
  });
  const together = type();
  console.info(`per keystroke ${alone.toFixed(2)} ms alone, ${together.toFixed(2)} ms with ${MAX_PEERS}; per move ${perMove.toFixed(2)} ms`);
  expect(together).toBeLessThan(alone * 2 + 5);
  expect(perMove).toBeLessThan(10);
}, 20_000); // It takes 2.5 to 4.4 s in CI; the default limit is 5 s.

it("the colours carry white text, and show on every light and dark surface", () => {
  const luminance = (hex: string) =>
    [0.2126, 0.7152, 0.0722].reduce((sum, w, i) => {
      const c = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
      return sum + w * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const c of PEER_COLOURS) {
    expect(ratio(c, "#ffffff"), c).toBeGreaterThanOrEqual(4.5);
    // --surface in styles/tokens.css: Paper and Slate, light and dark.
    for (const surface of ["#fffdf9", "#ffffff", "#221e19", "#1b2025"]) expect(ratio(c, surface), c).toBeGreaterThanOrEqual(3);
  }
});
