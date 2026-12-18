import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
const yUndo = (v: EditorView) => yUndoManagerKeymap.find((k) => k.key === "Mod-z")!.run!(v);
import { jumpAnnotation } from "@/lib/jump";
import { mapOffset } from "@/lib/textMap";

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
  /** Simulates the server's first sync carrying `serverText`. */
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
  container: HTMLElement;
  props: Record<string, unknown>;
  render(p: Record<string, unknown>): Promise<void>;
  view(): EditorView;
  applied: number[];
  changes: { content: string; local: boolean }[];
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
  const applied: number[] = [];
  const changes: { content: string; local: boolean }[] = [];
  const h: Harness = {
    root,
    container,
    props: {},
    applied,
    changes,
    async render(p) {
      h.props = { ...h.props, ...p };
      await act(async () => root.render(createElement(EditorPanel as never, h.props as never)));
    },
    view() {
      return EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement)!;
    },
  };
  await h.render({
    onChange: (content: string, local: boolean) => changes.push({ content, local }),
    onJumpApplied: (seq: number) => applied.push(seq),
    collabExpected: true,
    collab: null,
    ...initial,
  });
  return h;
}

// Fetched over HTTP (disk); the server's Yjs text (= compiled text) has an extra line before the target.
const FETCHED = "aaa\nbbb\nthe TARGET word\nccc\n";
const SERVER = "aaa\ninserted by a collaborator\nbbb\nthe TARGET word\nccc\n";
const OFF = SERVER.indexOf("TARGET");

function jumpSpecs(view: EditorView) {
  return vi.spyOn(view, "dispatch");
}
function jumpCalls(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.filter((c: unknown[]) => {
    const spec = c[0] as { annotations?: unknown };
    const anns = Array.isArray(spec?.annotations) ? spec.annotations : [spec?.annotations];
    return anns.some((a) => a && (a as { type: unknown }).type === jumpAnnotation);
  });
}

describe("EditorPanel jump re-placement", () => {
  it("cross-file: placed on fetched text, re-placed on first sync; no Y writes, no local change", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    const v = h.view();
    expect(v.state.selection.main.head).toBe(mapOffset(SERVER, FETCHED, OFF));
    expect(h.applied).toEqual([1]);
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    let yLocal = 0;
    src.doc.on("update", (_u: Uint8Array, _o: unknown, _d: Y.Doc, tr: Y.Transaction) => {
      if (tr.local) yLocal++;
    });
    await h.render({ collab: { __src: src } });
    expect(src.listeners.size).toBe(2); // binding + relay
    const spy = jumpSpecs(v);
    src.sync(SERVER);
    await flush();
    expect(v.state.doc.toString()).toBe(SERVER);
    expect(v.state.selection.main.head).toBe(OFF);
    expect(jumpCalls(spy)).toHaveLength(1);
    expect(h.changes.filter((c) => c.local)).toHaveLength(0);
    // Undo must not touch the text (no UndoManager step from the jump).
    v.dispatch({ changes: { from: 0, insert: "E" }, userEvent: "input.type" });
    expect(h.changes.filter((c) => c.local)).toHaveLength(1);
    yUndo(v);
    expect(v.state.doc.toString()).toBe(SERVER);
    const afterFirst = yLocal;
    yUndo(v); // nothing left: the re-placement added no step
    expect(v.state.doc.toString()).toBe(SERVER);
    expect(yLocal).toBe(afterFirst);
    expect(src.text().toString()).toBe(SERVER);
  });

  it("typing before the sync ends the re-placement", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    const v = h.view();
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    const at = v.state.selection.main.head;
    v.dispatch({ changes: { from: at, insert: "Z" }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    const spy = jumpSpecs(v);
    src.sync(SERVER);
    await flush();
    expect(jumpCalls(spy)).toHaveLength(0);
    expect(v.state.doc.toString()).toContain("the ZTARGET");
    expect(src.listeners.size).toBe(2);
  });

  it("a click (select event) before the sync ends the re-placement", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    const v = h.view();
    await h.render({ jumpTo: null });
    v.dispatch({ selection: { anchor: 1 }, userEvent: "select.pointer" });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    const spy = jumpSpecs(v);
    src.sync(SERVER);
    await flush();
    expect(jumpCalls(spy)).toHaveLength(0);
    expect(v.state.selection.main.head).toBe(1);
  });

  it("unmount before the sync: every subscription removed; late sync harmless", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    expect(src.listeners.size).toBe(2);
    await act(async () => h.root.unmount());
    roots.splice(roots.indexOf(h.root), 1);
    expect(src.listeners.size).toBe(0);
    expect(() => src.sync(SERVER)).not.toThrow();
    await flush();
  });

  it("collab arrives already synced (draining reuse): re-placed", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    const v = h.view();
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    const server = new Y.Doc();
    server.getText("t").insert(0, SERVER);
    Y.applyUpdate(src.doc, Y.encodeStateAsUpdate(server));
    src.isSynced = true;
    const spy = jumpSpecs(v);
    await h.render({ collab: { __src: src } });
    await flush();
    expect(v.state.doc.toString()).toBe(SERVER);
    expect(v.state.selection.main.head).toBe(OFF);
    expect(jumpCalls(spy)).toHaveLength(1);
  });

  it("two jumps before the sync: only the second re-places; no listener leak", async () => {
    const src = new FakeCollabSource();
    const h = await mount({ initialContent: FETCHED, collab: { __src: src } });
    const v = h.view();
    await h.render({ jumpTo: { offset: 0, compiledText: SERVER, seq: 1, focus: false } });
    await h.render({ jumpTo: { offset: OFF, compiledText: SERVER, seq: 2, focus: false } });
    expect(h.applied).toEqual([1, 2]);
    expect(src.listeners.size).toBe(2);
    const spy = jumpSpecs(v);
    src.sync(SERVER);
    await flush();
    expect(jumpCalls(spy)).toHaveLength(1);
    expect(v.state.selection.main.head).toBe(OFF);
  });

  it("same jumpTo re-rendered (collabExpected flips): applied once", async () => {
    const jt = { offset: OFF, compiledText: SERVER, seq: 5, focus: false };
    const h = await mount({ initialContent: SERVER, jumpTo: jt });
    const v = h.view();
    const spy = jumpSpecs(v);
    await h.render({ collabExpected: false });
    await h.render({ jumpTo: { ...jt } });
    expect(jumpCalls(spy)).toHaveLength(0);
    expect(h.applied).toEqual([5]);
  });

  it("surrogates: server text differs around an emoji; selection never splits a pair", async () => {
    const fetched = "x😀y\nTARGET\n";
    const server = "x😀😀y\nTARGET\n";
    // offset inside the compiled text's second emoji (between its surrogates)
    const off = 4;
    const h = await mount({ initialContent: fetched, jumpTo: { offset: off, compiledText: server, seq: 1, focus: false } });
    const v = h.view();
    const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
    let d = v.state.doc.toString();
    let p = v.state.selection.main.head;
    expect(isLow(d.charCodeAt(p))).toBe(false);
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    src.sync(server);
    await flush();
    d = v.state.doc.toString();
    p = v.state.selection.main.head;
    expect(d).toBe(server);
    expect(p).toBeLessThanOrEqual(d.length);
    expect(isLow(d.charCodeAt(p))).toBe(false);
  });

  it("presync typing BEFORE the jump, then jump, then sync: re-placed against merged text", async () => {
    const h = await mount({ initialContent: FETCHED });
    const v = h.view();
    v.dispatch({ changes: { from: 0, insert: "QQ" }, userEvent: "input.type" });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    await h.render({ jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false } });
    const spy = jumpSpecs(v);
    src.sync(SERVER);
    await flush();
    const d = v.state.doc.toString();
    expect(d).toBe("QQ" + SERVER);
    expect(jumpCalls(spy)).toHaveLength(1);
    expect(d.slice(v.state.selection.main.head, v.state.selection.main.head + 6)).toBe("TARGET");
  });
  it("a remounted editor (new key) applies the same jumpTo; same key does not", async () => {
    const jt = { offset: OFF, compiledText: SERVER, seq: 7, focus: false };
    const h = await mount({ initialContent: SERVER, jumpTo: jt });
    expect(h.applied).toEqual([7]);
    await h.render({ jumpTo: { ...jt } });
    expect(h.applied).toEqual([7]);
    await h.render({ key: "other" });
    expect(h.applied).toEqual([7, 7]);
    expect(h.view().state.selection.main.head).toBe(OFF);
  });

  it("relay runs after the binding's sync transaction (doc is synced at re-placement)", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    const v = h.view();
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    const docsAtJump: string[] = [];
    const orig = v.dispatch.bind(v) as (...a: unknown[]) => void;
    vi.spyOn(v, "dispatch").mockImplementation(((...a: unknown[]) => {
      const spec = a[0] as { annotations?: unknown };
      const anns = Array.isArray(spec?.annotations) ? spec.annotations : [spec?.annotations];
      if (anns.some((x) => x && (x as { type: unknown }).type === jumpAnnotation)) {
        docsAtJump.push(v.state.doc.toString());
      }
      orig(...a);
    }) as never);
    src.sync(SERVER);
    await flush();
    expect(docsAtJump).toEqual([SERVER]);
  });

  it("unmount leaves no re-placement after a late sync", async () => {
    const h = await mount({
      initialContent: FETCHED,
      jumpTo: { offset: OFF, compiledText: SERVER, seq: 1, focus: false },
    });
    const v = h.view();
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    const spy = jumpSpecs(v);
    await act(async () => h.root.unmount());
    roots.splice(roots.indexOf(h.root), 1);
    expect(src.listeners.size).toBe(0);
    src.sync(SERVER);
    await flush();
    expect(jumpCalls(spy)).toHaveLength(0);
  });

  // D-042.1: expected to FAIL until the flash fix lands (F-2).
  it("flash: re-placing onto text the sync changed flashes the cursor's new line", async () => {
    const fetched = "= Title\n\nintro\n";
    const server = "= Title\n\nnew para one\nnew para two\nthe TARGET line\n\nintro\n";
    const off = server.indexOf("TARGET");
    const h = await mount({
      initialContent: fetched,
      jumpTo: { offset: off, compiledText: server, seq: 1, focus: false },
    });
    const v = h.view();
    await h.render({ jumpTo: null });
    const src = new FakeCollabSource();
    await h.render({ collab: { __src: src } });
    src.sync(server);
    await flush();
    const cursorLine = v.state.doc.lineAt(v.state.selection.main.head);
    expect(cursorLine.text).toBe("the TARGET line");
    const flashed = [...h.container.querySelectorAll(".cm-jumpTarget")].map((e) => e.textContent);
    expect(flashed).toEqual(["the TARGET line"]);
  });
});
