import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ChangeSet } from "@codemirror/state";
import {
  applyLocalChange,
  collaborationOwnsFile,
  collaborationSaves,
  LARGE_LOCAL_SEND_BYTES,
  MAX_COST_REFUSALS,
  PRESYNC_OWN_MS,
  setupCollaboration,
  releaseCollaboration,
  type CollabState,
} from "./yjs-setup";

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.serverClose(code, reason);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  message(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

// D-133: the two reasons W-1 counts (the server refused THIS tab's frame).
const TOO_COSTLY = "Update too costly to apply; reconnect";
const TOO_COSTLY_RESET = "Update too costly to apply; document reset";
// 1013 closes that are not about this tab's frame: never counted.
const SLOW_DOWN = "Too many costly changes; slow down";
const DOC_RESET = "Document reset; reconnect";
const REASON = TOO_COSTLY;
const lastWs = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
const updateFrames = (ws: FakeWebSocket) =>
  ws.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "update");

function serverSync(ws: FakeWebSocket, lineage = "L1") {
  const doc = new Y.Doc();
  ws.message({
    type: "sync",
    data: Array.from(Y.encodeStateAsUpdate(doc)),
    lineage,
    savedSeq: 0,
    diskHash: "h",
  });
}

// A file of its own per test: a released state with unsaved changes keeps
// draining and would be reused by the next setup of the same file.
function start(file = "main.typ") {
  const onTooLargeToMerge = vi.fn();
  const state = setupCollaboration(
    "p1", file, "", () => {}, () => {}, undefined, undefined, undefined,
    undefined, undefined, onTooLargeToMerge,
  );
  return { state, onTooLargeToMerge };
}

function bigEdit(state: CollabState) {
  const text = "x".repeat(LARGE_LOCAL_SEND_BYTES);
  applyLocalChange(state, ChangeSet.of({ from: 0, insert: text }, 0));
}

/** One connection: open, sync, (optionally) wait for the debounced send. */
function connectAndSync(wait = true) {
  const ws = lastWs();
  ws.open();
  serverSync(ws);
  if (wait) vi.advanceTimersByTime(100);
  return ws;
}

describe("cost refusals (D-120)", () => {
  const states: CollabState[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    for (const s of states.splice(0)) releaseCollaboration(s);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stops after the third refused large send and offers the tab's text", () => {
    const { state, onTooLargeToMerge } = start();
    states.push(state);
    expect(MAX_COST_REFUSALS).toBe(3);
    let ws = connectAndSync(false);
    bigEdit(state);
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws).length).toBe(1);
    expect(JSON.stringify(updateFrames(ws)[0]).length).toBeGreaterThanOrEqual(LARGE_LOCAL_SEND_BYTES);
    ws.serverClose(1013, REASON);
    for (let i = 1; i < MAX_COST_REFUSALS; i++) {
      expect(onTooLargeToMerge).not.toHaveBeenCalled();
      const n = FakeWebSocket.instances.length;
      vi.advanceTimersByTime(40_000);
      expect(FakeWebSocket.instances.length).toBe(n + 1);
      ws = connectAndSync();
      expect(updateFrames(ws).length).toBe(1);
      ws.serverClose(1013, REASON);
    }
    expect(onTooLargeToMerge).toHaveBeenCalledTimes(1);
    expect(onTooLargeToMerge).toHaveBeenCalledWith("x".repeat(LARGE_LOCAL_SEND_BYTES));
    const n = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(n);
  });

  it("keeps HTTP autosave off after the stop", () => {
    const { state } = start();
    states.push(state);
    let ws = connectAndSync(false);
    bigEdit(state);
    vi.advanceTimersByTime(100);
    expect(collaborationSaves(state)).toBe(true);
    for (let i = 0; i < MAX_COST_REFUSALS; i++) {
      ws.serverClose(1013, TOO_COSTLY_RESET);
      if (i < MAX_COST_REFUSALS - 1) {
        vi.advanceTimersByTime(40_000);
        ws = connectAndSync();
      }
    }
    expect(collaborationSaves(state)).toBe(true);
  });

  it("keeps reconnecting after 1013 closes with no large unacknowledged send", () => {
    const { state, onTooLargeToMerge } = start();
    states.push(state);
    for (let i = 0; i < 5; i++) {
      const n = FakeWebSocket.instances.length;
      const ws = connectAndSync();
      ws.serverClose(1013, REASON);
      vi.advanceTimersByTime(40_000);
      expect(FakeWebSocket.instances.length).toBe(n + 1);
    }
    expect(onTooLargeToMerge).not.toHaveBeenCalled();
  });

  it("an acknowledged large send resets the count", () => {
    const { state, onTooLargeToMerge } = start();
    states.push(state);
    let ws = connectAndSync(false);
    bigEdit(state);
    vi.advanceTimersByTime(100);
    for (let round = 0; round < 3; round++) {
      // Two refusals, then an ack, then two more: never three in a row.
      for (let i = 0; i < 2; i++) {
        ws.serverClose(1013, REASON);
        vi.advanceTimersByTime(40_000);
        ws = connectAndSync();
        expect(updateFrames(ws).length).toBe(1);
      }
      const seq = updateFrames(ws)[0].seq;
      ws.message({ type: "saved", lineage: "L1", seq, diskHash: "h2" });
      bigEdit(state);
      vi.advanceTimersByTime(100);
    }
    ws.serverClose(1013, REASON);
    expect(onTooLargeToMerge).not.toHaveBeenCalled();
    const n = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(40_000);
    expect(FakeWebSocket.instances.length).toBe(n + 1);
  });

  /** MAX_COST_REFUSALS 1013 closes with `reason`, each with a large send unacknowledged. */
  function refuseLargeSend(reason: string, file: string) {
    const { state, onTooLargeToMerge } = start(file);
    states.push(state);
    let ws = connectAndSync(false);
    bigEdit(state);
    vi.advanceTimersByTime(100);
    for (let i = 0; i < MAX_COST_REFUSALS; i++) {
      expect(updateFrames(ws).length).toBe(1);
      ws.serverClose(1013, reason);
      if (i < MAX_COST_REFUSALS - 1) {
        vi.advanceTimersByTime(40_000);
        ws = connectAndSync();
      }
    }
    return onTooLargeToMerge;
  }

  function expectStillReconnecting() {
    const n = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(40_000);
    expect(FakeWebSocket.instances.length).toBe(n + 1);
  }

  // D-133: someone else's slow-down or reset is not a refusal of this tab's frame.
  it("does not count 1013 slow-down closes with a large unacknowledged send", () => {
    const onTooLargeToMerge = refuseLargeSend(SLOW_DOWN, "slow-down.typ");
    expect(onTooLargeToMerge).not.toHaveBeenCalled();
    expectStillReconnecting();
  });

  it("does not count plain document-reset closes with a large unacknowledged send", () => {
    const onTooLargeToMerge = refuseLargeSend(DOC_RESET, "doc-reset.typ");
    expect(onTooLargeToMerge).not.toHaveBeenCalled();
    expectStillReconnecting();
  });

  it("counts the sender's reset reason: stops after the third", () => {
    const onTooLargeToMerge = refuseLargeSend(TOO_COSTLY_RESET, "sender-reset.typ");
    expect(onTooLargeToMerge).toHaveBeenCalledTimes(1);
    expect(onTooLargeToMerge).toHaveBeenCalledWith("x".repeat(LARGE_LOCAL_SEND_BYTES));
    const n = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(120_000);
    expect(FakeWebSocket.instances.length).toBe(n);
  });
});

describe("collaborationOwnsFile (D-302)", () => {
  const states: CollabState[] = [];
  let n = 0;
  // A fresh file per test: a collaboration left draining by an earlier test is reused by key.
  const start = () => ({
    state: setupCollaboration(
      "p-owns", `f${n++}.typ`, "", () => {}, () => {}, undefined, undefined, undefined,
      undefined, undefined, vi.fn(),
    ),
  });
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    for (const s of states.splice(0)) s.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("owns the file before its first sync, while collaborationSaves is false", () => {
    const { state } = start();
    states.push(state);
    expect(collaborationOwnsFile(state)).toBe(true);
    expect(collaborationSaves(state)).toBe(false);
  });

  it("no longer owns the file after a 1008 close", () => {
    const { state } = start();
    states.push(state);
    const ws = connectAndSync(false);
    expect(collaborationOwnsFile(state)).toBe(true);
    ws.serverClose(1008, "denied");
    expect(collaborationOwnsFile(state)).toBe(false);
  });

  it("no longer owns the file after destroy", () => {
    const { state } = start();
    expect(collaborationOwnsFile(state)).toBe(true);
    state.destroy();
    expect(collaborationOwnsFile(state)).toBe(false);
  });

  it("owns the file within the grace without a sync, not after it (D-320)", () => {
    const { state } = start();
    states.push(state);
    vi.advanceTimersByTime(PRESYNC_OWN_MS - 1000);
    expect(collaborationOwnsFile(state)).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(collaborationOwnsFile(state)).toBe(false);
  });

  it("keeps owning the file after a sync, past the grace (D-320)", () => {
    const { state } = start();
    states.push(state);
    connectAndSync(false);
    expect(collaborationOwnsFile(state)).toBe(true);
    vi.advanceTimersByTime(PRESYNC_OWN_MS + 5000);
    expect(collaborationOwnsFile(state)).toBe(true);
  });

  it("does not own the file without a collaboration", () => {
    expect(collaborationOwnsFile(null)).toBe(false);
  });
});
