import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ChangeSet } from "@codemirror/state";
import {
  applyLocalChange,
  collaborationSaves,
  LARGE_LOCAL_SEND_BYTES,
  MAX_COST_REFUSALS,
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

const REASON = "Document reset; reconnect";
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

function start() {
  const onTooLargeToMerge = vi.fn();
  const state = setupCollaboration(
    "p1", "main.typ", "", () => {}, () => {}, undefined, undefined, undefined,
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
      ws.serverClose(1013, REASON);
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
});
