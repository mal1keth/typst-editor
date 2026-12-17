import { describe, expect, it, vi } from "vitest";
import { createOpenVerifier, instantOpenMode } from "./openVerifier";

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

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function setup(normalize?: (s: string) => string) {
  const calls: Deferred[] = [];
  const fetchText = vi.fn<(projectId: string, path: string) => Promise<string>>(() => {
    const d = deferred();
    calls.push(d);
    return d.promise;
  });
  const onVerified = vi.fn();
  const onMismatch = vi.fn();
  const timers: { fn: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const t = { fn, ms, cleared: false, fired: false };
    timers.push(t);
    return t;
  };
  const clearTimer = (h: unknown) => {
    (h as (typeof timers)[number]).cleared = true;
  };
  const fire = (t: (typeof timers)[number]) => {
    t.fired = true;
    t.fn();
  };
  const listeners = new Set<() => void>();
  const online = {
    addEventListener: vi.fn((_t: "online", l: () => void) => void listeners.add(l)),
    removeEventListener: vi.fn((_t: "online", l: () => void) => void listeners.delete(l)),
  };
  const emit = () => {
    for (const l of [...listeners]) l();
  };
  const verifier = createOpenVerifier({
    fetchText,
    onVerified,
    onMismatch,
    normalize,
    online,
    setTimer,
    clearTimer,
  });
  const pending = () => timers.filter((t) => !t.cleared && !t.fired);
  return { verifier, calls, fetchText, onVerified, onMismatch, timers, fire, online, emit, listeners, pending };
}

const norm = (s: string) => s.replace(/\r\n/g, "\n");

describe("createOpenVerifier", () => {
  it("treats an unknown path as verified", () => {
    expect(setup().verifier.isVerified("zzz")).toBe(true);
  });

  it("is unverified after openUnverified and fetches once", () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    expect(s.verifier.isVerified("a")).toBe(false);
    expect(s.fetchText).toHaveBeenCalledTimes(1);
    expect(s.fetchText).toHaveBeenCalledWith("p1", "a");
  });

  it("verifies when the server text is equal after normalize", async () => {
    const s = setup(norm);
    s.verifier.openUnverified("p1", "a", "T\r\n");
    s.calls[0].resolve("T\n");
    await flush();
    expect(s.onVerified).toHaveBeenCalledTimes(1);
    expect(s.onVerified).toHaveBeenCalledWith("a");
    expect(s.verifier.isVerified("a")).toBe(true);
    expect(s.onMismatch).not.toHaveBeenCalled();
  });

  it("reports a mismatch with the normalized server text", async () => {
    const s = setup(norm);
    s.verifier.openUnverified("p1", "a", "T");
    s.calls[0].resolve("S\r\nx");
    await flush();
    expect(s.onMismatch).toHaveBeenCalledTimes(1);
    expect(s.onMismatch).toHaveBeenCalledWith({ projectId: "p1", path: "a", serverText: "S\nx" });
    expect(s.verifier.isVerified("a")).toBe(true);
    expect(s.onVerified).not.toHaveBeenCalled();
  });

  it("markSynced before the resolve verifies once and ignores the later resolve", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    s.verifier.markSynced("a");
    expect(s.onVerified).toHaveBeenCalledTimes(1);
    expect(s.verifier.isVerified("a")).toBe(true);
    s.calls[0].resolve("other");
    await flush();
    expect(s.onVerified).toHaveBeenCalledTimes(1);
    expect(s.onMismatch).not.toHaveBeenCalled();
  });

  it("forget before the resolve fires no callback", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    s.verifier.forget("a");
    expect(s.verifier.isVerified("a")).toBe(true);
    s.calls[0].resolve("other");
    await flush();
    expect(s.onVerified).not.toHaveBeenCalled();
    expect(s.onMismatch).not.toHaveBeenCalled();
  });

  it("ignores the first result when openUnverified is called again", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    s.verifier.openUnverified("p1", "a", "U");
    expect(s.calls.length).toBe(2);
    s.calls[0].resolve("zzz");
    await flush();
    expect(s.onMismatch).not.toHaveBeenCalled();
    expect(s.verifier.isVerified("a")).toBe(false);
    s.calls[1].resolve("U");
    await flush();
    expect(s.onVerified).toHaveBeenCalledTimes(1);
  });

  it("keeps two paths independent", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "A");
    s.verifier.openUnverified("p1", "b", "B");
    s.calls[0].resolve("A");
    await flush();
    expect(s.verifier.isVerified("a")).toBe(true);
    expect(s.verifier.isVerified("b")).toBe(false);
    s.calls[1].resolve("X");
    await flush();
    expect(s.onVerified).toHaveBeenCalledTimes(1);
    expect(s.onMismatch).toHaveBeenCalledWith({ projectId: "p1", path: "b", serverText: "X" });
  });

  it("retries with backoff 2, 4, 8, 16, 30, 30 s and verifies when a retry succeeds", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    const expected = [2000, 4000, 8000, 16000, 30000, 30000];
    for (let i = 0; i < expected.length; i++) {
      s.calls[i].reject(new Error("net"));
      await flush();
      expect(s.timers.length).toBe(i + 1);
      expect(s.timers[i].ms).toBe(expected[i]);
      s.fire(s.timers[i]);
      expect(s.fetchText).toHaveBeenCalledTimes(i + 2);
    }
    expect(s.verifier.isVerified("a")).toBe(false);
    s.calls[6].resolve("T");
    await flush();
    expect(s.onVerified).toHaveBeenCalledWith("a");
  });

  it("retries at once on online and clears the waiting timer", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    s.calls[0].reject(new Error("net"));
    await flush();
    expect(s.pending().length).toBe(1);
    s.emit();
    expect(s.fetchText).toHaveBeenCalledTimes(2);
    expect(s.timers[0].cleared).toBe(true);
    expect(s.pending().length).toBe(0);
  });

  it("markSynced during a retry wait verifies, clears the timer and later online fetches nothing", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "T");
    s.calls[0].reject(new Error("net"));
    await flush();
    s.verifier.markSynced("a");
    expect(s.onVerified).toHaveBeenCalledWith("a");
    expect(s.timers[0].cleared).toBe(true);
    s.emit();
    expect(s.fetchText).toHaveBeenCalledTimes(1);
  });

  it("clear verifies every path, clears timers and ignores later resolves", async () => {
    const s = setup();
    s.verifier.openUnverified("p1", "a", "A");
    s.verifier.openUnverified("p1", "b", "B");
    s.calls[0].reject(new Error("net"));
    await flush();
    s.verifier.clear();
    expect(s.verifier.isVerified("a")).toBe(true);
    expect(s.verifier.isVerified("b")).toBe(true);
    expect(s.pending().length).toBe(0);
    s.calls[1].resolve("different");
    await flush();
    expect(s.onVerified).not.toHaveBeenCalled();
    expect(s.onMismatch).not.toHaveBeenCalled();
  });

  it("dispose removes the listener and turns everything into no-ops", async () => {
    const s = setup();
    expect(s.online.addEventListener).toHaveBeenCalledTimes(1);
    s.verifier.openUnverified("p1", "a", "T");
    s.verifier.dispose();
    expect(s.online.removeEventListener).toHaveBeenCalledTimes(1);
    expect(s.listeners.size).toBe(0);
    s.calls[0].resolve("other");
    await flush();
    expect(s.onVerified).not.toHaveBeenCalled();
    expect(s.onMismatch).not.toHaveBeenCalled();
    s.verifier.openUnverified("p1", "b", "B");
    expect(s.fetchText).toHaveBeenCalledTimes(1);
    expect(s.verifier.isVerified("b")).toBe(true);
    expect(() => s.verifier.dispose()).not.toThrow();
  });

  it("has no save API", () => {
    expect("requestSave" in setup().verifier).toBe(false);
  });
});

describe("instantOpenMode", () => {
  it("trusts read-only, shared and template sessions", () => {
    expect(instantOpenMode({ readOnly: true })).toBe("trust");
    expect(instantOpenMode({ readOnly: false, shareToken: "t" })).toBe("trust");
    expect(instantOpenMode({ readOnly: false, templateSlug: "s" })).toBe("trust");
  });
  it("verifies otherwise", () => {
    expect(instantOpenMode({ readOnly: false })).toBe("verify");
    expect(instantOpenMode({ readOnly: false, shareToken: null, templateSlug: null })).toBe("verify");
  });
});
