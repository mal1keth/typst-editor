// Copied from perf/phase-c (commit 4e095f6), the Node server's scripts/measure-apply-cost.ts.
// Lines 19-583 verbatim (every attack and honest builder and their helpers; D-059, K4),
// then structCount and fragmentedTo, which the CRDT bench added. No side effects at import.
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

/** Offline typing in bursts: inserts and backspaces, one keystroke per transaction. */
export function typeOffline(tab: Y.Doc, edits: number, r: () => number, near?: number[]) {
  const text = tab.getText(TEXT_KEY);
  let done = 0;
  while (done < edits) {
    const at0 = near && near.length > 0 ? near[Math.floor(r() * near.length)] : r() * text.length;
    let at = Math.min(text.length, Math.floor(at0));
    const burst = 1 + Math.floor(r() * 20);
    for (let j = 0; j < burst && done < edits; j++, done++) {
      if (r() < 0.8 || at === 0) {
        text.insert(at, prose(r, 1));
        at++;
      } else {
        text.delete(at - 1, 1);
        at--;
      }
    }
  }
}

/** As apps/web/src/lib/collaboration/text.ts replaceText (prefix/suffix kept). */
function replaceText(ytext: Y.Text, from: string, to: string) {
  const max = Math.min(from.length, to.length);
  let start = 0;
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)) {
    end++;
  }
  const deleteLen = from.length - start - end;
  if (deleteLen > 0) ytext.delete(start, deleteLen);
  const insertText = to.slice(start, to.length - end);
  if (insertText.length > 0) ytext.insert(start, insertText);
}

// ---------------------------------------------------------------- cases ---

export interface Built {
  /** The server doc before the measured updates (cloned for each run). */
  base: Y.Doc;
  /** Applied to the clone before measuring. */
  prelude: Uint8Array[];
  /** Measured, applied in turn. */
  updates: Uint8Array[];
}

export interface Case {
  name: string;
  kind: "honest" | "attack";
  build: () => Built;
}

const S = SERVER_CLIENT;
const sv = (doc: Y.Doc) => Y.encodeStateVector(doc);

/** N one-char items under `client`, all after origin `o` (siblings). */
export function siblings(client: number, n: number, o: Id, right: Id | null = null, clock = 0): Uint8Array {
  return v1([{ client, clock, n, write: (b) => { for (let i = 0; i < n; i++) strItem(b, o, right, "a"); } }]);
}

export function twoFrame(n: number): Built {
  return { base: serverDoc("x"), prelude: [siblings(1, n, [S, 0])], updates: [siblings(2, n, [S, 0])] };
}

export function accumulated(updates: number, per: number): Built {
  const list: Uint8Array[] = [];
  for (let k = 1; k <= updates; k++) list.push(siblings(k, per, [S, 0]));
  return { base: serverDoc("x"), prelude: [], updates: list };
}

export function chainInGap(n: number): Built {
  // A chain alternating between clients 1 and 3 (so Yjs cannot merge it into
  // one item) between (S,0) and (S,1); every link's origin is the link before.
  const id = (k: number): Id => [k % 2 === 0 ? 1 : 3, Math.floor(k / 2)];
  const links = (parity: number) => ({
    client: parity === 0 ? 1 : 3,
    clock: 0,
    n: Math.floor((n + 1 - parity) / 2),
    write: (b: Bytes) => {
      for (let k = parity; k < n; k += 2) strItem(b, k === 0 ? [S, 0] : id(k - 1), [S, 1], "a");
    },
  });
  const chain = v1([links(0), links(1)]);
  return { base: serverDoc("ab"), prelude: [chain], updates: [siblings(2, n, [S, 0], [S, 1])] };
}

export function rightNullEarlyOrigin(n: number, edits: number): Built {
  const r = rng(7);
  const base = serverDoc(prose(r, 100_000));
  fragment(base, edits, [11, 12, 13], r);
  const u = v1([{ client: 2_000_000, clock: 0, n, write: (b) => { for (let i = 0; i < n; i++) strItem(b, [S, i], null, "a"); } }]);
  return { base, prelude: [], updates: [u] };
}

export function deleteSplits(ranges: number): Built {
  const base = serverDoc("a".repeat(2 * ranges + 10));
  const list: [number, number][] = [];
  for (let i = 0; i < ranges; i++) list.push([2 * i + 1, 1]);
  return { base, prelude: [], updates: [v1([], [{ client: S, ranges: list }])] };
}

export function deletedChain(n: number): Built {
  const u = v1([{ client: 2, clock: 0, n, write: (b) => {
    for (let i = 0; i < n; i++) delItem(b, i === 0 ? [S, 0] : [2, i - 1], null, 1);
  } }]);
  return { base: serverDoc("x"), prelude: [], updates: [u] };
}

/** Items of length 2 at distinct places, then a delete set splitting each (one frame). */
export function inFrameDeleteSplits(n: number): Built {
  const u = v1(
    [{ client: 3, clock: 0, n, write: (b) => { for (let i = 0; i < n; i++) strItem(b, [S, i], [S, i + 1], "ab"); } }],
    [{ client: 3, ranges: Array.from({ length: n }, (_, i) => [2 * i + 1, 1] as [number, number]) }],
  );
  return { base: serverDoc("a".repeat(n + 1)), prelude: [], updates: [u] };
}

/** As inFrameDeleteSplits, but the items arrive first and the delete set after. */
export function twoFrameDeleteSplits(n: number): Built {
  const items = v1([{ client: 3, clock: 0, n, write: (b) => { for (let i = 0; i < n; i++) strItem(b, [S, i], [S, i + 1], "ab"); } }]);
  const ds = v1([], [{ client: 3, ranges: Array.from({ length: n }, (_, i) => [2 * i + 1, 1] as [number, number]) }]);
  return { base: serverDoc("a".repeat(n + 1)), prelude: [items], updates: [ds] };
}

/** Items whose origins split the disk item from the end backwards. */
export function descendingOriginSplits(n: number): Built {
  const u = v1([{ client: 4, clock: 0, n, write: (b) => {
    for (let i = 0; i < n; i++) {
      const at = 2 * (n - i);
      strItem(b, [S, at], [S, at + 1], "a");
    }
  } }]);
  return { base: serverDoc("a".repeat(2 * n + 2)), prelude: [], updates: [u] };
}

/**
 * EST-1: one server block of `spacing` × (n + 1) chars `ch` (1 UTF-16 unit each), and one frame of
 * n one-char items whose origins cut it in bisecting order (the middle first, then each half's),
 * the worst order for D-047's smaller-side copy.
 */
export function bisectingOriginSplits(n: number, spacing = 20, ch = "a"): Built {
  const at: number[] = [];
  const queue: [number, number][] = [[1, n]];
  for (let q = 0; q < queue.length; q++) {
    const [lo, hi] = queue[q];
    if (lo > hi) continue;
    const mid = lo + Math.floor((hi - lo) / 2);
    at.push(mid * spacing);
    queue.push([lo, mid - 1], [mid + 1, hi]);
  }
  const u = v1([{ client: 4, clock: 0, n, write: (b) => {
    for (const p of at) strItem(b, [S, p - 1], [S, p], "a");
  } }]);
  return { base: serverDoc(ch.repeat(spacing * (n + 1))), prelude: [], updates: [u] };
}

/** Bisecting cut offsets (spacing × 1..n): the middle first, then each half's. */
function bisectingOffsets(n: number, spacing: number): number[] {
  const at: number[] = [];
  const queue: [number, number][] = [[1, n]];
  for (let q = 0; q < queue.length; q++) {
    const [lo, hi] = queue[q];
    if (lo > hi) continue;
    const mid = lo + Math.floor((hi - lo) / 2);
    at.push(mid * spacing);
    queue.push([lo, mid - 1], [mid + 1, hi]);
  }
  return at;
}

/**
 * R3-A (D-098, X7): `blocks` server blocks of `spacing` × (n + 1) chars `ch` each (typed at the
 * front, so none merge), and one frame of client 4 whose n one-char items per block cut it in
 * bisecting order, block after block. The review's shape is (10, 15_000, 280, "é"): about 84 MB.
 */
export function multiBlockBisect(blocks: number, n: number, spacing: number, ch: string): Built {
  const base = serverDoc("");
  const len = spacing * (n + 1);
  const block = ch.repeat(len);
  for (let k = 0; k < blocks; k++) base.getText(TEXT_KEY).insert(0, block);
  const at = bisectingOffsets(n, spacing);
  const u = v1([{ client: 4, clock: 0, n: blocks * n, write: (b) => {
    for (let k = 0; k < blocks; k++) for (const p of at) strItem(b, [S, k * len + p - 1], [S, k * len + p], "a");
  } }]);
  return { base, prelude: [], updates: [u] };
}

/**
 * R3-A (D-098, X8): one fresh server block; one frame of `n` items of client 4 cutting its upper
 * part last-to-first (as descendingOriginSplits) and `r` one-char delete ranges in its lower part,
 * each inserting before every piece the items made.
 */
export function ownSplitsThenRanges(n: number, r: number): Built {
  const lo = 2 * r;
  const u = v1(
    [{ client: 4, clock: 0, n, write: (b) => {
      for (let i = 0; i < n; i++) {
        const at = lo + 2 * (n - i);
        strItem(b, [S, at], [S, at + 1], "a");
      }
    } }],
    [{ client: S, ranges: Array.from({ length: r }, (_, j) => [2 * j + 1, 1] as [number, number]) }],
  );
  return { base: serverDoc("a".repeat(lo + 2 * n + 2)), prelude: [], updates: [u] };
}

/**
 * R3-A (D-098, X0; review_merge_run_cost): k one-char items of client 9, item 0 after (S, 4),
 * item j after (9, j − 1), all with right origin (S, 5): one run yrs squashes with quadratic copying.
 */
export function chainedRun(k: number): Built {
  const u = v1([{ client: 9, clock: 0, n: k, write: (b) => {
    for (let j = 0; j < k; j++) strItem(b, j === 0 ? [S, 4] : [9, j - 1], [S, 5], "x");
  } }]);
  return { base: serverDoc("Hello world"), prelude: [], updates: [u] };
}

/**
 * R3-A (D-098, X4; review_surrogate_cuts_cost): one server block of `chars` emoji and a delete set
 * of `ranges` ranges (4j + 1, 2): both ends of each fall inside a surrogate pair.
 */
export function surrogateCuts(chars: number, ranges: number): Built {
  const list: [number, number][] = [];
  for (let j = 0; j < ranges; j++) list.push([4 * j + 1, 2]);
  return { base: serverDoc("\u{1F600}".repeat(chars)), prelude: [], updates: [v1([], [{ client: S, ranges: list }])] };
}

function fragmentedBase(chars: number, edits: number, seed: number): Y.Doc {
  const r = rng(seed);
  const base = serverDoc(prose(r, chars));
  fragment(base, edits, [21, 22, 23], r);
  return base;
}

export function paste(chars: number): Built {
  const r = rng(1);
  const base = serverDoc(prose(r, 200_000));
  const tab = tabOf(base);
  const big = prose(r, chars);
  const updates = captured(tab, () => tab.getText(TEXT_KEY).insert(100_000, big));
  return { base, prelude: [], updates };
}

export function offlineSession(edits: number): Built {
  const r = rng(2);
  const base = fragmentedBase(300_000, 2_000, 3);
  const tab = tabOf(base);
  const spots = Array.from({ length: Math.max(10, Math.floor(edits / 20)) }, () => r() * 290_000);
  typeOffline(tab, edits, r, spots);
  // Others edit near the same places meanwhile.
  const others = tabOf(base, 31);
  typeOffline(others, Math.floor(edits / 2), r, spots.map((s) => s + 20));
  Y.applyUpdate(base, Y.encodeStateAsUpdate(others, sv(base)));
  return { base, prelude: [], updates: [Y.encodeStateAsUpdate(tab, sv(base))] };
}

export function largeUndo(edits: number): Built {
  const base = fragmentedBase(200_000, edits, 4);
  const tab = tabOf(base);
  const text = tab.getText(TEXT_KEY);
  const um = new Y.UndoManager(text);
  const del = captured(tab, () => text.delete(0, text.length));
  Y.applyUpdate(base, del[0]);
  const undo = captured(tab, () => um.undo());
  return { base, prelude: [], updates: undo };
}

export function restore(): Built {
  const r = rng(5);
  const base = fragmentedBase(500_000, 10_000, 6);
  const serverText = base.getText(TEXT_KEY).toString();
  // The tab's text: the server's with scattered changes.
  const scratch = new Y.Doc();
  scratch.getText(TEXT_KEY).insert(0, serverText);
  typeOffline(scratch, 2_000, r);
  const tabText = scratch.getText(TEXT_KEY).toString();
  const doc = tabOf(base);
  replaceText(doc.getText(TEXT_KEY), serverText, tabText);
  return { base, prelude: [], updates: [Y.encodeStateAsUpdate(doc, sv(base))] };
}

export function replaceAll(occurrences: number): Built {
  const r = rng(8);
  const chunks: string[] = [];
  const per = Math.floor(1_000_000 / 10_000);
  for (let i = 0; i < 10_000; i++) chunks.push(prose(r, per - 4) + " foo");
  const base = serverDoc(chunks.join(""));
  fragment(base, 10_000, [21, 22, 23], r);
  const tab = tabOf(base);
  const text = tab.getText(TEXT_KEY);
  const s = text.toString();
  const at: number[] = [];
  for (let i = s.indexOf("foo"); i >= 0 && at.length < occurrences; i = s.indexOf("foo", i + 3)) at.push(i);
  const updates = captured(tab, () =>
    tab.transact(() => {
      for (let k = at.length - 1; k >= 0; k--) {
        text.delete(at[k], 3);
        text.insert(at[k], "barbaz");
      }
    }),
  );
  return { base, prelude: [], updates };
}

export function twoTabs(): Built {
  const r = rng(9);
  const base = fragmentedBase(300_000, 5_000, 10);
  const a = tabOf(base);
  const b = tabOf(base);
  const spots = Array.from({ length: 100 }, () => r() * 290_000);
  typeOffline(a, 2_000, rng(11), spots);
  typeOffline(b, 2_000, rng(11), spots);
  return { base, prelude: [], updates: [Y.encodeStateAsUpdate(a, sv(base)), Y.encodeStateAsUpdate(b, sv(base))] };
}

export function sameSpot(): Built {
  const r = rng(12);
  const base = fragmentedBase(100_000, 1_000, 13);
  const tab = tabOf(base);
  const text = tab.getText(TEXT_KEY);
  const home = text.toString().indexOf("\n", 50_000) + 1;
  for (let k = 0; k < 200; k++) {
    for (let j = 0; j < 5; j++) text.insert(home + j, prose(r, 1));
  }
  return { base, prelude: [], updates: [Y.encodeStateAsUpdate(tab, sv(base))] };
}

/** A doc of `items` separate two-char items of the server client (typed at the front, so none merge). */
function longArrayDoc(items: number): Y.Doc {
  const doc = serverDoc("");
  const text = doc.getText(TEXT_KEY);
  for (let i = 0; i < items; i++) text.insert(0, "ab");
  return doc;
}

/** Delete splits of the first `ranges` items of a long array: every split has a long tail. */
export function frontSplits(items: number, ranges: number): Built {
  const list: [number, number][] = [];
  for (let i = 0; i < ranges; i++) list.push([2 * i + 1, 1]);
  return { base: longArrayDoc(items), prelude: [], updates: [v1([], [{ client: SERVER_CLIENT, ranges: list }])] };
}

/** The k-th (0..2) batch of 40k alternate-character deletes in one 240k-char item. */
export function ds033Batch(k: number): Built {
  const base = serverDoc("ab".repeat(120_000));
  const batch = (j: number) => {
    const ranges: [number, number][] = [];
    for (let i = j * 40_000; i < (j + 1) * 40_000; i++) ranges.push([2 * i + 1, 1]);
    return v1([], [{ client: SERVER_CLIENT, ranges }]);
  };
  return { base, prelude: Array.from({ length: k }, (_, j) => batch(j)), updates: [batch(k)] };
}

/**
 * Pairs of one-char items under one fresh client in one frame: the two of a
 * pair share a right origin, neighbouring pairs do not, so each pair merges
 * in transaction cleanup, with one splice moving every struct after it.
 */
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

/** After mergeGroupFrames, one exact delete range per group's live char. */
export function exactRangeMerges(groups: number, tail: number): Built {
  const ranges: [number, number][] = [];
  for (let g = 0; g < groups; g++) ranges.push([2 * g, 1]);
  return {
    base: serverDoc("Hello world"),
    prelude: mergeGroupFrames(groups, tail),
    updates: [v1([], [{ client: 9, ranges }])],
  };
}

/** A tab's select-all delete on a document of about `structs` structs. */
export function selectAllDelete(structs: number): Built {
  const base = fragmentedTo(structs);
  const tab = tabOf(base, 77_777);
  const text = tab.getText(TEXT_KEY);
  return { base, prelude: [], updates: captured(tab, () => text.delete(0, text.length)) };
}

/** A replace-all of `occurrences` on a 1 MB doc fragmented by `edits` edits. */
export function replaceAllOn(edits: number, occurrences: number): Built {
  const r = rng(8);
  const parts: string[] = [];
  for (let i = 0; i < 10_000; i++) parts.push(prose(r, 96) + " foo");
  const base = serverDoc(parts.join(""));
  for (let k = 0; k < edits; k += 10_000) base.transact(() => fragment(base, Math.min(10_000, edits - k), [21, 22, 23], r));
  const tab = tabOf(base);
  const text = tab.getText(TEXT_KEY);
  const str = text.toString();
  const at: number[] = [];
  for (let i = str.indexOf("foo"); i >= 0 && at.length < occurrences; i = str.indexOf("foo", i + 3)) at.push(i);
  const updates = captured(tab, () =>
    tab.transact(() => {
      for (let k = at.length - 1; k >= 0; k--) {
        text.delete(at[k], 3);
        text.insert(at[k], "barbaz");
      }
    }),
  );
  return { base, prelude: [], updates };
}

/**
 * EST-1 (yrs-block-list.md §10): a replace-all of the first `occurrences` "foo" on a fresh 1 MB
 * doc (one server block), written last-to-first (`descending`, as replaceAllOn) or first-to-last
 * (what this app's editor writes). yrs's split_str scans from the block start, so the first
 * order costs O(occurrences × offset).
 */
export function freshReplaceAll(occurrences: number, order: "descending" | "ascending"): Built {
  const r = rng(8);
  const parts: string[] = [];
  for (let i = 0; i < 10_000; i++) parts.push(prose(r, 96) + " foo");
  const base = serverDoc(parts.join(""));
  const tab = tabOf(base);
  const text = tab.getText(TEXT_KEY);
  const str = text.toString();
  const at: number[] = [];
  for (let i = str.indexOf("foo"); i >= 0 && at.length < occurrences; i = str.indexOf("foo", i + 3)) at.push(i);
  const updates = captured(tab, () =>
    tab.transact(() => {
      if (order === "descending") {
        for (let k = at.length - 1; k >= 0; k--) {
          text.delete(at[k], 3);
          text.insert(at[k], "barbaz");
        }
      } else {
        for (let k = 0; k < at.length; k++) {
          const p = at[k] + 3 * k;
          text.delete(p, 3);
          text.insert(p, "barbaz");
        }
      }
    }),
  );
  return { base, prelude: [], updates };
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
