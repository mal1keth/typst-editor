import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { jumpAnnotation } from "@/lib/jump";
import { setJumpLine } from "./jumpHighlight";
import type { SyncSource } from "./jumpReplacement";
import { applyJump, createSyncRelay } from "./applyJump";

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

class FakeSource implements SyncSource {
  isSynced = false;
  listeners = new Set<() => void>();
  synced() {
    return this.isSynced;
  }
  onSync(l: () => void) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }
  fire() {
    for (const l of [...this.listeners]) l();
  }
}

interface Rec {
  anchor: number;
  jump: boolean;
  scroll: boolean;
  flash: boolean;
  flashAt: number | null | undefined;
}

const sameType = (a: unknown, b: unknown) =>
  (a as { type: unknown }).type === (b as { type: unknown }).type;

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function makeView(doc: string) {
  const recs: Rec[] = [];
  const recorder = EditorView.updateListener.of((u) => {
    for (const tr of u.transactions) {
      const fe = tr.effects.find((e) => e.is(setJumpLine));
      recs.push({
        anchor: u.state.selection.main.anchor,
        jump: tr.annotation(jumpAnnotation) === true,
        scroll: tr.effects.some((e) => sameType(e, EditorView.scrollIntoView(0))),
        flash: fe !== undefined,
        flashAt: fe ? (fe.value as number | null) : undefined,
      });
    }
  });
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [recorder] }),
    parent: document.body,
  });
  views.push(view);
  return { view, recs };
}

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

function setup(
  opts: { doc?: string; source?: FakeSource | null | SyncSource; focus?: boolean } = {},
) {
  const { view, recs } = makeView(opts.doc ?? "hello world");
  const clock = { t: 1000 };
  const onEnd = vi.fn();
  const focus = vi.spyOn(view, "focus");
  const source = opts.source === undefined ? null : opts.source;
  const run = () =>
    applyJump({
      view,
      offset: 6,
      compiledText: "hello world",
      focus: opts.focus ?? false,
      source,
      now: () => clock.t,
      onEnd,
    });
  return { view, recs, clock, onEnd, focus, source, run };
}

const syncIt = async (s: FakeSource) => {
  s.isSynced = true;
  s.fire();
  await settle();
};

describe("applyJump (D-037)", () => {
  it("1. source null: one placing transaction with flash", () => {
    const { recs, run, focus } = setup({ source: null, focus: false });
    const res = run();
    expect(recs).toEqual([{ anchor: 6, jump: true, scroll: true, flash: true, flashAt: 6 }]);
    expect(res).toEqual({ placed: true, replacement: null });
    expect(focus).not.toHaveBeenCalled();
  });

  it("2. focus: true focuses once, after the dispatch", () => {
    const { recs, run, focus } = setup({ source: null, focus: true });
    focus.mockImplementation(() => {
      expect(recs).toHaveLength(1);
    });
    run();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(recs).toHaveLength(1);
  });

  it("3. synced source: placed, no replacement, no listener", () => {
    const src = new FakeSource();
    src.isSynced = true;
    const { recs, run } = setup({ source: src });
    const res = run();
    expect(recs).toEqual([{ anchor: 6, jump: true, scroll: true, flash: true, flashAt: 6 }]);
    expect(res.placed).toBe(true);
    expect(res.replacement).toBeNull();
    expect(src.listeners.size).toBe(0);
  });

  it("4. unsynced source: placed at once, re-placed on sync without flash", async () => {
    const src = new FakeSource();
    const { recs, run, clock, onEnd } = setup({ source: src });
    const res = run();
    expect(recs).toHaveLength(1);
    expect(res.replacement).not.toBeNull();
    expect(res.replacement!.ended).toBe(false);
    expect(src.listeners.size).toBe(1);
    clock.t = 1500;
    await syncIt(src);
    expect(recs).toHaveLength(2);
    expect(recs[1]).toEqual({ anchor: 6, jump: true, scroll: true, flash: false, flashAt: undefined });
    expect(res.replacement!.ended).toBe(true);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("5. synced at 3001: re-placement without scroll", async () => {
    const src = new FakeSource();
    const { recs, run, clock } = setup({ source: src });
    run();
    clock.t = 3001;
    await syncIt(src);
    expect(recs).toHaveLength(2);
    expect(recs[1]!.scroll).toBe(false);
    expect(recs[1]!.anchor).toBe(6);
  });

  it("6. user wheel before the sync: re-placement without scroll", async () => {
    const src = new FakeSource();
    const { view, recs, run } = setup({ source: src });
    run();
    view.scrollDOM.dispatchEvent(new window.Event("wheel", { bubbles: true }));
    await syncIt(src);
    expect(recs).toHaveLength(2);
    expect(recs[1]!.scroll).toBe(false);
  });

  it("7. composing: nothing happens", () => {
    const src = new FakeSource();
    const { view, recs, run, focus } = setup({ source: src, focus: true });
    Object.defineProperty(view, "composing", { get: () => true, configurable: true });
    const res = run();
    expect(recs).toHaveLength(0);
    expect(focus).not.toHaveBeenCalled();
    expect(res).toEqual({ placed: false, replacement: null });
    expect(src.listeners.size).toBe(0);
  });

  it("8. maps the offset through the document", () => {
    const { recs, run } = setup({ doc: "XX hello world", source: null });
    run();
    expect(recs).toHaveLength(1);
    expect(recs[0]!.anchor).toBe(9);
    expect(recs[0]!.flashAt).toBe(9);
  });
});

describe("createSyncRelay (D-037.3)", () => {
  it("9. fresh relay is unsynced; listeners removable", () => {
    const relay = createSyncRelay();
    expect(relay.source.synced()).toBe(false);
    const l = vi.fn();
    const remove = relay.source.onSync(l);
    expect(l).not.toHaveBeenCalled();
    remove();
    const s = new FakeSource();
    s.isSynced = true;
    relay.attach(s);
    expect(l).not.toHaveBeenCalled();
  });

  it("10. attached unsynced source forwards its sync", () => {
    const relay = createSyncRelay();
    const l = vi.fn();
    relay.source.onSync(l);
    const s = new FakeSource();
    relay.attach(s);
    expect(relay.source.synced()).toBe(false);
    expect(s.listeners.size).toBe(1);
    s.isSynced = true;
    s.fire();
    expect(l).toHaveBeenCalledTimes(1);
    expect(relay.source.synced()).toBe(true);
  });

  it("11. attaching an already-synced source emits synchronously", () => {
    const relay = createSyncRelay();
    const l = vi.fn();
    relay.source.onSync(l);
    const s = new FakeSource();
    s.isSynced = true;
    relay.attach(s);
    expect(l).toHaveBeenCalledTimes(1);
  });

  it("12. detach unsubscribes and is idempotent", () => {
    const relay = createSyncRelay();
    const l = vi.fn();
    relay.source.onSync(l);
    const s = new FakeSource();
    s.isSynced = true;
    const detach = relay.attach(s);
    l.mockClear();
    detach();
    expect(s.listeners.size).toBe(0);
    expect(relay.source.synced()).toBe(false);
    s.fire();
    expect(l).not.toHaveBeenCalled();
    expect(() => detach()).not.toThrow();
  });

  it("13. attach A then B: A's stale detach leaves B attached", () => {
    const relay = createSyncRelay();
    const l = vi.fn();
    relay.source.onSync(l);
    const a = new FakeSource();
    const b = new FakeSource();
    const detachA = relay.attach(a);
    relay.attach(b);
    expect(a.listeners.size).toBe(0);
    a.isSynced = true;
    a.fire();
    expect(l).not.toHaveBeenCalled();
    b.isSynced = true;
    b.fire();
    expect(l).toHaveBeenCalledTimes(1);
    detachA();
    expect(b.listeners.size).toBe(1);
    expect(relay.source.synced()).toBe(true);
  });
});

describe("relay + applyJump", () => {
  it("14. re-places when a source is attached later and syncs", async () => {
    const relay = createSyncRelay();
    const { recs, run } = setup({ source: relay.source });
    const res = run();
    expect(res.placed).toBe(true);
    expect(res.replacement).not.toBeNull();
    expect(recs).toHaveLength(1);
    const s = new FakeSource();
    relay.attach(s);
    await syncIt(s);
    expect(recs).toHaveLength(2);
    expect(recs[1]).toMatchObject({ anchor: 6, scroll: true });
  });

  it("15. re-places when the attached source is already synced", async () => {
    const relay = createSyncRelay();
    const { recs, run } = setup({ source: relay.source });
    run();
    const s = new FakeSource();
    s.isSynced = true;
    relay.attach(s);
    await settle();
    expect(recs).toHaveLength(2);
    expect(recs[1]).toMatchObject({ anchor: 6, jump: true, scroll: true });
  });
});
