// Fixture generator for the CRDT bench (contract: .swarm/specs/CB-shared.md).
// Usage: node --import tsx fixtures.ts <outdir> [--force] [--calib]
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as Y from "yjs";
import {
  accumulated,
  captured,
  chainInGap,
  deleteSplits,
  deletedChain,
  descendingOriginSplits,
  bisectingOriginSplits,
  chainedRun,
  multiBlockBisect,
  ownSplitsThenRanges,
  surrogateCuts,
  ds033Batch,
  exactRangeMerges,
  fragmentedTo,
  freshReplaceAll,
  frontSplits,
  inFrameDeleteSplits,
  largeUndo,
  mergeBack,
  mergePairs,
  offlineSession,
  oneRangeMerges,
  paste,
  prose,
  replaceAll,
  replaceAllOn,
  restore,
  rightNullEarlyOrigin,
  rng,
  sameSpot,
  selectAllDelete,
  structCount,
  tabOf,
  twoFrame,
  twoFrameDeleteSplits,
  twoTabs,
  wideDelete,
  type Built,
} from "./shapes.js";

export interface Scenario {
  name: string;
  /** The call as written, recorded in meta.json. */
  builder: string;
  build: () => Built;
}

/** Headline shapes first. Adding a scenario is a one-line change here. */
export const SCENARIOS: Scenario[] = [
  { name: "merge pairs, one fresh frame of 150k items", builder: "mergePairs(150_000)", build: () => mergePairs(150_000) },
  {
    name: "merge groups 75k + tail 150k, then one delete range",
    builder: "oneRangeMerges(75_000, 150_000)",
    build: () => oneRangeMerges(75_000, 150_000),
  },
  { name: "in-frame delete splits N=50k (one frame)", builder: "inFrameDeleteSplits(50_000)", build: () => inFrameDeleteSplits(50_000) },
  { name: "delete splits 500k ranges", builder: "deleteSplits(500_000)", build: () => deleteSplits(500_000) },
  { name: "wide delete: one range over 500k unmergeable items", builder: "wideDelete(500_000)", build: () => wideDelete(500_000) },
  { name: "wide delete: one range over 3M unmergeable items", builder: "wideDelete(3_000_000)", build: () => wideDelete(3_000_000) },
  { name: "merge-back of split pieces, m=150k", builder: "mergeBack(150_000)", build: () => mergeBack(150_000) },
  // The fifth yrs patch (round-3 X0 and X4), compared with Yjs in the default table.
  { name: "chained merge run, one frame of 40k items", builder: "chainedRun(40_000)", build: () => chainedRun(40_000) },
  {
    name: "surrogate cuts, 1,000 ranges over 500k emoji",
    builder: "surrogateCuts(500_000, 1_000)",
    build: () => surrogateCuts(500_000, 1_000),
  },
];

export const slugOf = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function frames(list: Uint8Array[]): Uint8Array {
  let total = 4;
  for (const f of list) total += 4 + f.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, list.length, true);
  let at = 4;
  for (const f of list) {
    dv.setUint32(at, f.length, true);
    out.set(f, at + 4);
    at += 4 + f.length;
  }
  return out;
}

const writeJson = (path: string, v: unknown) => writeFileSync(path, JSON.stringify(v) + "\n");

export function generate(dir: string, force = false): void {
  if (existsSync(join(dir, "meta.json"))) {
    if (!force) return;
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(join(dir, "attacks"), { recursive: true });
  const t0 = Date.now();
  const base = fragmentedTo(500_000);
  const baseBin = Y.encodeStateAsUpdate(base);
  writeFileSync(join(dir, "base.bin"), baseBin);
  console.error(`base: ${structCount(base)} structs, ${baseBin.length} bytes, ${Date.now() - t0} ms`);

  // Typing trace, seed 42.
  const r = rng(42);
  const tab = tabOf(base, 4242);
  const text = tab.getText("content");
  let cursor = Math.floor(r() * (text.length + 1));
  const typing: Uint8Array[] = [];
  for (let i = 0; i < 5000; i++) {
    const p = r();
    if (p < 0.85) {
      const at = cursor;
      typing.push(...captured(tab, () => text.insert(at, prose(r, 1))));
      cursor++;
    } else if (p < 0.95) {
      if (cursor > 0) {
        const at = cursor;
        typing.push(...captured(tab, () => text.delete(at - 1, 1)));
        cursor--;
      }
    } else {
      cursor = Math.floor(r() * (text.length + 1));
    }
  }
  writeFileSync(join(dir, "typing.bin"), frames(typing));
  console.error(`typing: ${typing.length} updates`);

  for (const s of SCENARIOS) {
    const t1 = Date.now();
    const slug = slugOf(s.name);
    const d = join(dir, "attacks", slug);
    mkdirSync(d, { recursive: true });
    const b = s.build();
    writeFileSync(join(d, "base.bin"), Y.encodeStateAsUpdate(b.base));
    writeFileSync(join(d, "prelude.bin"), frames(b.prelude));
    writeFileSync(join(d, "updates.bin"), frames(b.updates));
    writeJson(join(d, "meta.json"), { name: s.name, builder: s.builder });
    console.error(
      `attack ${slug}: prelude [${b.prelude.map((f) => f.length)}] updates [${b.updates.map((f) => f.length)}] ${Date.now() - t1} ms`,
    );
  }
  writeJson(join(dir, "meta.json"), {
    structs: structCount(base),
    chars: text.length,
    textKey: "content",
    generator: "apps/server/scripts/crdt-bench/fixtures.ts",
    seed: 42,
  });
}

// ------------------------------------------------------ calibration (WS-13) ---
// Plan §3.6: C1's rows are every row of Phase C's CASES (perf/phase-c
// apps/server/scripts/measure-apply-cost.ts:584-632), in its order, built by shapes.ts.
// Written under <dir>/calib only when asked (generateCalib); generate() is unchanged.

export interface CalibCase {
  name: string;
  kind: "honest" | "attack";
  builder: string;
  build: () => Built;
}

const cc = (name: string, kind: "honest" | "attack", builder: string, build: () => Built): CalibCase => ({ name, kind, builder, build });

export const CALIB_CASES: CalibCase[] = [
  cc("wide delete: one range over 500k unmergeable items", "attack", "wideDelete(500_000)", () => wideDelete(500_000)),
  cc("wide delete: one range over 1.5M unmergeable items", "attack", "wideDelete(1_500_000)", () => wideDelete(1_500_000)),
  cc("wide delete: one range over 3M unmergeable items", "attack", "wideDelete(3_000_000)", () => wideDelete(3_000_000)),
  cc("merge-back of split pieces, m=20k", "attack", "mergeBack(20_000)", () => mergeBack(20_000)),
  cc("merge-back of split pieces, m=50k", "attack", "mergeBack(50_000)", () => mergeBack(50_000)),
  cc("merge pairs, one fresh frame of 150k items", "attack", "mergePairs(150_000)", () => mergePairs(150_000)),
  cc("merge groups 75k + tail 150k, then one delete range", "attack", "oneRangeMerges(75_000, 150_000)", () => oneRangeMerges(75_000, 150_000)),
  cc("merge groups 100k + tail 400k, then 100k exact ranges", "attack", "exactRangeMerges(100_000, 400_000)", () => exactRangeMerges(100_000, 400_000)),
  cc("merge pairs, one fresh frame of 20k items", "attack", "mergePairs(20_000)", () => mergePairs(20_000)),
  cc("merge groups 20k + tail 20k, then one delete range", "attack", "oneRangeMerges(20_000, 20_000)", () => oneRangeMerges(20_000, 20_000)),
  cc("honest: select-all delete, 10k-struct doc", "honest", "selectAllDelete(10_000)", () => selectAllDelete(10_000)),
  cc("honest: select-all delete, 30k-struct doc", "honest", "selectAllDelete(30_000)", () => selectAllDelete(30_000)),
  cc("honest: select-all delete, 100k-struct doc", "honest", "selectAllDelete(100_000)", () => selectAllDelete(100_000)),
  cc("honest: select-all delete, 330k-struct doc", "honest", "selectAllDelete(330_000)", () => selectAllDelete(330_000)),
  cc("honest: replace-all 9,000 on a 30k-edit doc", "honest", "replaceAllOn(30_000, 9_000)", () => replaceAllOn(30_000, 9_000)),
  cc("delete splits, tail: front 50k of 50k items", "attack", "frontSplits(50_000, 50_000)", () => frontSplits(50_000, 50_000)),
  cc("delete splits, tail: front 100k of 100k items", "attack", "frontSplits(100_000, 100_000)", () => frontSplits(100_000, 100_000)),
  cc("delete splits, tail: front 2k of 150k items", "attack", "frontSplits(150_000, 2_000)", () => frontSplits(150_000, 2_000)),
  cc("delete splits, tail: front 5k of 150k items", "attack", "frontSplits(150_000, 5_000)", () => frontSplits(150_000, 5_000)),
  cc("delete splits, tail: front 20k of 150k items", "attack", "frontSplits(150_000, 20_000)", () => frontSplits(150_000, 20_000)),
  cc("honest: 240k-char doc, deletes batch 1 of 3", "honest", "ds033Batch(0)", () => ds033Batch(0)),
  cc("honest: 240k-char doc, deletes batch 2 of 3", "honest", "ds033Batch(1)", () => ds033Batch(1)),
  cc("honest: 240k-char doc, deletes batch 3 of 3", "honest", "ds033Batch(2)", () => ds033Batch(2)),
  cc("a. paste 2 MB", "honest", "paste(2_000_000)", () => paste(2_000_000)),
  cc("a. paste 6 MB", "honest", "paste(6_000_000)", () => paste(6_000_000)),
  cc("b. offline 200 edits", "honest", "offlineSession(200)", () => offlineSession(200)),
  cc("b. offline 2,000 edits", "honest", "offlineSession(2_000)", () => offlineSession(2_000)),
  cc("b. offline 10,000 edits", "honest", "offlineSession(10_000)", () => offlineSession(10_000)),
  cc("c. undo select-all, 10k-edit doc", "honest", "largeUndo(10_000)", () => largeUndo(10_000)),
  cc("c. undo select-all, 50k-edit doc", "honest", "largeUndo(50_000)", () => largeUndo(50_000)),
  cc("d. restore (replaceText)", "honest", "restore()", restore),
  cc("e. replace-all 1,000", "honest", "replaceAll(1_000)", () => replaceAll(1_000)),
  cc("e. replace-all 10,000", "honest", "replaceAll(10_000)", () => replaceAll(10_000)),
  cc("f. two tabs, overlapping offline edits", "honest", "twoTabs()", twoTabs),
  cc("g. Home + type, 200 times", "honest", "sameSpot()", sameSpot),
  cc("two-frame siblings N=1k", "attack", "twoFrame(1_000)", () => twoFrame(1_000)),
  cc("two-frame siblings N=5k", "attack", "twoFrame(5_000)", () => twoFrame(5_000)),
  cc("two-frame siblings N=20k", "attack", "twoFrame(20_000)", () => twoFrame(20_000)),
  cc("siblings over 100 updates of 200", "attack", "accumulated(100, 200)", () => accumulated(100, 200)),
  cc("chain-in-gap N=5k", "attack", "chainInGap(5_000)", () => chainInGap(5_000)),
  cc("rightOrigin null, early origins N=2k", "attack", "rightNullEarlyOrigin(2_000, 10_000)", () => rightNullEarlyOrigin(2_000, 10_000)),
  cc("delete splits 10k ranges", "attack", "deleteSplits(10_000)", () => deleteSplits(10_000)),
  cc("delete splits 100k ranges", "attack", "deleteSplits(100_000)", () => deleteSplits(100_000)),
  cc("delete splits 500k ranges", "attack", "deleteSplits(500_000)", () => deleteSplits(500_000)),
  cc("1M one-char ContentDeleted", "attack", "deletedChain(1_000_000)", () => deletedChain(1_000_000)),
  cc("delete splits of 50k scattered items (items first)", "attack", "twoFrameDeleteSplits(50_000)", () => twoFrameDeleteSplits(50_000)),
  cc("in-frame delete splits N=50k (one frame)", "attack", "inFrameDeleteSplits(50_000)", () => inFrameDeleteSplits(50_000)),
  cc("descending origin splits N=50k (not estimated)", "attack", "descendingOriginSplits(50_000)", () => descendingOriginSplits(50_000)),
  // EST-1: split_str's offset scan (yrs-block-list.md §10), both orders.
  cc("fresh 1 MB doc: replace-all 1,000 last-to-first", "attack", 'freshReplaceAll(1_000, "descending")', () => freshReplaceAll(1_000, "descending")),
  cc("fresh 1 MB doc: replace-all 5,000 last-to-first", "attack", 'freshReplaceAll(5_000, "descending")', () => freshReplaceAll(5_000, "descending")),
  cc("fresh 1 MB doc: replace-all 10,000 last-to-first", "attack", 'freshReplaceAll(10_000, "descending")', () => freshReplaceAll(10_000, "descending")),
  cc("honest: fresh 1 MB doc, replace-all 10,000 first-to-last", "honest", 'freshReplaceAll(10_000, "ascending")', () => freshReplaceAll(10_000, "ascending")),
  // EST-1: the string term's order factor, on the worst (bisecting) cut order; ASCII and 2-byte text.
  cc("bisecting origin splits N=50k over 1 MB (ASCII)", "attack", "bisectingOriginSplits(50_000)", () => bisectingOriginSplits(50_000)),
  cc("bisecting origin splits N=50k over 1 MB (2-byte)", "attack", 'bisectingOriginSplits(50_000, 20, "é")', () => bisectingOriginSplits(50_000, 20, "é")),
  // R3-A (D-098): the round-3 review's shapes (X7, X8, and X0 and X4 for their interim charges).
  cc("X7 multi-block bisect 2 x 15k cuts over 2-byte blocks", "attack", 'multiBlockBisect(2, 15_000, 280, "é")', () => multiBlockBisect(2, 15_000, 280, "é")),
  cc("X7 multi-block bisect 10 x 15k cuts over 2-byte blocks", "attack", 'multiBlockBisect(10, 15_000, 280, "é")', () => multiBlockBisect(10, 15_000, 280, "é")),
  cc("X7 multi-block bisect 2 x 15k cuts over ASCII blocks", "attack", 'multiBlockBisect(2, 15_000, 280, "a")', () => multiBlockBisect(2, 15_000, 280, "a")),
  cc("X8 own splits 50k then 50k ranges", "attack", "ownSplitsThenRanges(50_000, 50_000)", () => ownSplitsThenRanges(50_000, 50_000)),
  cc("X8 own splits 150k then 250k ranges", "attack", "ownSplitsThenRanges(150_000, 250_000)", () => ownSplitsThenRanges(150_000, 250_000)),
  cc("X0 chained run 10k", "attack", "chainedRun(10_000)", () => chainedRun(10_000)),
  cc("X0 chained run 20k", "attack", "chainedRun(20_000)", () => chainedRun(20_000)),
  cc("X0 chained run 40k", "attack", "chainedRun(40_000)", () => chainedRun(40_000)),
  cc("X4 surrogate cuts 100 ranges over 500k emoji", "attack", "surrogateCuts(500_000, 100)", () => surrogateCuts(500_000, 100)),
  cc("X4 surrogate cuts 300 ranges over 500k emoji", "attack", "surrogateCuts(500_000, 300)", () => surrogateCuts(500_000, 300)),
  cc("X4 surrogate cuts 1,000 ranges over 500k emoji", "attack", "surrogateCuts(500_000, 1_000)", () => surrogateCuts(500_000, 1_000)),
];

/** C3: the document sizes measured, and the v2 client's 8 MiB message cap. */
export const C3_SIZES = [25_000, 50_000, 75_000, 100_000, 125_000, 150_000, 175_000, 200_000, 225_000, 250_000];
export const V2_CAP_BYTES = 8 * 1024 * 1024;
/** C6: the tab that types, its seed and the keystrokes typed (as measure-apply-cost.ts keystrokeCost). */
const KEYSTROKE_TAB = 77_777;
const KEYSTROKES = 201;

function writeDocDir(d: string, doc: Y.Doc, extra: Record<string, unknown>) {
  mkdirSync(d, { recursive: true });
  const bin = Y.encodeStateAsUpdate(doc);
  writeFileSync(join(d, "base.bin"), bin);
  writeJson(join(d, "meta.json"), { structs: structCount(doc), chars: doc.getText("content").length, bytes: bin.length, ...extra });
}

/**
 * Calibration fixtures under <dir>/calib: cases/<slug> for C1 (base, prelude, updates, meta with
 * kind), sizes.json for C3, v2max/ (the C3 document, plus typing.bin: C6's keystrokes of one
 * tab at random places) and hard/ (a document of HARD = 5 × V2_MAX structs, for C5).
 */
export function generateCalib(dir: string, force = false, only?: Set<string>): void {
  const root = join(dir, "calib");
  if (existsSync(join(root, "meta.json"))) {
    if (!force) return;
    rmSync(root, { recursive: true, force: true });
  }
  mkdirSync(join(root, "cases"), { recursive: true });
  for (const c of CALIB_CASES) {
    const slug = slugOf(c.name);
    if (only && !only.has(`calib-${slug}`)) continue;
    const t1 = Date.now();
    const d = join(root, "cases", slug);
    mkdirSync(d, { recursive: true });
    const b = c.build();
    writeFileSync(join(d, "base.bin"), Y.encodeStateAsUpdate(b.base));
    writeFileSync(join(d, "prelude.bin"), frames(b.prelude));
    writeFileSync(join(d, "updates.bin"), frames(b.updates));
    writeJson(join(d, "meta.json"), { name: c.name, kind: c.kind, builder: c.builder });
    console.error(`calib ${slug}: updates [${b.updates.map((f) => f.length)}] ${Date.now() - t1} ms`);
  }
  // C3: v1 bytes, the v2 frame's JSON array length and structs of fragmentedTo(N).
  const sizes: { n: number; structs: number; v1_bytes: number; json_length: number }[] = [];
  for (const n of C3_SIZES) {
    const doc = fragmentedTo(n);
    const u = Y.encodeStateAsUpdate(doc);
    sizes.push({ n, structs: structCount(doc), v1_bytes: u.length, json_length: JSON.stringify(Array.from(u)).length });
    console.error(`C3 fragmentedTo(${n}): ${JSON.stringify(sizes[sizes.length - 1])}`);
  }
  const fits = sizes.filter((s) => s.json_length <= V2_CAP_BYTES);
  const v2max = fits.length ? fits[fits.length - 1] : undefined;
  writeJson(join(root, "sizes.json"), { cap_bytes: V2_CAP_BYTES, sizes, v2max: v2max ?? null });
  if (v2max) {
    const doc = fragmentedTo(v2max.n);
    const tab = tabOf(doc, KEYSTROKE_TAB);
    const text = tab.getText("content");
    const r = rng(99);
    const keys: Uint8Array[] = [];
    for (let k = 0; k < KEYSTROKES; k++) keys.push(...captured(tab, () => text.insert(Math.floor(r() * (text.length + 1)), "x")));
    writeDocDir(join(root, "v2max"), doc, { n: v2max.n, tab: KEYSTROKE_TAB });
    writeFileSync(join(root, "v2max", "typing.bin"), frames(keys));
    const t2 = Date.now();
    const hard = fragmentedTo(5 * v2max.structs);
    writeDocDir(join(root, "hard"), hard, { n: 5 * v2max.structs });
    console.error(`calib hard: ${structCount(hard)} structs, ${Date.now() - t2} ms`);
  }
  writeJson(join(root, "meta.json"), { generator: "apps/server/scripts/crdt-bench/fixtures.ts generateCalib", v2max: v2max ?? null });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const out = args.find((a) => !a.startsWith("--"));
  if (!out) throw new Error("usage: fixtures.ts <outdir> [--force] [--calib]");
  if (args.includes("--calib")) generateCalib(resolve(out), args.includes("--force"));
  else generate(resolve(out), args.includes("--force"));
}
