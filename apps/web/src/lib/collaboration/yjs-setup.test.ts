import "@/test/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ChangeSet } from "@codemirror/state";
import {
  anyUnsavedChanges,
  applyLocalChange,
  clearCollabNotices,
  collaborationDiskHash,
  collaborationOwnsFile,
  collaborationSaves,
  discardCollaborations,
  dismissCollabNotice,
  getCollabNotices,
  LARGE_LOCAL_SEND_BYTES,
  markNoticeDownloaded,
  MAX_COST_REFUSALS,
  PRESYNC_OWN_MS,
  releaseCollaboration,
  requestRecoveryText,
  setupCollaboration,
  UNLOAD_MESSAGE,
  type CollabNotice,
  type CollabNoticeKind,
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
const SIZE_LIMIT = "Document too large; reconnect";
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

  // D-207: a HARD or memory refusal of this tab's frame takes the normal backoff.
  it("does not count 1013 size-limit closes with a large unacknowledged send", () => {
    const onTooLargeToMerge = refuseLargeSend(SIZE_LIMIT, "size-limit.typ");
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

// ---------------------------------------------------------------------------
// Collaboration notices (D-201, D-202)

function syncWith(ws: FakeWebSocket, extra: Record<string, unknown> = {}, lineage = "L1") {
  ws.message({
    type: "sync",
    data: Array.from(Y.encodeStateAsUpdate(new Y.Doc())),
    lineage,
    savedSeq: 0,
    diskHash: "h",
    ...extra,
  });
}

function edit(state: CollabState, text = "hi") {
  applyLocalChange(state, ChangeSet.of({ from: 0, insert: text }, 0));
}

const ofKind = (kind: CollabNoticeKind): CollabNotice[] =>
  getCollabNotices().filter((n) => n.kind === kind);

describe("collaboration notices", () => {
  const states: CollabState[] = [];
  const track = (s: CollabState) => {
    states.push(s);
    return s;
  };
  beforeEach(() => {
    // Earlier describes leave released collaborations draining.
    discardCollaborations();
    clearCollabNotices();
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    for (const s of states.splice(0)) s.destroy();
    clearCollabNotices();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A synced tab that dropped, was edited offline and released (so detached and draining), then reconnected and synced. */
  function startDetached() {
    const { state } = start();
    track(state);
    connectAndSync().serverClose(1006, "");
    edit(state);
    releaseCollaboration(state);
    vi.advanceTimersByTime(40_000);
    const ws = connectAndSync();
    return { state, ws };
  }

  it("1008 on an attached tab posts a stopped notice with the tab's text", () => {
    const reason = "This page is out of date. Reload it to keep editing.";
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    edit(state);
    ws.serverClose(1008, reason);
    expect(ofKind("stopped")).toHaveLength(1);
    expect(ofKind("stopped")[0]).toMatchObject({
      reason,
      text: "hi",
      projectId: "p1",
      filePath: "main.typ",
      shareToken: null,
    });
  });

  it("1008 with no local edit has no text", () => {
    const { state } = start();
    track(state);
    connectAndSync().serverClose(1008, "nope");
    expect(ofKind("stopped")[0].text).toBeNull();
  });

  it("1008 on a detached tab posts the notice and the unload guard counts it until downloaded", () => {
    const { ws } = startDetached();
    ws.serverClose(1008, "out of date");
    const [notice] = ofKind("stopped");
    expect(notice.text).toBe("hi");
    expect(anyUnsavedChanges()).toBe(true);
    markNoticeDownloaded(notice.id);
    expect(anyUnsavedChanges()).toBe(false);
  });

  it("restored over: detached posts a notice, attached calls the callback", () => {
    const { ws } = startDetached();
    ws.message({ type: "restored", replaced: true });
    expect(ofKind("restoredOver")).toHaveLength(1);

    clearCollabNotices();
    const onRestoredOver = vi.fn();
    const state = track(
      setupCollaboration("p2", "a.typ", "", () => {}, () => {}, undefined, undefined, undefined,
        undefined, onRestoredOver),
    );
    expect(state).toBeDefined();
    const ws2 = connectAndSync();
    ws2.message({ type: "restored", replaced: true });
    expect(onRestoredOver).toHaveBeenCalledTimes(1);
    expect(getCollabNotices()).toHaveLength(0);
  });

  it("a detached tab at the third cost refusal posts tooLargeToMerge with its text", () => {
    const { state } = start();
    track(state);
    let ws = connectAndSync(false);
    bigEdit(state);
    vi.advanceTimersByTime(100);
    ws.serverClose(1013, REASON);
    releaseCollaboration(state);
    for (let i = 1; i < MAX_COST_REFUSALS; i++) {
      expect(ofKind("tooLargeToMerge")).toHaveLength(0);
      vi.advanceTimersByTime(40_000);
      ws = connectAndSync();
      ws.serverClose(1013, REASON);
    }
    expect(ofKind("tooLargeToMerge")).toHaveLength(1);
    expect(ofKind("tooLargeToMerge")[0].text).toBe("x".repeat(LARGE_LOCAL_SEND_BYTES));
  });

  it("1009 on a detached tab posts tooLarge with the reason and text", () => {
    const { ws } = startDetached();
    ws.serverClose(1009, "too big");
    expect(ofKind("tooLarge")).toHaveLength(1);
    expect(ofKind("tooLarge")[0]).toMatchObject({ reason: "too big", text: "hi" });
  });

  it("a read-only sync after unsent edits posts readOnly and sends no update frame", () => {
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    edit(state);
    syncWith(ws, { readOnly: true });
    expect(ofKind("readOnly")).toHaveLength(1);
    expect(ofKind("readOnly")[0].text).toBe("hi");
    vi.advanceTimersByTime(100);
    edit(state, "more");
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(0);
  });

  it("a read-only sync after a sent but unconfirmed edit posts readOnly and sends nothing more", () => {
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    edit(state);
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(1);
    syncWith(ws, { readOnly: true });
    expect(ofKind("readOnly")[0].text).toBe("hi");
    edit(state, "more");
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(1);
  });

  it("1011 posts one saveFailed notice, updated by a second, removed by saved", () => {
    const { state } = start();
    track(state);
    connectAndSync().serverClose(1011, "disk full");
    expect(ofKind("saveFailed")).toHaveLength(1);
    expect(ofKind("saveFailed")[0].reason).toBe("disk full");
    vi.advanceTimersByTime(40_000);
    lastWs().open();
    lastWs().serverClose(1011, "still full");
    expect(ofKind("saveFailed")).toHaveLength(1);
    expect(ofKind("saveFailed")[0].reason).toBe("still full");
    vi.advanceTimersByTime(40_000);
    const ws = connectAndSync();
    expect(ofKind("saveFailed")).toHaveLength(1);
    ws.message({ type: "saved", lineage: "L1", seq: 0, diskHash: "h2" });
    expect(ofKind("saveFailed")).toHaveLength(0);
  });

  it("a detached tab posts pending on the second reconnecting close; reattaching removes it", () => {
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    edit(state);
    ws.bufferedAmount = 1;
    releaseCollaboration(state);
    ws.serverClose(1006, "");
    expect(ofKind("pending")).toHaveLength(0);
    vi.advanceTimersByTime(40_000);
    lastWs().open();
    lastWs().serverClose(1006, "");
    expect(ofKind("pending")).toHaveLength(1);
    const again = setupCollaboration("p1", "main.typ", "", () => {}, () => {});
    expect(again).toBe(state);
    expect(ofKind("pending")).toHaveLength(0);
  });

  it("reattaching connects at once and replays the last presence list", () => {
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    edit(state);
    ws.bufferedAmount = 1;
    releaseCollaboration(state);
    ws.serverClose(1006, "");
    const n = FakeWebSocket.instances.length;
    const onPresenceChange = vi.fn();
    setupCollaboration("p1", "main.typ", "", () => {}, () => {}, onPresenceChange);
    expect(FakeWebSocket.instances.length).toBe(n + 1);
    const ws2 = lastWs();
    ws2.open();
    ws2.message({ type: "presence", users: [{ id: "u1" }] });
    onPresenceChange.mockClear();
    vi.advanceTimersByTime(1);
    expect(onPresenceChange).toHaveBeenCalledWith([{ id: "u1" }]);
  });

  it("recovery notices are posted once per file time and kept dismissed", () => {
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    syncWith(ws, { recovery: [111, 222] });
    expect(ofKind("recovery").map((n) => n.recoveryAt)).toEqual([111, 222]);
    dismissCollabNotice(ofKind("recovery")[0].id);
    syncWith(ws, { recovery: [111, 222] });
    expect(ofKind("recovery").map((n) => n.recoveryAt)).toEqual([222]);
  });

  it("recovery requests: reply, offline, busy", async () => {
    const { state } = start();
    track(state);
    const ws = connectAndSync();
    const get = requestRecoveryText("p1", "main.typ", null, 111);
    const busy = await requestRecoveryText("p1", "main.typ", null, 222);
    expect(busy).toEqual({ error: "busy" });
    expect(ws.sent.map((m) => JSON.parse(m)).filter((m) => m.type === "recovery")).toEqual([
      { type: "recovery", op: "get", at: 111 },
    ]);
    ws.message({ type: "recovery", at: 111, text: "x" });
    await expect(get).resolves.toEqual({ text: "x" });
    const gone = requestRecoveryText("p1", "main.typ", null, 5);
    ws.message({ type: "recovery", at: 5, gone: true });
    await expect(gone).resolves.toEqual({ gone: true });
    const pending = requestRecoveryText("p1", "main.typ", null, 6);
    ws.serverClose(1006, "");
    await expect(pending).resolves.toEqual({ error: "offline" });
    await expect(requestRecoveryText("p1", "main.typ", null, 7)).resolves.toEqual({
      error: "offline",
    });
  });

  it("the beforeunload guard flushes, prompts while unsaved, and goes away", () => {
    const fire = () => {
      const event = new window.Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event;
    };
    expect(fire().defaultPrevented).toBe(false);
    const { state } = start();
    track(state);
    const ws = connectAndSync(false);
    edit(state);
    expect(updateFrames(ws)).toHaveLength(0);
    ws.bufferedAmount = 1;
    const event = fire();
    expect(updateFrames(ws)).toHaveLength(1);
    expect(event.defaultPrevented).toBe(true);
    expect(UNLOAD_MESSAGE).toBe("Some edits are not saved yet.");
    ws.serverClose(1008, "out of date");
    state.destroy();
    expect(fire().defaultPrevented).toBe(true);
    clearCollabNotices();
    expect(fire().defaultPrevented).toBe(false);
  });

  it("destroying a collaboration does not throw when the window has no removeEventListener", () => {
    const original = window.removeEventListener;
    (window as { removeEventListener?: unknown }).removeEventListener = undefined;
    try {
      const { state } = start();
      track(state);
      expect(() => state.destroy()).not.toThrow();
    } finally {
      window.removeEventListener = original;
    }
  });
});

describe("drain until saved, applied acks, co-restores (D-203, D-204)", () => {
  const states: CollabState[] = [];
  const track = (s: CollabState) => {
    states.push(s);
    return s;
  };
  beforeEach(() => {
    discardCollaborations();
    clearCollabNotices();
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    for (const s of states.splice(0)) s.destroy();
    discardCollaborations();
    clearCollabNotices();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function syncWith(ws: FakeWebSocket, extra: Record<string, unknown> = {}) {
    ws.message({
      type: "sync",
      data: Array.from(Y.encodeStateAsUpdate(new Y.Doc())),
      lineage: "L1",
      savedSeq: 0,
      diskHash: "h",
      ...extra,
    });
  }
  function open(extra: Record<string, unknown> = {}) {
    const ws = lastWs();
    ws.open();
    syncWith(ws, extra);
    vi.advanceTimersByTime(100);
    return ws;
  }
  const sentSeq = (ws: FakeWebSocket) => updateFrames(ws).at(-1).seq as number;
  const live = () => FakeWebSocket.instances.filter((w) => w.readyState !== 3);

  it("a released tab with a sent but unsaved edit keeps draining until saved", async () => {
    const { state } = start("drain1.typ");
    track(state);
    const ws = open();
    edit(state);
    vi.advanceTimersByTime(100);
    const seq = sentSeq(ws);
    const n = FakeWebSocket.instances.length;
    releaseCollaboration(state);
    expect(ws.readyState).toBe(1);
    vi.advanceTimersByTime(20_000);
    expect(ws.readyState).toBe(1);
    expect(FakeWebSocket.instances.length).toBe(n);
    ws.message({ type: "saved", lineage: "L1", seq, diskHash: "h2" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(live()).toHaveLength(0);
  });

  it("a background tab survives a 1011 and is destroyed only by saved", async () => {
    const { state } = start("drain2.typ");
    track(state);
    const ws = open();
    edit(state);
    vi.advanceTimersByTime(100);
    releaseCollaboration(state);
    ws.serverClose(1011, "Could not save the file");
    vi.advanceTimersByTime(40_000);
    const ws2 = open();
    expect(updateFrames(ws2).length).toBe(1);
    vi.advanceTimersByTime(20_000);
    expect(ws2.readyState).toBe(1);
    ws2.message({ type: "saved", lineage: "L1", seq: sentSeq(ws2), diskHash: "h2" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ws2.readyState).toBe(3);
  });

  it("with ackApplied, unsaved ends at applied, not at the buffer heuristic", () => {
    const { state } = start("applied1.typ");
    track(state);
    const ws = open({ ackApplied: true });
    edit(state);
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(1);
    expect(anyUnsavedChanges()).toBe(true);
    ws.message({ type: "applied", seq: sentSeq(ws) });
    expect(anyUnsavedChanges()).toBe(false);
    ws.bufferedAmount = 1000;
    expect(anyUnsavedChanges()).toBe(false);
  });

  it("without ackApplied the buffer heuristic still decides", () => {
    const { state } = start("applied2.typ");
    track(state);
    const ws = open();
    edit(state);
    vi.advanceTimersByTime(100);
    expect(anyUnsavedChanges()).toBe(false);
    ws.bufferedAmount = 1000;
    expect(anyUnsavedChanges()).toBe(true);
  });

  const relay = (ws: FakeWebSocket, replaced: boolean, restore = true) =>
    ws.message({ type: "update", data: Array.from(Y.encodeStateAsUpdate(new Y.Doc())), restore, replaced });

  it("a marked restore relay posts one coRestored notice while attached", () => {
    const { state } = start("co1.typ");
    track(state);
    const ws = open();
    relay(ws, false);
    relay(ws, true, false);
    expect(getCollabNotices().filter((n) => n.kind === "coRestored")).toHaveLength(0);
    relay(ws, true);
    relay(ws, true);
    const notices = getCollabNotices().filter((n) => n.kind === "coRestored");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ reason: "", text: null, recoveryAt: null });
    dismissCollabNotice(notices[0].id);
    relay(ws, true);
    expect(getCollabNotices().filter((n) => n.kind === "coRestored")).toHaveLength(1);
  });

  it("a detached tab posts no coRestored notice", () => {
    const { state } = start("co2.typ");
    track(state);
    const ws = open();
    edit(state);
    vi.advanceTimersByTime(100);
    releaseCollaboration(state);
    relay(ws, true);
    expect(getCollabNotices().filter((n) => n.kind === "coRestored")).toHaveLength(0);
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

describe("collaborationDiskHash (D-321)", () => {
  const states: CollabState[] = [];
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

  it("is null for a null state", () => {
    expect(collaborationDiskHash(null)).toBeNull();
  });

  it("is null before the first sync, the sync's hash after it, then a saved ack's hash with a later time", () => {
    const { state } = start("disk-hash.typ");
    states.push(state);
    expect(collaborationDiskHash(state)).toBeNull();
    const ws = connectAndSync(false);
    const first = collaborationDiskHash(state);
    expect(first).not.toBeNull();
    expect(first?.hash).toBe("h");
    vi.advanceTimersByTime(500);
    ws.message({ type: "saved", lineage: "L1", seq: 0, diskHash: "h2" });
    const second = collaborationDiskHash(state);
    expect(second?.hash).toBe("h2");
    expect(second!.at).toBeGreaterThan(first!.at);
  });
});
