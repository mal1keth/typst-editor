#!/usr/bin/env node
// Before/after comparison of two benchmark runs.
//
//   node bench/compare.mjs <beforeDir> <afterDir> [--out FILE] [--only a,b]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { summarize } from "./summarize.mjs";

// Same rules as the helpers in summarize.mjs (private there).
const ms = (v) => (v == null || Number.isNaN(v) ? "-" : Math.abs(v) >= 100 ? Math.round(v).toLocaleString("en-US") : Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1));
const mb = (v) => (v == null ? "-" : v >= 2 ** 20 ? `${(v / 2 ** 20).toFixed(1)} MB` : v >= 1024 ? `${(v / 1024).toFixed(0)} KB` : `${v} B`);
const count = (v) => (v == null || Number.isNaN(v) ? "-" : String(Math.round(v * 10) / 10));
const share = (v) => (v == null || Number.isNaN(v) ? "-" : `${(v * 100).toFixed(1)}%`);
const FMT = { ms, "ms-p95": ms, count, bytes: mb, share };

const USAGE = "usage: node bench/compare.mjs <beforeDir> <afterDir> [--out FILE] [--only a,b]";

export const METRICS = [
  { label: "first page warm p50", path: "load.ttfpWarm", kind: "ms" },
  { label: "first compile p50", path: "load.firstCompile", kind: "ms" },
  { label: "load wait to compile", path: "load.phasesMedian.toCompileStart", kind: "ms" },
  { label: "load compiler init", path: "load.phasesMedian.compilerInit", kind: "ms" },
  { label: "load page sizes", path: "load.phasesMedian.pagesInfo", kind: "ms" },
  { label: "load draw page 1", path: "load.phasesMedian.renderPage", kind: "ms" },
  { label: "edit start p50", path: "edit.start", kind: "ms" },
  { label: "edit start p95", path: "edit.start", kind: "ms-p95" },
  { label: "edit end p50", path: "edit.end", kind: "ms" },
  { label: "burst p50", path: "edit.burst", kind: "ms" },
  { label: "key->compile start", path: "edit.keyToCompileStart", kind: "ms" },
  { label: "typing wait", path: "edit.typingWait", kind: "ms" },
  { label: "worker compile", path: "edit.workerCompile", kind: "ms" },
  { label: "page sizes", path: "edit.pagesInfo", kind: "ms" },
  { label: "draw", path: "edit.renderPage", kind: "ms" },
  { label: "burst compiles", path: "edit.burstCompiles", kind: "count" },
  { label: "burst stale skips", path: "edit.burstStaleSkips", kind: "count" },
  { label: "Yjs bytes/key", path: "edit.yjsSendBytes", kind: "bytes" },
  { label: "Yjs ms/key", path: "edit.yjsSendMs", kind: "ms" },
  { label: "scroll frame p95", path: "scroll.rafP95", kind: "ms" },
  { label: "scroll blank share", path: "scroll.blankFraction", kind: "share" },
  { label: "never drawn / passed", path: ["scroll.neverDrawn", "scroll.pagesVisited"], kind: "pair" },
  { label: "wheel ack p50", path: "scroll.wheelAckP50", kind: "ms" },
  { label: "jump p50", path: "scroll.jumps", kind: "ms" },
  { label: "renderer RSS at load", path: "memory.load.rendererRss", kind: "bytes" },
  { label: "checks", path: "checks", kind: "text" },
];

function extract(fixture, path, kind) {
  let v = fixture;
  for (const k of path.split(".")) v = v == null || typeof v !== "object" ? undefined : v[k];
  if (v && typeof v === "object" && "median" in v) v = kind === "ms-p95" ? v.p95 : v.median;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function checksText(fixture) {
  const c = fixture?.checks;
  if (c == null) return null;
  if (typeof c === "string") return c;
  if (typeof c === "object") return Object.entries(c).map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(", ") || null;
  return String(c);
}

const change = (kind, delta, pct) => {
  if (delta == null) return "-";
  const fmt = FMT[kind] ?? ms;
  const sign = delta >= 0 ? "+" : "-";
  return `${sign}${fmt(Math.abs(delta))}${pct == null ? "" : ` (${sign}${Math.round(Math.abs(pct))}%)`}`;
};

const gitOf = (s) => {
  const g = s?.config?.git;
  const v = typeof g === "string" ? g : g?.commit ?? g?.sha;
  return v ? String(v).slice(0, 10) : "-";
};

export function compareSummaries(before, after, { only } = {}) {
  const filter = only && only.length ? new Set(only) : null;
  const rows = [];
  const md = ["# Bench comparison", ""];
  const head = (name, s) => `${name}: ${s?.source ?? "?"} (${s?.startedAt ?? "?"}, ${gitOf(s)})`;
  md.push(head("before", before), head("after", after), "");
  for (const [name, a] of Object.entries(after?.fixtures ?? {})) {
    const b = before?.fixtures?.[name];
    if (!b || (filter && !filter.has(name))) continue;
    const lines = [];
    for (const m of METRICS) {
      if (m.kind === "text") {
        const tb = checksText(b), ta = checksText(a);
        if (tb == null && ta == null) continue;
        rows.push({ fixture: name, metric: m.label, before: tb, after: ta, delta: null, pct: null });
        lines.push(`| ${m.label} | ${tb ?? "-"} | ${ta ?? "-"} | - |`);
      } else if (m.kind === "pair") {
        const [p1, p2] = m.path;
        const vb = [extract(b, p1, "count"), extract(b, p2, "count")];
        const va = [extract(a, p1, "count"), extract(a, p2, "count")];
        if (vb.every((x) => x == null) && va.every((x) => x == null)) continue;
        const f = (v) => `${count(v[0])} / ${count(v[1])}`;
        rows.push({ fixture: name, metric: m.label, before: vb, after: va, delta: null, pct: null });
        lines.push(`| ${m.label} | ${f(vb)} | ${f(va)} | - |`);
      } else {
        const vb = extract(b, m.path, m.kind), va = extract(a, m.path, m.kind);
        if (vb == null && va == null) continue;
        const delta = vb == null || va == null ? null : va - vb;
        const pct = delta == null || vb === 0 ? null : (delta / vb) * 100;
        rows.push({ fixture: name, metric: m.label, before: vb, after: va, delta, pct });
        const fmt = FMT[m.kind];
        lines.push(`| ${m.label} | ${fmt(vb)} | ${fmt(va)} | ${change(m.kind, delta, pct)} |`);
      }
    }
    md.push(`## ${name} (${a.pages ?? b.pages ?? "?"} pages)`, "", "| metric | before | after | change |", "|---|---:|---:|---:|", ...lines, "");
  }
  return { markdown: md.join("\n"), rows };
}

function loadSummary(dir) {
  const d = resolve(dir);
  const sp = join(d, "summary.json");
  if (existsSync(sp)) return JSON.parse(readFileSync(sp, "utf8"));
  if (existsSync(join(d, "results.json"))) {
    summarize(d);
    return JSON.parse(readFileSync(sp, "utf8"));
  }
  console.error(`no summary.json or results.json in ${d}`);
  process.exit(2);
}

function main(argv) {
  const pos = [];
  let out = null, only = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out = argv[++i];
    else if (a === "--only") only = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith("--")) { console.error(`unknown flag ${a}\n${USAGE}`); process.exit(2); }
    else pos.push(a);
  }
  if (pos.length !== 2 || (argv.includes("--out") && !out)) { console.error(USAGE); process.exit(2); }
  const before = loadSummary(pos[0]);
  const after = loadSummary(pos[1]);
  before.source ??= resolve(pos[0]);
  after.source ??= resolve(pos[1]);
  const { markdown } = compareSummaries({ ...before, source: pos[0] }, { ...after, source: pos[1] }, { only });
  if (out) writeFileSync(out, markdown + "\n");
  process.stdout.write(markdown + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
