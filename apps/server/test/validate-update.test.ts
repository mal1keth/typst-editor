// checkUpdate's D-030 rules, one by one (accept and refuse): Skip structs,
// clock bounds, struct clients, GC lengths and delete sets.
import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import {
  checkUpdate,
  MAX_CLOCK,
  MAX_DELETE_RANGES,
  MAX_GC_LENGTH,
  MAX_STRUCT_CLIENTS,
} from "../src/ws/validate-update.js";

const opts = {
  textKey: "content",
  ownerOf: () => undefined,
  known: () => false,
  session: "me",
};
const UNREADABLE = { ok: false, reason: "unreadable" };

/** lib0's varUint, for numbers beyond 32 bits too. */
function varUint(n: number): number[] {
  const out: number[] = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

type Struct = { gc: number } | { skip: number };
interface Section {
  client: number;
  clock: number;
  structs: Struct[];
}

/** A v1 update of GC and Skip structs, and a delete set (client → [clock, len] ranges). */
function update(sections: Section[], ds: Array<[number, Array<[number, number]>]> = []): Uint8Array {
  const out = [...varUint(sections.length)];
  for (const { client, clock, structs } of sections) {
    out.push(...varUint(structs.length), ...varUint(client), ...varUint(clock));
    for (const s of structs) {
      if ("gc" in s) out.push(0, ...varUint(s.gc));
      else out.push(10, ...varUint(s.skip));
    }
  }
  out.push(...varUint(ds.length));
  for (const [client, ranges] of ds) {
    out.push(...varUint(client), ...varUint(ranges.length));
    for (const [clock, len] of ranges) out.push(...varUint(clock), ...varUint(len));
  }
  return new Uint8Array(out);
}

const gc = (client: number, clock: number, len: number): Section => ({ client, clock, structs: [{ gc: len }] });

describe("Skip structs", () => {
  it("refuses a Skip-only update", () => {
    expect(checkUpdate(update([{ client: 7, clock: 0, structs: [{ skip: 5 }] }]), opts)).toEqual(UNREADABLE);
  });
  it("refuses a Skip between GCs", () => {
    const u = update([{ client: 7, clock: 0, structs: [{ gc: 1 }, { skip: 2 }, { gc: 1 }] }]);
    expect(checkUpdate(u, opts)).toEqual(UNREADABLE);
  });
  it("refuses an honest-looking merge with a gap (mergeUpdates writes a Skip)", () => {
    const d = new Y.Doc();
    d.clientID = 7;
    const t = d.getText("content");
    const parts: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => parts.push(u));
    t.insert(0, "a");
    t.insert(1, "b");
    t.insert(2, "c");
    expect(checkUpdate(Y.mergeUpdates([parts[0], parts[2]]), opts)).toEqual(UNREADABLE);
    expect(checkUpdate(Y.mergeUpdates(parts), opts)).toEqual({ ok: true, claims: [7] });
  });
});

describe("clock bounds", () => {
  it("accepts a struct ending exactly at 2^31", () => {
    expect(checkUpdate(update([gc(7, MAX_CLOCK - 10, 10)]), opts)).toEqual({ ok: true, claims: [7] });
  });
  it("refuses a struct ending past 2^31", () => {
    expect(checkUpdate(update([gc(7, MAX_CLOCK - 10, 11)]), opts)).toEqual(UNREADABLE);
  });
  it("refuses a start clock past 2^31", () => {
    expect(checkUpdate(update([gc(7, 2 ** 40, 1)]), opts)).toEqual(UNREADABLE);
  });
  it("refuses GC lengths that overflow a client's clock (H1)", () => {
    const u = update([{ client: 7, clock: 0, structs: [{ gc: 2 ** 56 }, { gc: 2 ** 54 }] }]);
    expect(checkUpdate(u, opts)).toEqual(UNREADABLE);
  });
  it("refuses an item whose clock ends past 2^31", () => {
    const d = new Y.Doc();
    d.clientID = 7;
    d.getText("content").insert(0, "abc");
    const bytes = Array.from(Y.encodeStateAsUpdate(d));
    // [1 section][1 struct][client 7][clock 0]...: move the clock to 2^31 - 2.
    expect(bytes.slice(0, 4)).toEqual([1, 1, 7, 0]);
    const moved = new Uint8Array([1, 1, 7, ...varUint(MAX_CLOCK - 2), ...bytes.slice(4)]);
    expect(checkUpdate(moved, opts)).toEqual(UNREADABLE);
    const fits = new Uint8Array([1, 1, 7, ...varUint(MAX_CLOCK - 3), ...bytes.slice(4)]);
    expect(checkUpdate(fits, opts)).toEqual({ ok: true, claims: [7] });
  });
});

describe("struct clients", () => {
  const clients = (n: number) => Array.from({ length: n }, (_, i) => gc(10 + i, 0, 1));
  it(`accepts ${MAX_STRUCT_CLIENTS} clients`, () => {
    expect(checkUpdate(update(clients(MAX_STRUCT_CLIENTS)), opts)).toEqual({ ok: true, claims: [10, 11, 12, 13] });
  });
  it(`refuses ${MAX_STRUCT_CLIENTS + 1} clients`, () => {
    expect(checkUpdate(update(clients(MAX_STRUCT_CLIENTS + 1)), opts)).toEqual(UNREADABLE);
  });
  it("counts a client once over several sections", () => {
    const u = update([gc(10, 0, 1), gc(11, 0, 1), gc(12, 0, 1), gc(13, 0, 1), gc(10, 1, 1)]);
    expect(checkUpdate(u, opts).ok).toBe(true);
  });
});

describe("GC lengths", () => {
  it("accepts GC lengths summing to the limit", () => {
    const u = update([{ client: 7, clock: 0, structs: [{ gc: MAX_GC_LENGTH - 1 }, { gc: 1 }] }]);
    expect(checkUpdate(u, opts).ok).toBe(true);
  });
  it("refuses GC lengths summing past the limit, over several clients", () => {
    const u = update([gc(7, 0, MAX_GC_LENGTH - 1), gc(8, 0, 2)]);
    expect(checkUpdate(u, opts)).toEqual(UNREADABLE);
  });
});

describe("delete sets", () => {
  const ds = (ranges: Array<[number, number]>, client = 3) => update([], [[client, ranges]]);
  it("accepts sorted, non-overlapping ranges, touching ones included", () => {
    expect(checkUpdate(ds([[0, 2], [2, 3], [10, 1]]), opts)).toEqual({ ok: true, claims: [] });
  });
  it("accepts the delete set of a real edit (deleting every other character)", () => {
    const d = new Y.Doc();
    d.clientID = 3;
    const t = d.getText("content");
    t.insert(0, "x".repeat(1000));
    const before = Y.encodeStateVector(d);
    for (let i = 0; i < 500; i++) t.delete(i + 1, 1);
    expect(checkUpdate(Y.encodeStateAsUpdate(d, before), opts)).toEqual({ ok: true, claims: [] });
  });
  it("refuses overlapping ranges (H2)", () => {
    expect(checkUpdate(ds([[0, 5], [4, 2]]), opts)).toEqual(UNREADABLE);
  });
  it("refuses repeated ranges", () => {
    expect(checkUpdate(ds([[0, 20_000], [0, 20_000]]), opts)).toEqual(UNREADABLE);
  });
  it("refuses ranges out of order", () => {
    expect(checkUpdate(ds([[10, 1], [0, 1]]), opts)).toEqual(UNREADABLE);
  });
  it("refuses overlap across two entries for the same client", () => {
    expect(checkUpdate(update([], [[3, [[0, 5]]], [3, [[2, 1]]]]), opts)).toEqual(UNREADABLE);
  });
  it("allows the same clocks under different clients", () => {
    expect(checkUpdate(update([], [[3, [[0, 5]]], [4, [[0, 5]]]]), opts).ok).toBe(true);
  });
  it("accepts a range ending at 2^31 and refuses one ending past it", () => {
    expect(checkUpdate(ds([[MAX_CLOCK - 5, 5]]), opts).ok).toBe(true);
    expect(checkUpdate(ds([[MAX_CLOCK - 5, 6]]), opts)).toEqual(UNREADABLE);
    expect(checkUpdate(ds([[0, 2 ** 56]]), opts)).toEqual(UNREADABLE);
  });
  const spread = (n: number): Array<[number, number]> => Array.from({ length: n }, (_, i) => [2 * i, 1]);
  it(`accepts ${MAX_DELETE_RANGES} ranges and refuses one more, over all clients`, () => {
    expect(checkUpdate(ds(spread(MAX_DELETE_RANGES)), opts).ok).toBe(true);
    const half = MAX_DELETE_RANGES / 2;
    expect(checkUpdate(update([], [[3, spread(half)], [4, spread(half + 1)]]), opts)).toEqual(UNREADABLE);
  });
  it("refuses a delete set cut short", () => {
    const u = ds([[0, 1], [2, 1]]);
    expect(checkUpdate(u.slice(0, u.length - 1), opts)).toEqual(UNREADABLE);
  });
});
