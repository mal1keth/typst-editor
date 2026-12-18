import "@/test/dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { notePresyncSave } from "@/lib/collaboration/editor-binding";

vi.mock("@/lib/collaboration/yjs-setup", () => ({
  textSource: (c: { __src: unknown }) => c.__src,
}));

import { EditorPanel } from "@/components/Editor/EditorPanel";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

class FakeCollabSource {
  doc = new Y.Doc();
  isSynced = false;
  listeners = new Set<() => void>();
  text() {
    return this.doc.getText("t");
  }
  synced() {
    return this.isSynced;
  }
  onSync(l: () => void) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }
  /** The server's first sync carrying `serverText`. */
  sync(serverText: string) {
    const server = new Y.Doc();
    server.getText("t").insert(0, serverText);
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(server), { remote: true });
    this.isSynced = true;
    for (const l of [...this.listeners]) l();
  }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

interface Harness {
  root: Root;
  props: Record<string, unknown>;
  render(p: Record<string, unknown>): Promise<void>;
  view(): EditorView;
  container: HTMLElement;
}

const roots: Root[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
});

async function mount(initial: Record<string, unknown>): Promise<Harness> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const h: Harness = {
    root,
    container,
    props: {},
    async render(p) {
      h.props = { ...h.props, ...p };
      await act(async () => root.render(createElement(EditorPanel as never, h.props as never)));
    },
    view() {
      return EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    },
  };
  await h.render({ onChange: () => {}, collab: null, ...initial });
  return h;
}

const C = "alpha\nbeta\n";
const type = (v: EditorView, at: number, text: string) =>
  v.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, userEvent: "input.type" });

// The first editor in a worker pays CodeMirror's and jsdom's cold setup. Under a heavily loaded full run
// that alone could pass the default 5 s, so it happens here, in a hook with its own timeout, and every row
// gets a longer limit too. No row's assertions change.
const ROW_TIMEOUT_MS = 20_000;
beforeAll(async () => {
  const warm = await mount({ initialContent: C, locked: true });
  const i = roots.indexOf(warm.root);
  if (i >= 0) roots.splice(i, 1);
  await act(async () => warm.root.unmount());
}, 60_000);

describe("EditorPanel lock (D-043.2)", { timeout: ROW_TIMEOUT_MS }, () => {
  it("1. locked: typing and annotation-free changes are dropped; selection and jumps work", async () => {
    const h = await mount({ initialContent: C, locked: true });
    const v = h.view();
    type(v, 0, "X");
    expect(v.state.doc.toString()).toBe(C);
    v.dispatch({ changes: { from: 0, insert: "B" } }); // format-bar-like edit, no annotations
    expect(v.state.doc.toString()).toBe(C);
    v.dispatch({ selection: { anchor: 3 }, userEvent: "select.pointer" });
    expect(v.state.selection.main.head).toBe(3);
    await h.render({ jumpTo: { offset: 6, compiledText: C, seq: 1, focus: false } });
    expect(v.state.selection.main.head).toBe(6);
    expect(v.state.doc.toString()).toBe(C);
  });

  it("2. locked with a collab whose server text differs: first sync still replaces the text", async () => {
    const S = "alpha\nbeta gamma\n";
    const h = await mount({ initialContent: C, locked: true });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    src.sync(S);
    await flush();
    expect(h.view().state.doc.toString()).toBe(S);
  });

  it("3. unlocking re-enables typing", async () => {
    const h = await mount({ initialContent: C, locked: true });
    const v = h.view();
    type(v, 0, "X");
    expect(v.state.doc.toString()).toBe(C);
    await h.render({ locked: false });
    type(v, 0, "X");
    expect(v.state.doc.toString()).toBe("X" + C);
  });

  it("4. review C1: ignored keys, unlock, type, presync save of the current text, type, sync: no doubling", async () => {
    const h = await mount({ initialContent: C, locked: true, collabExpected: true });
    const v = h.view();
    const onUnmerged = vi.fn();
    type(v, 0, "X");
    expect(v.state.doc.toString()).toBe(C);
    await h.render({ locked: false });
    type(v, 0, "X");
    // EditorLayout's save before the first sync: the current text goes to disk and is noted.
    const current = v.state.doc.toString();
    notePresyncSave(v, current);
    const disk = current;
    type(v, 1, "Y");
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src }, onUnmergedEdits: onUnmerged });
    src.sync(disk); // the server doc is loaded from disk
    await flush();
    expect(v.state.doc.toString()).toBe("XYalpha\nbeta\n");
    expect(onUnmerged).not.toHaveBeenCalled();
  });
});

describe("EditorPanel lock notice and undo (D-044)", { timeout: ROW_TIMEOUT_MS }, () => {
  const beforeInput = () => new window.Event("beforeinput", { bubbles: true, cancelable: true });
  const yUndo = (v: EditorView) => yUndoManagerKeymap.find((k) => k.key === "Mod-z")!.run!(v);

  it("A1. locked: a beforeinput event calls onLockedInput once and changes nothing", async () => {
    const onLockedInput = vi.fn();
    const h = await mount({ initialContent: C, locked: true, onLockedInput });
    const v = h.view();
    v.contentDOM.dispatchEvent(beforeInput());
    expect(onLockedInput).toHaveBeenCalledTimes(1);
    expect(v.state.doc.toString()).toBe(C);
  });

  it("A2. locked: a format-bar-like dispatch is dropped and calls onLockedInput after a microtask", async () => {
    const onLockedInput = vi.fn();
    const h = await mount({ initialContent: C, locked: true, onLockedInput });
    const v = h.view();
    v.dispatch({ changes: { from: 0, insert: "B" } });
    expect(v.state.doc.toString()).toBe(C);
    await Promise.resolve();
    await Promise.resolve();
    expect(onLockedInput).toHaveBeenCalledTimes(1);
  });

  it("A3. unlocked: beforeinput and typing do not call onLockedInput", async () => {
    const onLockedInput = vi.fn();
    const h = await mount({ initialContent: C, locked: false, onLockedInput });
    const v = h.view();
    v.contentDOM.dispatchEvent(beforeInput());
    type(v, 0, "X");
    await flush();
    expect(v.state.doc.toString()).toBe("X" + C);
    expect(onLockedInput).not.toHaveBeenCalled();
  });

  it("A4. locked collab: first sync gets through; after unlock, y-undo never reaches the compiled text", async () => {
    const S = "alpha\nbeta gamma\n";
    const h = await mount({ initialContent: C, locked: true });
    const v = h.view();
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    src.sync(S);
    await flush();
    expect(v.state.doc.toString()).toBe(S);
    await h.render({ locked: false });
    type(v, 0, "X");
    expect(v.state.doc.toString()).toBe("X" + S);
    yUndo(v);
    expect(v.state.doc.toString()).toBe(S);
    yUndo(v);
    expect(v.state.doc.toString()).toBe(S);
  });

  it("A5. mismatch remount: fresh editor shows the server text; undo cannot reach the compiled text", async () => {
    const S = "alpha\nbeta gamma\n";
    const h = await mount({ initialContent: C, locked: true });
    await h.render({ key: "remount", initialContent: S, locked: false });
    const v = h.view();
    expect(v.state.doc.toString()).toBe(S);
    type(v, 0, "X");
    expect(v.state.doc.toString()).toBe("X" + S);
    undo(v);
    expect(v.state.doc.toString()).toBe(S);
    undo(v);
    expect(v.state.doc.toString()).toBe(S);
  });
});
