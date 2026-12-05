// Fixture discovery and selection. Fixtures live in bench/.fixtures/<name>/ with a
// bench-manifest.json (see bench/fixtures/generate.mjs); missing ones are generated.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { BENCH_DIR, log } from "./util.mjs";

export const FIXTURES_DIR = join(BENCH_DIR, ".fixtures");
export const ALL_KINDS = ["prose", "math", "tables", "images", "include", "template"];
export const ALL_SIZES = [10, 100, 300, 1000];
export const TEMPLATE_SLUGS = ["employee-handbook", "gst-tax-invoice", "mutual-nda"];

export function readFixture(dir) {
  const mf = join(dir, "bench-manifest.json");
  if (!existsSync(mf)) return null;
  const manifest = JSON.parse(readFileSync(mf, "utf8"));
  return { name: manifest.name, dir, manifest };
}

export function listFixtures(root = FIXTURES_DIR) {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => statSync(join(root, n)).isDirectory())
    .map((n) => readFixture(join(root, n)))
    .filter(Boolean);
}

/** The fixture names the flags ask for (whether or not they exist yet). */
export function wantedNames({ only, kinds, sizes }) {
  if (only?.length) return only;
  const names = [];
  for (const kind of kinds) {
    if (kind === "template") names.push(...TEMPLATE_SLUGS.map((s) => `template-${s}`));
    else for (const size of sizes) names.push(`${kind}-${size}`);
  }
  return names;
}

/** Generate the missing fixtures with bench/fixtures/generate.mjs (library call). */
export async function ensureFixtures(names, root = FIXTURES_DIR) {
  const have = new Set(listFixtures(root).map((f) => f.name));
  const missing = names.filter((n) => !have.has(n));
  if (missing.length) {
    const kinds = new Set();
    const sizes = new Set();
    for (const n of missing) {
      if (n.startsWith("template-")) kinds.add("template");
      else {
        const m = /^([a-z]+)-(\d+)$/.exec(n);
        if (!m) throw new Error(`unknown fixture name "${n}" (expected <kind>-<size> or template-<slug>)`);
        kinds.add(m[1]);
        sizes.add(Number(m[2]));
      }
    }
    log(`generating fixtures: ${missing.join(", ")}`);
    const gen = await import("../fixtures/generate.mjs");
    await gen.generateFixtures({
      out: root,
      kinds: [...kinds],
      sizes: sizes.size ? [...sizes] : undefined,
      log: (...a) => log("  [fixtures]", ...a),
    });
  }
  const byName = new Map(listFixtures(root).map((f) => [f.name, f]));
  const out = [];
  for (const n of names) {
    const f = byName.get(n);
    if (!f) throw new Error(`fixture "${n}" is missing after generation (looked in ${root})`);
    out.push(f);
  }
  return out;
}

/** Page count used for run planning: actualPages when known, else the target, else null. */
export function fixturePages(f) {
  return f.manifest.actualPages ?? f.manifest.targetPages ?? null;
}

/** Default number of runs: <=100 pages: 5, ~300: 3, ~1000: 2, templates: 5. */
export function defaultRuns(f) {
  if (f.manifest.kind === "template") return 5;
  const pages = f.manifest.targetPages ?? fixturePages(f) ?? 10;
  if (pages <= 100) return 5;
  if (pages <= 300) return 3;
  return 2;
}

/** Which runs (1-based) include the scroll scenario: 1000 pages: run 1; 300: runs 1-2; else all. */
export function scrollRunsFor(f) {
  const pages = f.manifest.targetPages ?? fixturePages(f) ?? 10;
  if (pages >= 1000) return 1;
  if (pages >= 300) return 2;
  return Infinity;
}
