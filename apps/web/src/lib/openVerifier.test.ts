import { afterEach, describe, expect, it, vi } from "vitest";
import { VERIFY_RETRY_MS, createOpenVerifier } from "./openVerifier";

interface Deferred {
  promise: Promise<string>;
  resolve: (v: string) => void;
  reject: (e: unknown) => void;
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

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const normalize = (s: string): string => s.replace(/\r\n/g, "\n");

function setup(opts: { withNormalize?: boolean } = {}) {
  const fetches: Deferred[] = [];
  const fetchText = vi.fn((path: string) => {
    void path;
    const d = deferred();
    fetches.push(d);
    return d.promise;
  });
  const save = vi.fn();
  const onMismatch = vi.fn();
  const verifier = createOpenVerifier({
    fetchText,
    save,
    onMismatch,
    ...(opts.withNormalize ? { normalize } : {}),
  });
  return { fetches, fetchText, save, onMismatch, verifier };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("openVerifier", () => {
  it("treats an unknown path as verified and saves at once", () => {
    const { verifier, save } = setup();
    expect(verifier.isVerified("a")).toBe(true);
    verifier.requestSave("a", "x");
    expect(save).toHaveBeenCalledWith("a", "x");
  });

  it("holds saves of an unverified path, latest wins", () => {
    const { verifier, save, fetchText } = setup();
    verifier.openUnverified("a", "T");
    expect(verifier.isVerified("a")).toBe(false);
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(fetchText).toHaveBeenCalledWith("a");
    verifier.requestSave("a", "x1");
    expect(save).not.toHaveBeenCalled();
    verifier.requestSave("a", "x2");
    expect(save).not.toHaveBeenCalled();
  });

  it("verifies when the server text equals the opened text and saves the latest held content once", async () => {
    const { verifier, save, onMismatch, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.requestSave("a", "x1");
    verifier.requestSave("a", "x2");
    fetches[0].resolve("T");
    await flush();
    expect(verifier.isVerified("a")).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("a", "x2");
    verifier.requestSave("a", "y");
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith("a", "y");
    expect(onMismatch).not.toHaveBeenCalled();
  });

  it("compares after normalize", async () => {
    const { verifier, onMismatch, fetches } = setup({ withNormalize: true });
    verifier.openUnverified("a", "T\r\n");
    fetches[0].resolve("T\n");
    await flush();
    expect(verifier.isVerified("a")).toBe(true);
    expect(onMismatch).not.toHaveBeenCalled();
  });

  it("reports a mismatch with the held content, saves nothing, then verifies", async () => {
    const { verifier, save, onMismatch, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.requestSave("a", "x1");
    verifier.requestSave("a", "x2");
    fetches[0].resolve("S");
    await flush();
    expect(onMismatch).toHaveBeenCalledTimes(1);
    expect(onMismatch).toHaveBeenCalledWith({
      path: "a",
      serverText: "S",
      heldContent: "x2",
    });
    expect(save).not.toHaveBeenCalled();
    expect(verifier.isVerified("a")).toBe(true);
    verifier.requestSave("a", "z");
    expect(save).toHaveBeenCalledWith("a", "z");
  });

  it("reports a mismatch with null held content when nothing was held", async () => {
    const { verifier, save, onMismatch, fetches } = setup();
    verifier.openUnverified("a", "T");
    fetches[0].resolve("S");
    await flush();
    expect(onMismatch).toHaveBeenCalledTimes(1);
    expect(onMismatch).toHaveBeenCalledWith({
      path: "a",
      serverText: "S",
      heldContent: null,
    });
    expect(save).not.toHaveBeenCalled();
    expect(verifier.isVerified("a")).toBe(true);
  });

  it.each(["T", "S"])(
    "markSynced before the fetch resolves verifies, drops held, and ignores the result (%s)",
    async (serverText) => {
      const { verifier, save, onMismatch, fetches } = setup();
      verifier.openUnverified("a", "T");
      verifier.requestSave("a", "x");
      verifier.markSynced("a");
      expect(verifier.isVerified("a")).toBe(true);
      fetches[0].resolve(serverText);
      await flush();
      expect(save).not.toHaveBeenCalled();
      expect(onMismatch).not.toHaveBeenCalled();
      expect(verifier.isVerified("a")).toBe(true);
    },
  );

  it.each(["T", "S"])(
    "openVerified before the fetch resolves verifies and ignores the result (%s)",
    async (serverText) => {
      const { verifier, save, onMismatch, fetches } = setup();
      verifier.openUnverified("a", "T");
      verifier.requestSave("a", "x");
      verifier.openVerified("a");
      expect(verifier.isVerified("a")).toBe(true);
      fetches[0].resolve(serverText);
      await flush();
      expect(save).not.toHaveBeenCalled();
      expect(onMismatch).not.toHaveBeenCalled();
    },
  );

  it("ignores the first result when openUnverified is called again", async () => {
    const { verifier, save, onMismatch, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.openUnverified("a", "U");
    expect(fetches).toHaveLength(2);
    fetches[0].resolve("T");
    await flush();
    expect(verifier.isVerified("a")).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(onMismatch).not.toHaveBeenCalled();
    verifier.requestSave("a", "x");
    fetches[1].resolve("U");
    await flush();
    expect(verifier.isVerified("a")).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("a", "x");
    expect(onMismatch).not.toHaveBeenCalled();
  });

  it("keeps paths independent", async () => {
    const { verifier, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.openUnverified("b", "T");
    fetches[0].resolve("T");
    await flush();
    expect(verifier.isVerified("a")).toBe(true);
    expect(verifier.isVerified("b")).toBe(false);
  });

  it("retries once after a rejection and verifies on success", async () => {
    vi.useFakeTimers();
    const { verifier, save, fetchText, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.requestSave("a", "x");
    fetches[0].reject(new Error("net"));
    await flush();
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(verifier.isVerified("a")).toBe(false);
    await vi.advanceTimersByTimeAsync(VERIFY_RETRY_MS);
    expect(fetchText).toHaveBeenCalledTimes(2);
    fetches[1].resolve("T");
    await flush();
    expect(verifier.isVerified("a")).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("a", "x");
  });

  it("stays unverified after two rejections and does not retry again", async () => {
    vi.useFakeTimers();
    const { verifier, save, fetchText, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.requestSave("a", "x");
    fetches[0].reject(new Error("net"));
    await flush();
    await vi.advanceTimersByTimeAsync(VERIFY_RETRY_MS);
    expect(fetchText).toHaveBeenCalledTimes(2);
    fetches[1].reject(new Error("net"));
    await flush();
    await vi.advanceTimersByTimeAsync(VERIFY_RETRY_MS);
    expect(fetchText).toHaveBeenCalledTimes(2);
    expect(verifier.isVerified("a")).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("markSynced during the retry wait makes the retry do nothing", async () => {
    vi.useFakeTimers();
    const { verifier, save, onMismatch, fetchText, fetches } = setup();
    verifier.openUnverified("a", "T");
    verifier.requestSave("a", "x");
    fetches[0].reject(new Error("net"));
    await flush();
    verifier.markSynced("a");
    await vi.advanceTimersByTimeAsync(VERIFY_RETRY_MS);
    if (fetches[1]) fetches[1].resolve("S");
    await flush();
    expect(fetchText.mock.calls.length).toBeLessThanOrEqual(2);
    expect(verifier.isVerified("a")).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(onMismatch).not.toHaveBeenCalled();
  });
});
