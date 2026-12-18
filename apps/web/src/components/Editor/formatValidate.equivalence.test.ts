import { EditorSelection, EditorState } from "@codemirror/state";
import { expect, it, vi } from "vitest";
import { typstLanguage } from "./editorTheme";
import * as commands from "./formatCommands";
import type * as Validate from "./formatValidate";
import type { EditInfo, Validation } from "./formatValidate";
import { parseTypst } from "./typstSyntax";
import type { TNode } from "./typstSyntax";

/**
 * D-055: the sliced validator (validateEdit) and the whole-document validator
 * (validateEditFull) must decide identically on every candidate the commands
 * produce for the D-043 and render fuzz generators' documents and selections,
 * and slicing must bound the validator's time per bold click on a 550,000-character
 * document (D-056: the time inside validateEdit; whole-click times are printed only).
 *
 * The commands' calls to validateEdit go through a wrapper that runs both
 * validators (or only one, for the timing test) and records every difference.
 */

type Mode = "compare" | "sliced" | "full";
interface Difference {
  before: string;
  after: string;
  info: EditInfo;
  full: Validation;
  sliced: Validation;
  region: { from: number; to: number } | null;
}
const h = vi.hoisted(() => ({
  mode: "compare" as Mode,
  candidates: 0,
  sliced: 0,
  reasonDiffs: [] as string[],
  validatorMs: 0,
  differences: [] as Difference[],
}));

vi.mock("./formatValidate", async (importOriginal) => {
  const actual = await importOriginal<typeof Validate>();
  const validateEdit = (before: string, after: string, info: EditInfo): Validation => {
    if (h.mode !== "compare") {
      const t0 = performance.now();
      const v = h.mode === "sliced" ? actual.validateEdit(before, after, info) : actual.validateEditFull(before, after, info);
      h.validatorMs += performance.now() - t0;
      return v;
    }
    const full = actual.validateEditFull(before, after, info);
    const sliced = actual.validateEdit(before, after, info);
    const region = actual.sliceRegion(before, after, info);
    h.candidates++;
    if (region) h.sliced++;
    if (full.ok !== sliced.ok) h.differences.push({ before, after, info, full, sliced, region });
    else if (!full.ok && !sliced.ok && full.reason !== sliced.reason) h.reasonDiffs.push(`${full.reason} | ${sliced.reason}`);
    return full;
  };
  return { ...actual, validateEdit };
});

// ------------------------------------------------------------------ random

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261218);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const int = (n: number): number => Math.floor(rand() * n);
const chance = (p: number): boolean => rand() < p;

interface Sel {
  anchor: number;
  head: number;
}
interface Cmd {
  name: string;
  run: (s: EditorState) => unknown;
}
const anyCmds = commands as unknown as Record<string, (...a: unknown[]) => unknown>;
const call =
  (name: string, ...args: unknown[]) =>
  (s: EditorState): unknown =>
    anyCmds[name]!(s, ...args);

// ------------------------------------------- D-043 generator (formatCommands.fuzz.test.ts)

const FRAGMENTS = [
  "hello", "world", "typst", "editor", "alpha", "beta",
  "नमस्ते", "किताब", "हिन्दी", "भाषा",
  "foo_bar", "snake_case_word", "my_var_2",
  "/", ".", ",", ";", ":", "-", "—", "…", "%", "।",
  "https://x.example/a_b",
  "usr/bin", "config.yaml", "init()", "item[0]",
  "*b*", "_e_", "$x$", "`c`", "#strong[s]", "#emph[e];",
];
const PREFIXES = ["", "", "", "- ", "+ ", "= "];

function genDoc43(): string {
  const lines = 1 + int(4);
  const out: string[] = [];
  for (let l = 0; l < lines; l++) {
    const n = 1 + int(6);
    const parts: string[] = [];
    for (let i = 0; i < n; i++) parts.push(pick(FRAGMENTS));
    out.push(pick(PREFIXES) + parts.join(rand() < 0.8 ? " " : ""));
  }
  return out.join("\n");
}

function isSurrogateSplit(doc: string, pos: number): boolean {
  if (pos <= 0 || pos >= doc.length) return false;
  const a = doc.charCodeAt(pos - 1);
  const b = doc.charCodeAt(pos);
  return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;
}

function genSelection43(doc: string): Sel {
  const pos = (): number => {
    for (;;) {
      const p = int(doc.length + 1);
      if (!isSurrogateSplit(doc, p)) return p;
    }
  };
  if (rand() < 0.4) {
    const p = pos();
    return { anchor: p, head: p };
  }
  const a = pos();
  const b = pos();
  return rand() < 0.5 ? { anchor: Math.min(a, b), head: Math.max(a, b) } : { anchor: Math.max(a, b), head: Math.min(a, b) };
}

function genCommand43(): Cmd {
  const simple = ["bold", "italic", "underline", "strike", "highlight", "superscript", "subscript", "smallCaps", "math"];
  const kinds = [...simple, "toggleMarkup", "toggleFunction", "setTextColour", "setHeading", "toggleList", "toggleRaw", "insertReference"];
  const kind = pick(kinds);
  switch (kind) {
    case "toggleMarkup": {
      const m = pick(["*", "_", "$"]);
      return { name: `toggleMarkup(${JSON.stringify(m)})`, run: call("toggleMarkup", m, m) };
    }
    case "toggleFunction": {
      const f = pick(["underline", "strike", "highlight", "super", "sub", "smallcaps"]);
      return { name: `toggleFunction(${JSON.stringify(f)})`, run: call("toggleFunction", f) };
    }
    case "setTextColour": {
      const c = pick(commands.TYPST_COLOURS);
      return { name: `setTextColour(${c})`, run: call("setTextColour", c) };
    }
    case "setHeading": {
      const l = pick([0, 1, 2, 3]);
      return { name: `setHeading(${l})`, run: call("setHeading", l) };
    }
    case "toggleList": {
      const m = pick(["-", "+"]);
      return { name: `toggleList(${JSON.stringify(m)})`, run: call("toggleList", m) };
    }
    case "insertReference": {
      const label = pick(["box", "box", null]);
      return { name: `insertReference(${JSON.stringify(label)})`, run: call("insertReference", label) };
    }
    default:
      return { name: kind, run: call(kind) };
  }
}

// ------------------------------------- render generator (formatCommands.render.fuzz.test.ts)

const PLAIN_WORDS = ["hello", "world", "typst", "editor", "alpha", "beta", "the", "a", "sat", "on", "mat", "dog", "नमस्ते", "किताब", "हिन्दी", "भाषा", "don't", "O'Brien"];
const PLAIN_PUNCT = [".", ",", ";", ":", "!", "?", "'", "-", "।"];
const WORDS = [...PLAIN_WORDS, "cat", "cat", "foo_bar", "snake_case_word", "my_var_2", "Ananya's"];
const EXTRA = [
  "/", ".", ",", ";", ":", "-", "—", "…", "%", "।",
  "https://x.example/a_b", "usr/bin", "config.yaml", "init()", "item[0]",
  "*b*", "_e_", "_some cat_", "$x$", "$x^2$", "`c`", "`int x`", "#strong[s]", "#emph[e];", "\\$5", "\\*",
];

function plainProse(): string {
  const n = 3 + int(10);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    let w = pick(PLAIN_WORDS);
    if (chance(0.25)) w += pick(PLAIN_PUNCT.filter((p) => p !== "-"));
    out.push(w);
    if (i < n - 1 && chance(0.08)) out.push("-");
  }
  return out.join(" ");
}

interface DocContext {
  refs: string[];
  hasLet: boolean;
}

function sentence(ctx: DocContext): string {
  const n = 2 + int(7);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = rand();
    if (r < 0.62) out.push(pick(WORDS) + (chance(0.15) ? pick([".", ",", ";", ":", "!", "?"]) : ""));
    else if (r < 0.9) out.push(pick(EXTRA));
    else if (r < 0.96 && ctx.refs.length > 0) out.push(`@${pick(ctx.refs)}`);
    else if (ctx.hasLet) out.push("#name");
    else out.push(pick(WORDS));
  }
  while (/^([-+]|=|\d+\.)(\s|$)/.test(out[0]!) || out[0] === "/") out[0] = pick(PLAIN_WORDS);
  return out.join(" ");
}

interface Generated {
  doc: string;
  plain: boolean;
  labels: string[];
}

function listText(ctx: DocContext, enumList: boolean): string {
  const items: string[] = [];
  let depth = 0;
  const nItems = 1 + int(4);
  for (let k = 0; k < nItems; k++) {
    depth = k === 0 ? 0 : Math.min(2, Math.max(0, depth + pick([-1, 0, 0, 1])));
    const marker = enumList ? (chance(0.15) ? `${k + 1}.` : "+") : chance(0.85) ? "-" : "+";
    items.push(`${"  ".repeat(depth)}${marker} ${sentence(ctx)}`);
  }
  return items.join("\n");
}

function innerBlocks(ctx: DocContext, depth: number): string {
  const n = 2 + int(3);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = rand();
    if (r < 0.3) parts.push(listText(ctx, false));
    else if (r < 0.5) parts.push(listText(ctx, true));
    else if (r < 0.72) parts.push(`${"=".repeat(1 + int(3))} ${sentence(ctx)}`);
    else if (r < 0.85 && depth < 2) parts.push(contentBlock(ctx, depth + 1, true));
    else parts.push(sentence(ctx));
    if (i < n - 1) parts.push(chance(0.6) ? "\n\n" : "\n");
  }
  return parts.join("");
}

function contentBlock(ctx: DocContext, depth: number, scopedOnly = false): string {
  const r = rand();
  if (scopedOnly || r < 0.45) {
    const head: string[] = [];
    if (chance(0.4)) head.push("#set text(size: 9pt)");
    if (chance(0.15)) head.push("#show emph: strong");
    return `#[\n${[...head, innerBlocks(ctx, depth)].join("\n")}\n]`;
  }
  if (r < 0.65) return `#text(fill: red)[\n${listText(ctx, chance(0.3))}\n]`;
  if (r < 0.85) return `${sentence(ctx)} #box[${pick(PLAIN_WORDS)} ${pick(WORDS)}] ${sentence(ctx)}`;
  return `#[\n#[\n${innerBlocks(ctx, depth + 2)}\n]\n]`;
}

function genStructured(): Generated {
  const numbering = chance(0.4);
  type Plan = { kind: "p" | "h" | "list" | "cb" | "raw" | "fig" | "rule"; label?: string; rule?: string };
  const plan: Plan[] = [];
  const nBlocks = 2 + int(5);
  let labelN = 0;
  for (let i = 0; i < nBlocks; i++) {
    const r = rand();
    if (r < 0.3) plan.push({ kind: "p" });
    else if (r < 0.47) plan.push({ kind: "h", label: chance(0.6) ? `h${++labelN}` : undefined });
    else if (r < 0.67) plan.push({ kind: "list" });
    else if (r < 0.87) plan.push({ kind: "cb" });
    else if (r < 0.92) plan.push({ kind: "raw" });
    else plan.push({ kind: "fig", label: `fig${++labelN}` });
  }
  const rules: string[] = [];
  if (numbering) rules.push('#set heading(numbering: "1.")');
  if (chance(0.4)) rules.push('#show "cat": "dog"');
  if (chance(0.25)) rules.push("#show emph: strong");
  if (chance(0.1)) rules.push("#show strong: set text(fill: blue)");
  const hasLet = chance(0.25);
  if (hasLet) rules.push("#let name = [Ann]");
  for (const rule of rules) {
    const at = rule.startsWith("#let") || rule.startsWith("#set heading") ? 0 : chance(0.5) ? 0 : int(plan.length + 1);
    plan.splice(at, 0, { kind: "rule", rule });
  }
  const labels = plan.filter((b) => b.label && (b.kind === "fig" || numbering)).map((b) => b.label!);
  const ctx: DocContext = { refs: labels, hasLet };
  const parts: string[] = [];
  for (let i = 0; i < plan.length; i++) {
    const b = plan[i]!;
    let text: string;
    switch (b.kind) {
      case "rule":
        text = b.rule!;
        break;
      case "p":
        text = chance(0.3) ? `${sentence(ctx)}\n${sentence(ctx)}` : sentence(ctx);
        break;
      case "h":
        text = `${"=".repeat(1 + int(3))} ${sentence(ctx)}${b.label ? ` <${b.label}>` : ""}`;
        break;
      case "raw":
        text = "```\nlet x = 1\n```";
        break;
      case "fig":
        text = `#figure([Box], caption: [A box]) <${b.label}>`;
        break;
      case "list":
        text = listText(ctx, chance(0.4));
        break;
      case "cb":
        text = contentBlock(ctx, 0);
        break;
    }
    parts.push(text);
    if (i < plan.length - 1) parts.push(chance(0.75) ? "\n\n" : "\n");
  }
  return { doc: parts.join(""), plain: false, labels };
}

function genDocRender(): Generated {
  if (chance(0.3)) return { doc: plainProse(), plain: true, labels: [] };
  return genStructured();
}

interface Line {
  from: number;
  to: number;
  text: string;
}
function linesOf(doc: string): Line[] {
  const out: Line[] = [];
  let from = 0;
  for (const text of doc.split("\n")) {
    out.push({ from, to: from + text.length, text });
    from += text.length + 1;
  }
  return out;
}
const isBlank = (l: Line): boolean => l.text.trim() === "";
const isItemOrHeading = (l: Line): boolean => /^\s*([-+]|=+|\d+\.)\s/.test(l.text);
const between = (a: number, b: number): number => a + int(b - a + 1);
function sel(a: number, b: number): Sel {
  return chance(0.15) ? { anchor: b, head: a } : { anchor: a, head: b };
}

function contentBlocks(doc: string): TNode[] {
  const out: TNode[] = [];
  const rec = (n: TNode) => {
    if (n.kind === "ContentBlock") out.push(n);
    for (const c of n.children) rec(c);
  };
  rec(parseTypst(doc));
  return out;
}

function genContentBlockSelection(doc: string, lines: Line[]): Sel | null {
  const cbs = contentBlocks(doc);
  const inside = (cb: TNode) => lines.filter((l) => l.from > cb.from && l.to < cb.to && !isBlank(l));
  const withLines = cbs.filter((cb) => inside(cb).length > 0);
  if (withLines.length === 0) return null;
  const cb = pick(withLines);
  const ls = inside(cb);
  const items = ls.filter(isItemOrHeading);
  if (items.length >= 2 && chance(0.5)) {
    const i = int(items.length - 1);
    const j = i + 1 + int(items.length - 1 - i);
    return sel(between(items[i]!.from, items[i]!.to), between(items[j]!.from, items[j]!.to));
  }
  const l = items.length > 0 && chance(0.7) ? pick(items) : pick(ls);
  if (chance(0.3)) return sel(l.from, Math.min(doc.length, l.to + 1));
  const p = between(l.from, l.to);
  return sel(p, p);
}

function genSelectionRender(g: Generated): Sel {
  const doc = g.doc;
  const lines = linesOf(doc);
  const nonBlank = lines.filter((l) => !isBlank(l));
  const randomPos = (): number => int(doc.length + 1);
  if (g.plain) {
    const r = rand();
    if (r < 0.4) {
      const p = randomPos();
      return sel(p, p);
    }
    if (r < 0.75) {
      const a = randomPos();
      const b = randomPos();
      return sel(Math.min(a, b), Math.max(a, b));
    }
    if (r < 0.85) return sel(0, doc.length);
    const words = [...doc.matchAll(/[^\s]+/g)];
    const w = pick(words);
    return sel(w.index, w.index + w[0].length);
  }
  if (chance(0.3)) {
    const s = genContentBlockSelection(doc, lines);
    if (s) return s;
  }
  const r = rand();
  if (r < 0.15) {
    const l = pick(nonBlank);
    return sel(l.from, Math.min(doc.length, l.to + 1));
  }
  if (r < 0.25) {
    const idx = lines.indexOf(pick(nonBlank));
    let a = idx;
    let b = idx;
    while (a > 0 && !isBlank(lines[a - 1]!)) a--;
    while (b < lines.length - 1 && !isBlank(lines[b + 1]!)) b++;
    const end = chance(0.3) ? Math.min(doc.length, lines[b]!.to + 1) : lines[b]!.to;
    return sel(lines[a]!.from, end);
  }
  if (r < 0.4) {
    const idx = lines.map((l, i) => (isItemOrHeading(l) && lines.slice(i + 1).some(isItemOrHeading) ? i : -1)).filter((i) => i >= 0);
    if (idx.length > 0) {
      const i = pick(idx);
      const j = lines.findIndex((l, k) => k > i && isItemOrHeading(l));
      return sel(between(lines[i]!.from, lines[i]!.to), between(lines[j]!.from, lines[j]!.to));
    }
  }
  if (r < 0.5) {
    const labels = [...doc.matchAll(/ ?<[\w\-.:]+>/g)];
    if (labels.length > 0) {
      const m = pick(labels);
      const lStart = m.index;
      const lEnd = m.index + m[0].length;
      const line = lines.find((l) => l.from <= lStart && lStart <= l.to)!;
      const textStart = line.from + (/^\s*(=+|[-+]|\d+\.)?\s*/.exec(line.text)?.[0].length ?? 0);
      const s = rand();
      if (s < 0.4) return sel(textStart, lEnd);
      if (s < 0.6) return sel(lStart + (m[0][0] === " " ? 1 : 0), lEnd);
      return sel(between(textStart, lStart), between(lStart, lEnd));
    }
  }
  if (r < 0.58) {
    const blanks = lines.filter(isBlank);
    if (blanks.length > 0) {
      const l = pick(blanks);
      if (chance(0.5)) return sel(l.from, l.from);
      const next = lines.find((x) => x.from > l.from && !isBlank(x));
      return sel(l.from, next ? between(next.from, next.to) : l.to);
    }
  }
  if (r < 0.78) {
    const p = randomPos();
    return sel(p, p);
  }
  const a = randomPos();
  const b = randomPos();
  return sel(Math.min(a, b), Math.max(a, b));
}

const FORMAT = ["bold", "italic", "underline", "strike", "highlight", "superscript", "subscript", "smallCaps"];
const ALL_RENDER = [...FORMAT, "setTextColour", "math", "toggleRaw", "insertReference", "setHeading", "toggleList"];

function genCommandRender(g: Generated): Cmd {
  const base = pick(ALL_RENDER);
  if (FORMAT.includes(base)) return { name: base, run: call(base) };
  switch (base) {
    case "setTextColour": {
      const c = pick(commands.TYPST_COLOURS);
      return { name: `setTextColour(${c})`, run: call(base, c) };
    }
    case "math":
    case "toggleRaw":
      return { name: base, run: call(base) };
    case "insertReference": {
      const label = g.labels.length > 0 && chance(0.8) ? pick(g.labels) : null;
      return { name: `insertReference(${JSON.stringify(label)})`, run: call(base, label) };
    }
    case "setHeading": {
      const l = pick([0, 1, 2, 3]);
      return { name: `setHeading(${l})`, run: call(base, l) };
    }
    default: {
      const m = pick(["-", "+"]);
      return { name: `toggleList(${JSON.stringify(m)})`, run: call(base, m) };
    }
  }
}

// ----------------------------------------------------------------- driver

interface NodeFs {
  readFileSync(file: URL, encoding: "utf8"): string;
}
async function readFixture(): Promise<string> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as NodeFs;
  return fs.readFileSync(new URL("./__fixtures__/realistic-report.typ", import.meta.url), "utf8");
}

function isSpec(r: unknown): r is Parameters<EditorState["update"]>[0] {
  return typeof r === "object" && r !== null && (r as { refused?: unknown }).refused !== true;
}

/** Runs one command; on a spec, returns the document after it (for chained clicks). */
function click(doc: string, s: Sel, cmd: Cmd, errors: string[]): string | null {
  const state = EditorState.create({ doc, selection: EditorSelection.single(s.anchor, s.head) });
  let result: unknown;
  try {
    result = cmd.run(state);
  } catch (e) {
    errors.push(`${cmd.name} at ${s.anchor}..${s.head} threw ${String(e)} on ${JSON.stringify(doc)}`);
    return null;
  }
  if (!isSpec(result)) return null;
  return state.update(result).state.doc.toString();
}

const COMMANDS_PER_GENERATOR = 4000;
const MIN_CANDIDATES = 5000;

function describe(d: Difference): string {
  return [
    `document: ${JSON.stringify(d.before)}`,
    `after:    ${JSON.stringify(d.after)}`,
    `edit:     ${JSON.stringify(d.info)}`,
    `region:   ${JSON.stringify(d.region)}`,
    `whole-document: ${JSON.stringify(d.full)}`,
    `sliced:         ${JSON.stringify(d.sliced)}`,
  ].join("\n  ");
}

it(
  "equivalence: the sliced and whole-document validators decide identically (D-055)",
  async () => {
    h.mode = "compare";
    const errors: string[] = [];

    // D-043 generator: documents are lines without blank lines, so several are
    // also joined into one with parbreaks, where slicing applies.
    for (let n = 0; n < COMMANDS_PER_GENERATOR; ) {
      const pieces = chance(0.3) ? 1 : 2 + int(4);
      let doc = Array.from({ length: pieces }, genDoc43).join(chance(0.8) ? "\n\n" : "\n\n\n");
      for (let k = 0; k < 4 && n < COMMANDS_PER_GENERATOR; k++, n++) {
        const cmd = genCommand43();
        const caseDoc = cmd.name.startsWith("insertReference") ? `${doc}\n\n#figure(rect(), caption: [A box]) <box>\n` : doc;
        const next = click(caseDoc, genSelection43(doc), cmd, errors);
        if (next !== null && caseDoc === doc && chance(0.5)) doc = next;
      }
    }
    const after43 = h.candidates;

    // Render generator: structured documents with parbreaks and content blocks.
    for (let n = 0; n < COMMANDS_PER_GENERATOR; ) {
      let g = genDocRender();
      if (chance(0.3)) {
        const g2 = genDocRender();
        g = { doc: `${g.doc}\n\n${g2.doc}`, plain: false, labels: [...g.labels, ...g2.labels] };
      }
      for (let k = 0; k < 5 && n < COMMANDS_PER_GENERATOR; k++, n++) {
        const next = click(g.doc, genSelectionRender(g), genCommandRender(g), errors);
        if (next !== null && chance(0.4)) g = { ...g, doc: next };
      }
    }
    const afterRender = h.candidates;

    // The realistic report: every double-clicked word, as in the render fuzz's metric.
    const report = await readFixture();
    const state0 = EditorState.create({ doc: report, extensions: [typstLanguage()] });
    const seen = new Set<number>();
    const words: Sel[] = [];
    for (let p = 0; p < report.length; p++) {
      const w = state0.wordAt(p);
      if (!w || seen.has(w.from)) continue;
      seen.add(w.from);
      words.push({ anchor: w.from, head: w.to });
    }
    for (const name of ["bold", "italic", "underline", "setHeading"]) {
      const cmd: Cmd = name === "setHeading" ? { name, run: call(name, 2) } : { name, run: call(name) };
      for (const w of words) click(report, w, cmd, errors);
    }

    console.log(
      `equivalence: ${h.candidates} candidates compared (D-043 generator ${after43}, render generator ${afterRender - after43}, ` +
        `realistic report ${h.candidates - afterRender}); ${h.sliced} parsed as a slice; ` +
        `${h.differences.length} decision differences; ${h.reasonDiffs.length} refusals with a different reason`,
    );
    // Reasons may differ (the first syntax error of a slice is not the document's first); decisions may not.
    if (h.reasonDiffs.length > 0) console.log(`different reasons (whole | sliced), first 5:\n${h.reasonDiffs.slice(0, 5).join("\n")}`);
    if (h.differences.length > 0) {
      const shown = h.differences.slice(0, 10).map(describe).join("\n");
      throw new Error(`${h.differences.length} of ${h.candidates} candidates decided differently. First ${Math.min(10, h.differences.length)}:\n${shown}`);
    }
    expect(errors).toEqual([]);
    expect(h.candidates).toBeGreaterThanOrEqual(MIN_CANDIDATES);
    expect(h.differences).toHaveLength(0);
  },
  300_000,
);

// ------------------------------------------------------------------ timing

const TIMING_LENGTH = 550_000;
const CLICKS = 20;
const BOUND_MS = 50;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

it(
  "timing: a bold click on one word of a 550,000-character document (D-055)",
  async () => {
    const report = await readFixture();
    let doc = report;
    while (doc.length < TIMING_LENGTH) doc += `\n\n${report}`;
    const word = "revenue";
    const at = doc.indexOf(word, doc.length >> 1);
    expect(at).toBeGreaterThan(0);
    const time = (mode: Mode): { median: number; validator: number; result: string } => {
      h.mode = mode;
      const times: number[] = [];
      const validator: number[] = [];
      let result = "";
      // One warm-up click, then the measured ones.
      for (let i = 0; i <= CLICKS; i++) {
        const state = EditorState.create({ doc, selection: EditorSelection.single(at, at + word.length) });
        h.validatorMs = 0;
        const t0 = performance.now();
        const r = commands.bold(state);
        const t = performance.now() - t0;
        if (i > 0) {
          times.push(t);
          validator.push(h.validatorMs);
        }
        result = JSON.stringify(r);
      }
      return { median: median(times), validator: median(validator), result };
    };
    const full = time("full");
    const sliced = time("sliced");
    h.mode = "compare";
    // D-056: the bound applies to the time inside validateEdit per click; whole clicks are printed, not asserted.
    const bound = Math.max(BOUND_MS, 0.25 * full.validator);
    console.log(
      `timing: bold on one word of a ${doc.length}-character document, median of ${CLICKS} clicks: ` +
        `whole-document ${full.median.toFixed(1)} ms, sliced ${sliced.median.toFixed(1)} ms; ` +
        `of which the validator: whole-document ${full.validator.toFixed(1)} ms, sliced ${sliced.validator.toFixed(1)} ms (bound ${bound.toFixed(1)} ms)`,
    );
    expect(sliced.result).toBe(full.result);
    expect(sliced.result).toContain('"changes"');
    expect(sliced.validator).toBeLessThan(bound);
  },
  300_000,
);
