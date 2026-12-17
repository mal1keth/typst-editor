// Copied from perf/phase-c (commit 4e095f6), apps/server/scripts/measure-apply-cost.ts.
// Only what the CRDT bench scenarios need; code unchanged.
import * as Y from "yjs";

const TEXT_KEY = "content";
/** The server's own client ID in these docs (the "disk" insert). */
export const SERVER_CLIENT = 1_000_000;


// ---------------------------------------------------------------- bytes ---

/** A minimal V1 encoder: lib0's varuint and string layout. */
export class Bytes {
  private buf = new Uint8Array(1024);
  private len = 0;
  private ensure(n: number) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  u8(v: number) {
    this.ensure(1);
    this.buf[this.len++] = v;
  }
  uint(v: number) {
    while (v > 127) {
      this.u8(128 | v % 128);
      v = Math.floor(v / 128);
    }
    this.u8(v);
  }
  str(s: string) {
    const b = new TextEncoder().encode(s);
    this.uint(b.length);
    this.raw(b);
  }
  raw(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export type Id = [client: number, clock: number];

export interface Section {
  client: number;
  clock: number;
  n: number;
  write: (b: Bytes) => void;
}

/** A V1 update from struct sections and delete ranges. */
export function v1(
  sections: Section[],
  ds: { client: number; ranges: [clock: number, len: number][] }[] = [],
): Uint8Array {
  const b = new Bytes();
  b.uint(sections.length);
  for (const s of sections) {
    b.uint(s.n);
    b.uint(s.client);
    b.uint(s.clock);
    s.write(b);
  }
  b.uint(ds.length);
  for (const d of ds) {
    b.uint(d.client);
    b.uint(d.ranges.length);
    for (const [clock, len] of d.ranges) {
      b.uint(clock);
      b.uint(len);
    }
  }
  return b.done();
}

function itemHead(b: Bytes, ref: number, origin: Id | null, right: Id | null) {
  b.u8(ref | (origin ? 128 : 0) | (right ? 64 : 0));
  if (origin) {
    b.uint(origin[0]);
    b.uint(origin[1]);
  }
  if (right) {
    b.uint(right[0]);
    b.uint(right[1]);
  }
  if (!origin && !right) {
    b.uint(1);
    b.str(TEXT_KEY);
  }
}

/** A ContentString item in the text root. */
export function strItem(b: Bytes, origin: Id | null, right: Id | null, s: string) {
  itemHead(b, 4, origin, right);
  b.str(s);
}

/** A ContentDeleted item in the text root. */
export function delItem(b: Bytes, origin: Id | null, right: Id | null, len: number) {
  itemHead(b, 1, origin, right);
  b.uint(len);
}

// ----------------------------------------------------------------- docs ---

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = "the of and a to in is you that it he was for on are as with his they at be this have from".split(
  " ",
);

export function prose(r: () => number, chars: number): string {
  const parts: string[] = [];
  let n = 0;
  while (n < chars) {
    const w = r() < 0.08 ? "\n" : WORDS[Math.floor(r() * WORDS.length)] + " ";
    parts.push(w);
    n += w.length;
  }
  return parts.join("").slice(0, chars);
}

/** A server doc loaded from "disk": one insert by the server's client. */
export function serverDoc(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = SERVER_CLIENT;
  if (text) doc.getText(TEXT_KEY).insert(0, text);
  return doc;
}

export function clone(doc: Y.Doc): Y.Doc {
  const c = new Y.Doc();
  Y.applyUpdate(c, Y.encodeStateAsUpdate(doc));
  return c;
}

/** A tab synced with `server`. */
export function tabOf(server: Y.Doc, clientID?: number): Y.Doc {
  const tab = new Y.Doc();
  if (clientID !== undefined) tab.clientID = clientID;
  Y.applyUpdate(tab, Y.encodeStateAsUpdate(server));
  return tab;
}

/** Simulated collaborative edits, applied straight to `doc` under `clients`. */
export function fragment(doc: Y.Doc, edits: number, clients: number[], r: () => number) {
  const text = doc.getText(TEXT_KEY);
  const own = doc.clientID;
  for (let k = 0; k < edits; k++) {
    doc.clientID = clients[k % clients.length];
    const len = text.length;
    if (r() < 0.7 || len < 10) {
      text.insert(Math.floor(r() * (len + 1)), prose(r, 1 + Math.floor(r() * 8)));
    } else {
      const at = Math.floor(r() * (len - 5));
      text.delete(at, 1 + Math.floor(r() * 5));
    }
  }
  doc.clientID = own;
}

/** The updates a tab emits while `fn` runs. */
export function captured(tab: Y.Doc, fn: () => void): Uint8Array[] {
  const out: Uint8Array[] = [];
  const on = (u: Uint8Array) => out.push(u);
  tab.on("update", on);
  fn();
  tab.off("update", on);
  return out;
}


export interface Built {
  /** The server doc before the measured updates (cloned for each run). */
  base: Y.Doc;
  /** Applied to the clone before measuring. */
  prelude: Uint8Array[];
  /** Measured, applied in turn. */
  updates: Uint8Array[];
}

const S = SERVER_CLIENT;

export function deleteSplits(ranges: number): Built {
  const base = serverDoc("a".repeat(2 * ranges + 10));
  const list: [number, number][] = [];
  for (let i = 0; i < ranges; i++) list.push([2 * i + 1, 1]);
  return { base, prelude: [], updates: [v1([], [{ client: S, ranges: list }])] };
}

/** Items of length 2 at distinct places, then a delete set splitting each (one frame). */
export function inFrameDeleteSplits(n: number): Built {
  const u = v1(
    [{ client: 3, clock: 0, n, write: (b) => { for (let i = 0; i < n; i++) strItem(b, [S, i], [S, i + 1], "ab"); } }],
    [{ client: 3, ranges: Array.from({ length: n }, (_, i) => [2 * i + 1, 1] as [number, number]) }],
  );
  return { base: serverDoc("a".repeat(n + 1)), prelude: [], updates: [u] };
}


/**
 * Setup frames of 150k items under client 9: `groups` pairs [live char,
 * ContentDeleted] (a pair shares a right origin, neighbouring pairs do not),
 * then `tail` live chars that cannot merge. Deleting a pair's live char lets
 * it merge with its ContentDeleted neighbour in cleanup, one splice per pair.
 */
export function mergeGroupFrames(groups: number, tail: number): Uint8Array[] {
  const total = 2 * groups + tail;
  const right = (i: number): Id | null => {
    const k = i < 2 * groups ? Math.floor(i / 2) : groups + (i - 2 * groups);
    return k % 2 === 0 ? [S, 5] : null;
  };
  const frames: Uint8Array[] = [];
  for (let from = 0; from < total; from += 150_000) {
    const n = Math.min(150_000, total - from);
    frames.push(v1([{ client: 9, clock: from, n, write: (b) => {
      for (let i = from; i < from + n; i++) {
        const o: Id = i === 0 ? [S, 4] : [9, i - 1];
        if (i < 2 * groups && i % 2 === 1) delItem(b, o, right(i), 1);
        else strItem(b, o, right(i), "a");
      }
    } }]));
  }
  return frames;
}

/** After mergeGroupFrames, one delete range (8 bytes) over every group. */
export function oneRangeMerges(groups: number, tail: number): Built {
  return {
    base: serverDoc("Hello world"),
    prelude: mergeGroupFrames(groups, tail),
    updates: [v1([], [{ client: 9, ranges: [[0, 2 * groups]] }])],
  };
}

/**
 * Setup frames of `n` one-char items under client 9 that can never merge
 * (right origins alternate), then one delete range (a few bytes) over them all.
 */
export function wideDelete(n: number): Built {
  const frames: Uint8Array[] = [];
  for (let from = 0; from < n; from += 150_000) {
    const k = Math.min(150_000, n - from);
    frames.push(v1([{ client: 9, clock: from, n: k, write: (b) => {
      for (let i = from; i < from + k; i++) strItem(b, i === 0 ? [S, 4] : [9, i - 1], i % 2 ? [S, 5] : null, "a");
    } }]));
  }
  return { base: serverDoc("Hello world"), prelude: frames, updates: [v1([], [{ client: 9, ranges: [[0, n]] }])] };
}

export function mergePairs(n: number): Built {
  const u = v1([{ client: 9, clock: 0, n, write: (b) => {
    for (let k = 0; k < n / 2; k++) {
      const right: Id | null = k % 2 === 0 ? [S, 5] : null;
      strItem(b, k === 0 ? [S, 4] : [9, 2 * k - 1], right, "a");
      strItem(b, [9, 2 * k], right, "b");
    }
  } }]);
  return { base: serverDoc("Hello world"), prelude: [], updates: [u] };
}


/**
 * One fresh frame of `m` items splitting the disk item at ascending clocks:
 * every other split is bracketed by an item between its two pieces, the
 * others only by a right origin, so those pieces merge back in cleanup.
 */
export function mergeBack(m: number): Built {
  const u = v1([{ client: 9, clock: 0, n: m, write: (b) => {
    for (let j = 0; j < m; j++) {
      if (j % 2 === 0) strItem(b, [S, j], [S, j + 1], "a");
      else strItem(b, [9, j - 1], [S, j + 1], "b");
    }
  } }]);
  return { base: serverDoc("x".repeat(m + 2)), prelude: [], updates: [u] };
}

export function structCount(doc: Y.Doc): number {
  let n = 0;
  for (const arr of doc.store.clients.values()) n += arr.length;
  return n;
}

/**
 * A document of about `target` structs, built by fragmenting edits from 3
 * clients. Edits are batched into one transaction per 1000 so the build stays fast.
 */
export function fragmentedTo(target: number, seed = 7): Y.Doc {
  const r = rng(seed);
  const doc = serverDoc(prose(r, 2000));
  const clients = [11, 12, 13];
  while (structCount(doc) < target) {
    doc.transact(() => fragment(doc, 1000, clients, r));
  }
  return doc;
}
