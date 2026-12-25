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
  flushCollaboration,
  getCollabNotices,
  hasUnsavedChanges,
  LARGE_LOCAL_SEND_BYTES,
  LOCAL_ORIGIN,
  markNoticeDownloaded,
  MAX_COST_REFUSALS,
  PRESYNC_OWN_MS,
  releaseCollaboration,
  REMOTE_ORIGIN,
  requestRecoveryText,
  RESTORE_ORIGIN,
  setupCollaboration,
  textSource,
  UNLOAD_MESSAGE,
  type CollabNotice,
  type CollabNoticeKind,
  type CollabState,
} from "./yjs-setup";
import { encodeFrame, splitFrame, TAG_SYNC, TAG_UPDATE } from "./wire";

// Protocol v3 (D-211): the server's sync and update relays are binary
// frames (ArrayBuffer, as with binaryType "arraybuffer"); the client's
// updates are binary frames, decoded by updateFrames. Every other message is
// a JSON text frame.
const utf8 = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

/** A v3 sync frame; header fields in the server's order (D-211.1). */
function syncFrame(msg: Record<string, unknown>): ArrayBuffer {
  const data = new Uint8Array(msg.data as number[]);
  const header: Record<string, unknown> = {
    lineage: msg.lineage,
    full: msg.full ?? true,
  };
  for (const k of ["diskHash", "savedSeq", "missing", "readOnly", "ackApplied", "recovery"]) {
    if (msg[k] !== undefined) header[k] = msg[k];
  }
  const sv =
    msg.stateVector instanceof Uint8Array ? msg.stateVector : Y.encodeStateVectorFromUpdate(data);
  return toArrayBuffer(encodeFrame(TAG_SYNC, [utf8(header), data, sv]));
}

/** A v3 relay frame: header `{}` or `{"restore":true,"replaced":b}` (D-211.2). */
function relayFrame(msg: Record<string, unknown>): ArrayBuffer {
  const header = msg.restore === true ? { restore: true, replaced: msg.replaced === true } : {};
  return toArrayBuffer(
    encodeFrame(TAG_UPDATE, [utf8(header), new Uint8Array(msg.data as number[])]),
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  binaryType = "blob";
  sent: Array<string | Uint8Array> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string | Uint8Array) {
    this.sent.push(typeof data === "string" ? data : data.slice());
  }
  close(code = 1000, reason = "") {
    this.serverClose(code, reason);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Sends `msg` as the server would on v3: sync and update binary, the rest JSON. */
  message(msg: Record<string, unknown>) {
    if (msg.type === "sync") this.onmessage?.({ data: syncFrame(msg) });
    else if (msg.type === "update") this.onmessage?.({ data: relayFrame(msg) });
    else this.onmessage?.({ data: JSON.stringify(msg) });
  }
  raw(data: string | ArrayBuffer) {
    this.onmessage?.({ data });
  }
  serverClose(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

/** An update frame the client sent, decoded. */
interface SentUpdate {
  type: "update";
  seq: number;
  ref?: string;
  data: Uint8Array;
  base?: Uint8Array;
  /** The frame's length in bytes. */
  bytes: number;
}

function decodeSent(frame: Uint8Array): SentUpdate {
  const split = splitFrame(frame);
  if (!split || split.tag !== TAG_UPDATE || (split.sections.length !== 2 && split.sections.length !== 3)) {
    throw new Error("bad client frame");
  }
  const header = JSON.parse(new TextDecoder().decode(split.sections[0]));
  return {
    type: "update",
    seq: header.seq,
    ref: header.ref,
    data: split.sections[1],
    base: split.sections[2],
    bytes: frame.byteLength,
  };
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
const updateFrames = (ws: FakeWebSocket): SentUpdate[] =>
  ws.sent.filter((s): s is Uint8Array => typeof s !== "string").map(decodeSent);
const textFrames = (ws: FakeWebSocket) =>
  ws.sent.filter((s): s is string => typeof s === "string").map((m) => JSON.parse(m));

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
    expect(updateFrames(ws)[0].bytes).toBeGreaterThanOrEqual(LARGE_LOCAL_SEND_BYTES);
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
    expect(textFrames(ws).filter((m) => m.type === "recovery")).toEqual([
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
  const sentSeq = (ws: FakeWebSocket) => updateFrames(ws).at(-1)!.seq;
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

// ---------------------------------------------------------------------------
// Protocol v3 (D-211, D-212): PR #14's client behaviour, against the fake socket.

describe("protocol v3", () => {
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
    vi.restoreAllMocks();
  });

  /** The server's document with `text`, as a full update. */
  function serverDoc(text: string): Y.Doc {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, text);
    return doc;
  }
  function syncDoc(ws: FakeWebSocket, doc: Y.Doc, extra: Record<string, unknown> = {}, lineage = "L1") {
    ws.message({
      type: "sync",
      data: Array.from(Y.encodeStateAsUpdate(doc)),
      stateVector: Y.encodeStateVector(doc),
      lineage,
      savedSeq: 0,
      diskHash: "h",
      ...extra,
    });
  }
  const query = (ws: FakeWebSocket) => new URL(ws.url).searchParams;
  const applySent = (doc: Y.Doc, ws: FakeWebSocket) => {
    for (const f of updateFrames(ws)) Y.applyUpdate(doc, f.data);
  };
  /** A synced tab whose socket then dropped, edited offline; returns the state and the server's doc. */
  function offlineEdit(file: string, text = "Hello") {
    const { state } = start(file);
    track(state);
    const server = serverDoc(text);
    const ws = lastWs();
    ws.open();
    syncDoc(ws, server);
    ws.serverClose(1006, "");
    applyLocalChange(state, ChangeSet.of({ from: text.length, insert: "!" }, text.length));
    vi.advanceTimersByTime(40_000);
    return { state, server, ws: lastWs() };
  }

  it("asks for v=3 with binary frames; the first socket has no lineage or sv", () => {
    const { state } = start("v3-url.typ");
    track(state);
    const ws = lastWs();
    expect(ws.binaryType).toBe("arraybuffer");
    expect(query(ws).get("v")).toBe("3");
    expect(query(ws).has("session")).toBe(true);
    expect(query(ws).has("lineage")).toBe(false);
    expect(query(ws).has("sv")).toBe(false);
  });

  it("a reconnect after a handled sync resumes with lineage and the doc's state vector", () => {
    const { state } = start("v3-resume.typ");
    track(state);
    const ws = lastWs();
    ws.open();
    syncDoc(ws, serverDoc("Hello"));
    ws.serverClose(1006, "");
    vi.advanceTimersByTime(40_000);
    const q = query(lastWs());
    expect(q.get("lineage")).toBe("L1");
    const sv = Uint8Array.from(atob(q.get("sv")!.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
      c.charCodeAt(0),
    );
    expect(Array.from(sv)).toEqual(Array.from(Y.encodeStateVector(state.doc)));
  });

  it("no resume from a server that sends no lineage", () => {
    const { state } = start("v3-nolineage.typ");
    track(state);
    const ws = lastWs();
    ws.open();
    ws.message({ type: "sync", data: Array.from(Y.encodeStateAsUpdate(serverDoc("x"))) });
    ws.serverClose(1006, "");
    vi.advanceTimersByTime(40_000);
    expect(query(lastWs()).has("sv")).toBe(false);
    expect(query(lastWs()).has("lineage")).toBe(false);
  });

  it("no resume while a restore awaits its answer", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ws } = offlineEdit("v3-restorepending.typ");
    ws.open();
    syncDoc(ws, serverDoc("Other"), {}, "L2");
    expect(updateFrames(ws)).toHaveLength(1);
    expect(updateFrames(ws)[0].base).toBeDefined();
    ws.serverClose(1006, "");
    vi.advanceTimersByTime(40_000);
    expect(query(lastWs()).has("sv")).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it("an sv over 4,096 chars is left out", () => {
    const { state } = start("v3-bigsv.typ");
    track(state);
    const ws = lastWs();
    ws.open();
    // Many clients in the server's doc make the tab's state vector long.
    const server = new Y.Doc();
    for (let i = 0; i < 700; i++) {
      const other = new Y.Doc();
      other.getText("content").insert(0, "a");
      Y.applyUpdate(server, Y.encodeStateAsUpdate(other));
    }
    syncDoc(ws, server);
    expect(btoa(String.fromCharCode(...Y.encodeStateVector(state.doc))).length).toBeGreaterThan(4096);
    ws.serverClose(1006, "");
    vi.advanceTimersByTime(40_000);
    expect(query(lastWs()).has("sv")).toBe(false);
    expect(query(lastWs()).has("lineage")).toBe(false);
  });

  it("a full:false diff on the same lineage is merged, and only what the server lacks is sent", () => {
    const { state, server, ws } = offlineEdit("v3-diff.typ");
    // Elsewhere, someone typed at the start.
    const before = Y.encodeStateVector(server);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(server));
    other.getText("content").insert(0, ">");
    Y.applyUpdate(server, Y.encodeStateAsUpdate(other));
    const tabSv = Y.encodeStateVector(state.doc);
    ws.open();
    ws.message({
      type: "sync",
      data: Array.from(Y.encodeStateAsUpdate(server, tabSv)),
      stateVector: Y.encodeStateVector(server),
      lineage: "L1",
      full: false,
      savedSeq: 0,
      diskHash: "h",
    });
    expect(state.ytext.toString()).toBe(">Hello!");
    expect(ws.readyState).toBe(1);
    const frames = updateFrames(ws);
    expect(frames).toHaveLength(1);
    expect(frames[0].base).toBeUndefined();
    applySent(server, ws);
    expect(server.getText("content").toString()).toBe(">Hello!");
    expect(before.length).toBeGreaterThan(0);
  });

  it("a full:false sync where the tab must rebuild closes 4002 and the next socket asks for a full sync", () => {
    const { state, ws } = offlineEdit("v3-4002.typ");
    ws.open();
    syncDoc(ws, serverDoc("Other"), { full: false }, "L2");
    expect(ws.readyState).toBe(3);
    expect(updateFrames(ws)).toHaveLength(0);
    expect(state.ytext.toString()).toBe("Hello!");
    vi.advanceTimersByTime(40_000);
    const next = lastWs();
    expect(next).not.toBe(ws);
    expect(query(next).has("sv")).toBe(false);
    expect(query(next).has("lineage")).toBe(false);
    // A full sync is handled, and resuming is allowed again afterwards.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    next.open();
    syncDoc(next, serverDoc("Other"), {}, "L2");
    expect(updateFrames(next)).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    next.message({ type: "restored", replaced: true });
    next.serverClose(1006, "");
    vi.advanceTimersByTime(40_000);
    expect(query(lastWs()).get("lineage")).toBe("L2");
  });

  it("a full:false sync while a restore is pending also closes 4002", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ws } = offlineEdit("v3-4002-restore.typ");
    ws.open();
    syncDoc(ws, serverDoc("Other"), {}, "L2");
    expect(updateFrames(ws)[0].base).toBeDefined();
    ws.serverClose(1006, "");
    vi.advanceTimersByTime(40_000);
    const next = lastWs();
    next.open();
    syncDoc(next, serverDoc("Other"), { full: false }, "L2");
    expect(next.readyState).toBe(3);
    expect(updateFrames(next)).toHaveLength(0);
  });

  it("the server may answer a resume with full:true: it is always accepted", () => {
    const { state, server, ws } = offlineEdit("v3-fulltrue.typ");
    expect(query(ws).get("lineage")).toBe("L1");
    ws.open();
    syncDoc(ws, server);
    expect(ws.readyState).toBe(1);
    expect(state.ytext.toString()).toBe("Hello!");
    expect(updateFrames(ws)).toHaveLength(1);
  });

  it("a malformed state vector closes 4002 with nothing sent; the next full sync delivers the edit once", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { state, server, ws } = offlineEdit("v3-badsv.typ");
    ws.open();
    syncDoc(ws, server, { stateVector: new Uint8Array([255, 255, 255]) });
    expect(ws.readyState).toBe(3);
    expect(ws.sent).toEqual([]);
    expect(error).toHaveBeenCalled();
    applyLocalChange(state, ChangeSet.of({ from: 6, insert: "?" }, 6));
    vi.advanceTimersByTime(40_000);
    const next = lastWs();
    expect(query(next).has("sv")).toBe(false);
    next.open();
    syncDoc(next, server);
    vi.advanceTimersByTime(100);
    expect(updateFrames(next)).toHaveLength(1);
    applySent(server, next);
    expect(server.getText("content").toString()).toBe("Hello!?");
    expect(state.ytext.toString()).toBe("Hello!?");
  });

  it("each local change is sent on its own: a keystroke on a large document is a small frame", () => {
    const { state } = start("v3-incremental.typ");
    track(state);
    const ws = lastWs();
    ws.open();
    const big = "y".repeat(2 * 1024 * 1024);
    syncDoc(ws, serverDoc(big));
    applyLocalChange(state, ChangeSet.of({ from: 0, insert: "a" }, big.length));
    vi.advanceTimersByTime(100);
    applyLocalChange(state, ChangeSet.of({ from: 1, insert: "b" }, big.length + 1));
    applyLocalChange(state, ChangeSet.of({ from: 2, insert: "c" }, big.length + 2));
    vi.advanceTimersByTime(100);
    const frames = updateFrames(ws);
    expect(frames).toHaveLength(2);
    expect(frames.map((f) => f.seq)).toEqual([1, 3]);
    for (const f of frames) expect(f.bytes).toBeLessThan(1024);
  });

  it("a sync listener that writes and flushes: only the diff goes out, once", () => {
    const { state } = start("v3-listener.typ");
    track(state);
    let armed = true;
    textSource(state).onSync(() => {
      if (!armed) return;
      armed = false;
      state.doc.transact(() => state.ytext.insert(0, "X"), "listener");
      flushCollaboration(state);
    });
    const server = serverDoc("Hello");
    const ws = lastWs();
    ws.open();
    syncDoc(ws, server);
    vi.advanceTimersByTime(1000);
    expect(updateFrames(ws)).toHaveLength(1);
    expect(updateFrames(ws)[0].base).toBeUndefined();
    applySent(server, ws);
    expect(server.getText("content").toString()).toBe("XHello");
    expect(state.ytext.toString()).toBe("XHello");
  });

  it("a listener that writes and flushes during a restoring sync: the restore goes first, the write after restored", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { state, ws } = offlineEdit("v3-listener-restore.typ");
    let armed = true;
    textSource(state).onSync(() => {
      if (!armed) return;
      armed = false;
      state.doc.transact(() => state.ytext.insert(0, "X"), "listener");
      flushCollaboration(state);
    });
    const server = serverDoc("Other");
    const sv = Y.encodeStateVector(server);
    ws.open();
    syncDoc(ws, server, {}, "L2");
    vi.advanceTimersByTime(1000);
    const frames = updateFrames(ws);
    expect(frames).toHaveLength(1);
    // The restore's base is the sync's stateVector section.
    expect(Array.from(frames[0].base!)).toEqual(Array.from(sv));
    expect(frames[0].ref).toBe("h");
    ws.message({ type: "restored", replaced: false });
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(1);
    applySent(server, ws);
    expect(server.getText("content").toString()).toBe(state.ytext.toString());
    expect(state.ytext.toString().split("X")).toHaveLength(2);
    expect(state.ytext.toString()).toContain("Hello!");
  });

  it("edits typed while a restore awaits its answer go out after restored", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { state, ws } = offlineEdit("v3-restore-queue.typ");
    ws.open();
    syncDoc(ws, serverDoc("Other"), {}, "L2");
    applyLocalChange(state, ChangeSet.of({ from: 0, insert: "Z" }, state.ytext.length));
    vi.advanceTimersByTime(1000);
    expect(updateFrames(ws)).toHaveLength(1);
    ws.message({ type: "restored", replaced: false });
    vi.advanceTimersByTime(100);
    const frames = updateFrames(ws);
    expect(frames).toHaveLength(2);
    expect(frames[1].base).toBeUndefined();
  });

  it("RESTORE_ORIGIN and REMOTE_ORIGIN writes and non-local updates are never sent; other origins are", () => {
    const { state } = start("v3-origins.typ");
    track(state);
    const ws = lastWs();
    ws.open();
    syncDoc(ws, serverDoc("Hello"));
    state.doc.transact(() => state.ytext.insert(0, "R"), RESTORE_ORIGIN);
    state.doc.transact(() => state.ytext.insert(0, "M"), REMOTE_ORIGIN);
    const o = new Y.Doc();
    Y.applyUpdate(o, Y.encodeStateAsUpdate(state.doc));
    o.getText("content").insert(0, "Z");
    Y.applyUpdate(state.doc, Y.encodeStateAsUpdate(o, Y.encodeStateVector(state.doc)), "other");
    flushCollaboration(state);
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(0);
    expect(hasUnsavedChanges(state)).toBe(false);

    state.doc.transact(() => state.ytext.insert(0, "C"), "custom");
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(1);
    expect(updateFrames(ws)[0].seq).toBe(1);
    applyLocalChange(state, ChangeSet.of({ from: 0, insert: "L" }, state.ytext.length));
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws).map((f) => f.seq)).toEqual([1, 2]);
    expect(LOCAL_ORIGIN).toBeDefined();
  });

  it("relays are applied with REMOTE_ORIGIN, only on the synced socket", () => {
    const { state } = start("v3-relay.typ");
    track(state);
    const server = serverDoc("Hello");
    const ws = lastWs();
    ws.open();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(server));
    other.getText("content").insert(5, "?");
    const relay = Y.encodeStateAsUpdate(other, Y.encodeStateVector(server));
    // Before the sync: ignored (the sync carries everything).
    ws.message({ type: "update", data: Array.from(relay) });
    expect(state.ytext.toString()).toBe("");
    syncDoc(ws, server);
    const origins: unknown[] = [];
    state.doc.on("update", (_u: Uint8Array, origin: unknown) => origins.push(origin));
    ws.message({ type: "update", data: Array.from(relay) });
    expect(state.ytext.toString()).toBe("Hello?");
    expect(origins).toEqual([REMOTE_ORIGIN]);
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)).toHaveLength(0);
  });

  it("a large send is measured on the binary frame", () => {
    const { state, onTooLargeToMerge } = start("v3-large.typ");
    track(state);
    const ws = connectAndSync();
    applyLocalChange(
      state,
      ChangeSet.of({ from: 0, insert: "x".repeat(LARGE_LOCAL_SEND_BYTES - 100) }, 0),
    );
    vi.advanceTimersByTime(100);
    expect(updateFrames(ws)[0].bytes).toBeLessThan(LARGE_LOCAL_SEND_BYTES);
    // Not large: a 1013 refusal does not count, so three never stop the tab.
    let current = ws;
    for (let i = 0; i < MAX_COST_REFUSALS; i++) {
      current.serverClose(1013, REASON);
      vi.advanceTimersByTime(40_000);
      current = connectAndSync();
    }
    expect(onTooLargeToMerge).not.toHaveBeenCalled();
    expect(collaborationSaves(state)).toBe(true);
    expect(current.readyState).toBe(1);
  });

  it("ackApplied comes from the sync header; applied counts only on the synced socket", () => {
    const { state } = start("v3-applied.typ");
    track(state);
    const ws = lastWs();
    ws.open();
    syncDoc(ws, serverDoc("Hello"), { ackApplied: true });
    applyLocalChange(state, ChangeSet.of({ from: 0, insert: "a" }, 5));
    vi.advanceTimersByTime(100);
    expect(hasUnsavedChanges(state)).toBe(true);
    ws.message({ type: "applied", seq: 1 });
    expect(hasUnsavedChanges(state)).toBe(false);
  });

  it("a restore relay held during a pending restore posts coRestored after restored", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ws } = offlineEdit("v3-heldco.typ");
    ws.open();
    syncDoc(ws, serverDoc("Other"), {}, "L2");
    ws.message({
      type: "update",
      data: Array.from(Y.encodeStateAsUpdate(new Y.Doc())),
      restore: true,
      replaced: true,
    });
    expect(ofKind("coRestored")).toHaveLength(0);
    ws.message({ type: "restored", replaced: false });
    expect(ofKind("coRestored")).toHaveLength(1);
  });

  it("a readOnly full:false sync that cannot be merged is not taken: the full sync still posts readOnly", () => {
    const { ws } = offlineEdit("v3-ro-4002.typ");
    ws.open();
    syncDoc(ws, serverDoc("Other"), { full: false, readOnly: true }, "L2");
    expect(ws.readyState).toBe(3);
    expect(ofKind("readOnly")).toHaveLength(0);
    vi.advanceTimersByTime(40_000);
    const next = lastWs();
    next.open();
    syncDoc(next, serverDoc("Other"), { readOnly: true }, "L2");
    expect(ofKind("readOnly")).toHaveLength(1);
    expect(ofKind("readOnly")[0].text).toBe("Hello!");
    expect(updateFrames(next)).toHaveLength(0);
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

describe("cursors (D-503)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    discardCollaborations();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const here = { anchor: null, head: null };
  const cursorsOf = (state: CollabState) => {
    const cursors = textSource(state).cursors!;
    cursors.attach({ selection: () => here, show: () => {} });
    return cursors;
  };
  const relayed = { type: "awareness", from: 7, userId: null, name: "Guest", selection: here };

  it("go out after the text they stand in, count as no edit, and start afresh on the next socket", () => {
    const { state } = start("cursors.typ");
    const cursors = cursorsOf(state);
    const ws = connectAndSync();
    ws.message({ type: "peers", others: true });
    vi.advanceTimersByTime(99);
    expect(ws.sent).toHaveLength(0);
    applyLocalChange(state, ChangeSet.of({ from: 0, insert: "a" }, 0));
    vi.advanceTimersByTime(1);
    expect(ws.sent.map((m) => typeof m)).toEqual(["object", "string"]);
    expect(textFrames(ws)).toEqual([{ type: "awareness", selection: here }]);
    ws.message({ type: "saved", lineage: "L1", seq: 1, diskHash: "h" });
    ws.message(relayed);
    expect(cursors.peers.size).toBe(1);
    expect(hasUnsavedChanges(state)).toBe(false);

    ws.serverClose(1006, "");
    expect(cursors.peers.size).toBe(0);
    vi.advanceTimersByTime(3000);
    const next = connectAndSync();
    expect(next).not.toBe(ws);
    next.message({ type: "peers", others: true });
    vi.advanceTimersByTime(100);
    expect(textFrames(next)).toEqual([{ type: "awareness", selection: here }]);
  });

  it("wait for a restore's answer, and are never sent by a reader", () => {
    const { state } = start("cursors-restore.typ");
    cursorsOf(state);
    connectAndSync();
    applyLocalChange(state, ChangeSet.of({ from: 0, insert: "mine" }, 0));
    lastWs().serverClose(1006, "");
    vi.advanceTimersByTime(3000);
    const ws = lastWs();
    ws.open();
    serverSync(ws, "L2");
    ws.message({ type: "peers", others: true });
    vi.advanceTimersByTime(500);
    expect(textFrames(ws)).toEqual([]);
    ws.message({ type: "restored", replaced: false });
    vi.advanceTimersByTime(100);
    expect(textFrames(ws)).toHaveLength(1);

    const { state: reader } = start("cursors-reader.typ");
    const cursors = cursorsOf(reader);
    const rs = lastWs();
    rs.open();
    rs.message({ type: "sync", data: Array.from(Y.encodeStateAsUpdate(new Y.Doc())), lineage: "L1", readOnly: true });
    rs.message({ type: "peers", others: true });
    rs.message(relayed);
    vi.advanceTimersByTime(500);
    expect(rs.sent).toEqual([]);
    expect(cursors.peers.size).toBe(1);
  });
});
