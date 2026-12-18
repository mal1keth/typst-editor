import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/collaboration/yjs-setup", () => ({
  textSource: (c: { __src: unknown }) => c.__src,
}));

import { LOCK_NOTICE_MS, useInstantOpen } from "./useInstantOpen";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSource {
  isSynced: boolean;
  listeners = new Set<() => void>();
  constructor(synced = false) {
    this.isSynced = synced;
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
  fire() {
    this.isSynced = true;
    for (const l of [...this.listeners]) l();
  }
}
const collabOf = (src: FakeSource) => ({ __src: src }) as never;

interface Deferred {
  resolve: (v: string) => void;
  reject: (e: unknown) => void;
  promise: Promise<string>;
}
function deferred(): Deferred {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Api = ReturnType<typeof useInstantOpen>;

const roots: Root[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const r of roots.splice(0)) await act(async () => r.unmount());
});

async function mount(initial: Record<string, unknown> = {}) {
  const calls: Deferred[] = [];
  const openFileInstant = vi.fn();
  const fetchFileText = vi.fn<(projectId: string, path: string) => Promise<string>>(() => {
    const d = deferred();
    calls.push(d);
    return d.promise;
  });
  const onMismatch = vi.fn();
  const out: { api: Api | null } = { api: null };
  function Comp(props: Record<string, unknown>) {
    out.api = useInstantOpen(props as never);
    return null;
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  let props: Record<string, unknown> = {
    projectId: "p1",
    activeFilePath: null,
    collab: null,
    mode: "verify",
    openFileInstant,
    fetchFileText,
    onMismatch,
    ...initial,
  };
  const render = async (p: Record<string, unknown> = {}) => {
    props = { ...props, ...p };
    await act(async () => root.render(createElement(Comp, props)));
  };
  await render();
  const act2 = async (fn: () => void) => {
    await act(async () => fn());
  };
  const settle = async (d: Deferred, kind: "resolve" | "reject", v?: unknown) => {
    await act(async () => {
      if (kind === "resolve") d.resolve(v as string);
      else d.reject(v);
      await d.promise.catch(() => {});
    });
  };
  return {
    out,
    calls,
    openFileInstant,
    fetchFileText,
    onMismatch,
    render,
    act2,
    settle,
    root,
    api: () => out.api!,
  };
}

describe("useInstantOpen", () => {
  it("opens instantly, fetches, and locks once the file is active", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    expect(h.openFileInstant).toHaveBeenCalledWith("a", "T");
    expect(h.fetchFileText).toHaveBeenCalledWith("p1", "a");
    await h.render({ activeFilePath: "a" });
    expect(h.api().locked).toBe(true);
  });

  it("unlocks on an equal resolve", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    await h.settle(h.calls[0], "resolve", "T");
    expect(h.api().locked).toBe(false);
    expect(h.onMismatch).not.toHaveBeenCalled();
  });

  it("calls onMismatch once and unlocks on a different resolve", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    await h.settle(h.calls[0], "resolve", "S");
    expect(h.onMismatch).toHaveBeenCalledTimes(1);
    expect(h.onMismatch).toHaveBeenCalledWith("a", "S");
    expect(h.api().locked).toBe(false);
  });

  it("never locks and never fetches in trust mode", async () => {
    const h = await mount({ mode: "trust" });
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    expect(h.openFileInstant).toHaveBeenCalledWith("a", "T");
    expect(h.api().locked).toBe(false);
    expect(h.fetchFileText).not.toHaveBeenCalled();
  });

  it("unlocks when the collaboration syncs", async () => {
    const src = new FakeSource();
    const h = await mount({ collab: collabOf(src) });
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    expect(h.api().locked).toBe(true);
    await h.act2(() => src.fire());
    expect(h.api().locked).toBe(false);
  });

  it("is not locked when the collaboration is already synced", async () => {
    const src = new FakeSource(true);
    const h = await mount({ collab: collabOf(src) });
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    expect(h.api().locked).toBe(false);
  });

  it("ignores a later resolve after switching the active file away", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    await h.render({ activeFilePath: "b" });
    await h.settle(h.calls[0], "resolve", "different");
    expect(h.onMismatch).not.toHaveBeenCalled();
    expect(h.api().locked).toBe(false);
  });

  it("does not call onMismatch when the project changed before the resolve", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    await h.render({ projectId: "p2" });
    await h.settle(h.calls[0], "resolve", "different");
    expect(h.onMismatch).not.toHaveBeenCalled();
  });

  describe("lockedLong", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("turns true after LOCK_NOTICE_MS while locked and false after unlock", async () => {
      const h = await mount();
      await h.act2(() => h.api().openInstant("a", "T"));
      await h.render({ activeFilePath: "a" });
      expect(h.api().lockedLong).toBe(false);
      await h.act2(() => void vi.advanceTimersByTime(LOCK_NOTICE_MS - 1));
      expect(h.api().lockedLong).toBe(false);
      await h.act2(() => void vi.advanceTimersByTime(1));
      expect(h.api().lockedLong).toBe(true);
      await h.settle(h.calls[0], "resolve", "T");
      expect(h.api().locked).toBe(false);
      expect(h.api().lockedLong).toBe(false);
    });
  });

  describe("notice (D-044)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("H1. noteLockedInput while locked shows the notice at once", async () => {
      const h = await mount();
      await h.act2(() => h.api().openInstant("a", "T"));
      await h.render({ activeFilePath: "a" });
      expect(h.api().notice).toBe(false);
      await h.act2(() => h.api().noteLockedInput());
      expect(h.api().locked).toBe(true);
      expect(h.api().notice).toBe(true);
    });

    it("H2. unlock clears the notice; noteLockedInput while unlocked keeps it false", async () => {
      const h = await mount();
      await h.act2(() => h.api().openInstant("a", "T"));
      await h.render({ activeFilePath: "a" });
      await h.act2(() => h.api().noteLockedInput());
      expect(h.api().notice).toBe(true);
      await h.settle(h.calls[0], "resolve", "T");
      expect(h.api().locked).toBe(false);
      expect(h.api().notice).toBe(false);
      await h.act2(() => h.api().noteLockedInput());
      expect(h.api().notice).toBe(false);
    });

    it("H3. locked and nobody types: notice only after LOCK_NOTICE_MS", async () => {
      const h = await mount();
      await h.act2(() => h.api().openInstant("a", "T"));
      await h.render({ activeFilePath: "a" });
      await h.act2(() => void vi.advanceTimersByTime(LOCK_NOTICE_MS - 1));
      expect(h.api().notice).toBe(false);
      await h.act2(() => void vi.advanceTimersByTime(1));
      expect(h.api().notice).toBe(true);
    });
  });

  it("calls nothing when the resolve arrives after unmount", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    await act(async () => h.root.unmount());
    h.calls[0].resolve("different");
    await act(async () => {
      await h.calls[0].promise;
    });
    expect(h.onMismatch).not.toHaveBeenCalled();
  });

  it("forget unlocks", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    expect(h.api().locked).toBe(true);
    await h.act2(() => h.api().forget("a"));
    expect(h.api().locked).toBe(false);
    expect(h.api().isVerified("a")).toBe(true);
  });

  it("clear unlocks", async () => {
    const h = await mount();
    await h.act2(() => h.api().openInstant("a", "T"));
    await h.render({ activeFilePath: "a" });
    expect(h.api().locked).toBe(true);
    await h.act2(() => h.api().clear());
    expect(h.api().locked).toBe(false);
  });
});
