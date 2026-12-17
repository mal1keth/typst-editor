import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { jumpAnnotation } from "@/lib/jump";
import { setJumpLine } from "./jumpHighlight";
import { REPLACEMENT_LIFETIME_MS, startJumpReplacement, type SyncSource } from "./jumpReplacement";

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
      recs.push({
        anchor: u.state.selection.main.anchor,
        jump: tr.annotation(jumpAnnotation) === true,
        scroll: tr.effects.some((e) => sameType(e, EditorView.scrollIntoView(0))),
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

function setup(opts: { now?: boolean } = {}) {
  const { view, recs } = makeView("hello world");
  const source = new FakeSource();
  const clock = { t: 1000 };
  const onEnd = vi.fn();
  const dispatch = vi.spyOn(view, "dispatch");
  const repl = startJumpReplacement({
    view,
    source,
    compiledText: "hello world",
    offset: 6,
    ...(opts.now === false ? {} : { now: () => clock.t }),
    onEnd,
  });
  const sync = async () => {
    source.isSynced = true;
    source.fire();
    await settle();
  };
  const spec = () => dispatch.mock.calls[0]![0] as unknown as Record<string, unknown>;
  return { view, recs, source, clock, onEnd, dispatch, repl, sync, spec };
}

function expectReplaced(recs: Rec[], scroll: boolean) {
  expect(recs).toHaveLength(1);
  expect(recs[0]).toEqual({ anchor: 6, jump: true, scroll });
}

describe("startJumpReplacement (D-036)", () => {
  it("does nothing synchronously", () => {
    const { dispatch, onEnd, repl, source } = setup();
    expect(dispatch).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    expect(repl.ended).toBe(false);
    expect(source.listeners.size).toBe(1);
  });

  it("untouched, synced at 2500: re-placed with scroll", async () => {
    const { recs, clock, sync, spec, onEnd, repl, source } = setup();
    clock.t = 2500;
    await sync();
    expectReplaced(recs, true);
    expect((spec().effects as unknown[]).length).toBe(2);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(repl.ended).toBe(true);
    expect(source.listeners.size).toBe(0);
  });

  it("boundary: synced at exactly 2000 ms still scrolls", async () => {
    const { recs, clock, sync } = setup();
    clock.t = 3000;
    await sync();
    expectReplaced(recs, true);
  });

  it("timeout: synced at 3001 re-places without scroll", async () => {
    const { recs, clock, sync, spec, onEnd } = setup();
    clock.t = 3001;
    await sync();
    expectReplaced(recs, false);
    expect((spec().effects as unknown[]).length).toBe(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["wheel on scrollDOM", "wheel", (v: EditorView) => v.scrollDOM],
    ["touchmove on scrollDOM", "touchmove", (v: EditorView) => v.scrollDOM],
    ["pointerdown on scrollDOM", "pointerdown", (v: EditorView) => v.scrollDOM],
    ["keydown on dom", "keydown", (v: EditorView) => v.dom],
    ["wheel on contentDOM (bubbling)", "wheel", (v: EditorView) => v.contentDOM],
  ])("user activity (%s) suppresses the scroll", async (_n, type, target) => {
    const { view, recs, sync, onEnd } = setup();
    target(view).dispatchEvent(new window.Event(type, { bubbles: true }));
    await sync();
    expectReplaced(recs, false);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("noteScroll does not end; re-placement then has no scroll", async () => {
    const { recs, repl, sync } = setup();
    repl.noteScroll();
    expect(repl.ended).toBe(false);
    await sync();
    expectReplaced(recs, false);
  });

  it("end() before the sync stops everything and is idempotent", async () => {
    const { recs, repl, source, onEnd } = setup();
    const captured = [...source.listeners][0]!;
    repl.end();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(repl.ended).toBe(true);
    expect(source.listeners.size).toBe(0);
    source.isSynced = true;
    captured();
    await settle();
    expect(recs).toHaveLength(0);
    repl.end();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("a sync event while not synced is ignored", async () => {
    const { recs, repl, source, sync } = setup();
    source.fire();
    await settle();
    expect(recs).toHaveLength(0);
    expect(repl.ended).toBe(false);
    expect(source.listeners.size).toBe(1);
    await sync();
    expectReplaced(recs, true);
  });

  it("composing: no transaction, but ended", async () => {
    const { view, recs, repl, sync, onEnd } = setup();
    Object.defineProperty(view, "composing", { get: () => true, configurable: true });
    await sync();
    expect(recs).toHaveLength(0);
    expect(repl.ended).toBe(true);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("maps the offset through earlier edits", async () => {
    const { view, recs, sync } = setup();
    view.dispatch({ changes: { from: 0, insert: "XX " } });
    await sync();
    const last = recs[recs.length - 1]!;
    expect(last.anchor).toBe(9);
    expect(last.jump).toBe(true);
  });

  it("end() between fire and settle prevents the re-placement", async () => {
    const { recs, repl, source } = setup();
    source.isSynced = true;
    source.fire();
    repl.end();
    await settle();
    expect(recs).toHaveLength(0);
  });

  it("default clock: immediate sync scrolls", async () => {
    const { recs, sync } = setup({ now: false });
    await sync();
    expectReplaced(recs, true);
  });

  it("after end(), scroll events and noteScroll do not throw", () => {
    const { view, repl } = setup();
    repl.end();
    expect(() => {
      view.scrollDOM.dispatchEvent(new window.Event("wheel", { bubbles: true }));
      repl.noteScroll();
    }).not.toThrow();
  });

  it("L1: synced at exactly the lifetime is re-placed without scroll", async () => {
    const { recs, clock, sync } = setup();
    clock.t = 1000 + 10_000;
    await sync();
    expectReplaced(recs, false);
  });

  it("L2: synced past the lifetime ends without a transaction", async () => {
    const { recs, clock, sync, onEnd, repl, source } = setup();
    clock.t = 1000 + 10_001;
    await sync();
    expect(recs).toHaveLength(0);
    expect(repl.ended).toBe(true);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(source.listeners.size).toBe(0);
  });

  it.each(["Shift", "Control", "Alt", "Meta", "CapsLock"])(
    "K1: %s keydown does not count as scrolling",
    async (key) => {
      const { view, recs, clock, sync } = setup();
      view.dom.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
      clock.t = 1500;
      await sync();
      expectReplaced(recs, true);
    },
  );

  it("K2: an ordinary key counts as scrolling", async () => {
    const { view, recs, clock, sync } = setup();
    view.dom.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", bubbles: true }));
    clock.t = 1500;
    await sync();
    expectReplaced(recs, false);
  });
});

describe("re-flash and lifetime timer (D-042.1-2)", () => {
  it("R1: re-placement without scroll has one effect, setJumpLine at pos", async () => {
    const { clock, sync, spec } = setup();
    clock.t = 3001;
    await sync();
    const effects = spec().effects as { is(t: unknown): boolean; value: unknown }[];
    expect(effects).toHaveLength(1);
    expect(effects[0]!.is(setJumpLine)).toBe(true);
    expect(effects[0]!.value).toBe(6);
  });

  it("R1: re-placement with scroll has scroll + setJumpLine", async () => {
    const { clock, sync, spec } = setup();
    clock.t = 1500;
    await sync();
    const effects = spec().effects as { is(t: unknown): boolean; value: unknown }[];
    expect(effects).toHaveLength(2);
    expect(sameType(effects[0], EditorView.scrollIntoView(0))).toBe(true);
    expect(effects[1]!.is(setJumpLine)).toBe(true);
    expect(effects[1]!.value).toBe(6);
  });

  it("R2: re-placement onto changed text flashes the new position", async () => {
    const { view, sync, dispatch } = setup();
    view.dispatch({ changes: { from: 0, insert: "line\n" } });
    dispatch.mockClear();
    await sync();
    const effects = (dispatch.mock.calls[0]![0] as unknown as { effects: { is(t: unknown): boolean; value: unknown }[] })
      .effects;
    const flash = effects.find((e) => e.is(setJumpLine))!;
    expect(flash.value).toBe(11);
  });

  it("R3: the lifetime timer ends an unsynced replacement", async () => {
    vi.useFakeTimers();
    try {
      const { recs, repl, source, onEnd, dispatch } = setup();
      vi.advanceTimersByTime(REPLACEMENT_LIFETIME_MS);
      expect(repl.ended).toBe(true);
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(source.listeners.size).toBe(0);
      expect(dispatch).not.toHaveBeenCalled();
      source.isSynced = true;
      source.fire();
      await Promise.resolve();
      vi.advanceTimersByTime(10);
      expect(recs).toHaveLength(0);
      expect(onEnd).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
