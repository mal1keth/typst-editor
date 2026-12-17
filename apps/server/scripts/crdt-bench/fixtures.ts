// Fixture generator for the CRDT bench (contract: .swarm/specs/CB-shared.md).
// Usage: node --import tsx fixtures.ts <outdir> [--force]
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as Y from "yjs";
import {
  captured,
  deleteSplits,
  fragmentedTo,
  inFrameDeleteSplits,
  mergeBack,
  mergePairs,
  oneRangeMerges,
  prose,
  rng,
  structCount,
  tabOf,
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const out = args.find((a) => !a.startsWith("--"));
  if (!out) throw new Error("usage: fixtures.ts <outdir> [--force]");
  generate(resolve(out), args.includes("--force"));
}
