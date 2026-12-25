import type { EditorState } from "@codemirror/state";
import * as commands from "@/components/Editor/formatCommands";
import { leaves, parseTypst } from "@/components/Editor/typstSyntax";
import type { TNode } from "@/components/Editor/typstSyntax";

// Seeded random documents, selections and commands for the format fuzz tests.
// Vitest gives every test file its own copy of this module, so a file seeds it
// once and gets the same sequence in every run.

let state = 0;
export function seed(n: number): void {
  state = n >>> 0;
}
/** mulberry32 */
function rand(): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
export const int = (n: number): number => Math.floor(rand() * n);
export const chance = (p: number): boolean => rand() < p;

// ----------------------------------------------------------------- commands

export interface Cmd {
  /** The call, for messages: `setHeading(2)`. */
  name: string;
  /** The exported command's name. */
  base: string;
  run: (s: EditorState) => unknown;
}
export function command(base: string, ...args: unknown[]): Cmd {
  const fn = (commands as unknown as Record<string, (...a: unknown[]) => unknown>)[base];
  const name = args.length > 0 ? `${base}(${args.map((a) => JSON.stringify(a)).join(", ")})` : base;
  return { name, base, run: (s) => fn(s, ...args) };
}

const FORMATS = ["bold", "italic", "underline", "strike", "highlight", "superscript", "subscript", "smallCaps"];
export const LINE = ["setHeading", "toggleList"];
export const ALL_COMMANDS = [...FORMATS, "setTextColour", "setFont", "math", "toggleRaw", "insertReference", ...LINE];

/** `base` with random arguments; `labels` are the ones insertReference may name. */
function withArguments(base: string, labels: () => string | null): Cmd {
  switch (base) {
    case "toggleMarkup": {
      const m = pick(["*", "_", "$"]);
      return command(base, m, m);
    }
    case "toggleFunction":
      return command(base, pick(["underline", "strike", "highlight", "super", "sub", "smallcaps"]));
    case "setTextColour":
      return command(base, pick(commands.TYPST_COLOURS));
    case "setFont":
      return command(base, "Noto Sans");
    case "setHeading":
      return command(base, pick([0, 1, 2, 3, 4, 5, 6]));
    case "toggleList":
      return command(base, pick(["-", "+"]));
    case "insertReference":
      return command(base, labels());
    default:
      return command(base);
  }
}

// --------------------------- short lines (D-043, formatCommands.fuzz.test.ts)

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

/** One to four short lines, some with a list or heading marker. */
export function lineDoc(): string {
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

export function lineSelection(doc: string): Pick<Sel, "anchor" | "head"> {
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

const LINE_COMMANDS = [...FORMATS, "math", "toggleMarkup", "toggleFunction", "setTextColour", "setFont", "setHeading", "toggleList", "toggleRaw", "insertReference"];
/** insertReference needs a figure labelled `<box>` in the document. */
export const lineCommand = (): Cmd => withArguments(pick(LINE_COMMANDS), () => pick(["box", "box", null]));

// ---- structured documents (D-049, formatCommands.render.fuzz.test.ts)

const PLAIN_WORDS = ["hello", "world", "typst", "editor", "alpha", "beta", "the", "a", "sat", "on", "mat", "dog", "नमस्ते", "किताब", "हिन्दी", "भाषा", "don't", "O'Brien"];
const PLAIN_PUNCT = [".", ",", ";", ":", "!", "?", "'", "-", "।"];
const WORDS = [...PLAIN_WORDS, "cat", "cat", "foo_bar", "snake_case_word", "my_var_2", "Ananya's"];
/** Punctuation and markup fragments, plus raw, maths, a URL and escapes. */
const EXTRA = [
  "/", ".", ",", ";", ":", "-", "—", "…", "%", "।",
  "https://x.example/a_b", "usr/bin", "config.yaml", "init()", "item[0]",
  "*b*", "_e_", "_some cat_", "$x$", "$x^2$", "`c`", "`int x`", "#strong[s]", "#emph[e];", "\\$5", "\\*",
  // D-058: multi-word wrappers (partial selections extend them), maths with several letters, a longer URL and raw.
  "*bold text*", "_some words_", "#underline[under line]", "#highlight[marked words]", "$x + y$", "$a b + c$",
  "https://wiki.example.com/ops", "`code here`",
];

/** One plain-prose sentence: words, spaces and `. , ; : ! ? ' - ।`. */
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
  // A list or heading marker at the start of a paragraph line would change its kind.
  while (/^([-+]|=|\d+\.)(\s|$)/.test(out[0]) || out[0] === "/") out[0] = pick(PLAIN_WORDS);
  return out.join(" ");
}

export interface Generated {
  doc: string;
  plain: boolean;
  labels: string[];
  /** D-057(e): the heading or list-item lines that sit next to an I-7 line (a cursor there exercises the join check). */
  i7?: string[];
}

/** A bullet or numbered list, possibly nested (up to depth 2). */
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

/** D-053: block-level content for inside a content block: lists, enums, headings (no labels), paragraphs, blank lines. */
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

/**
 * D-053: a content block: a scoped `#[…]` holding blocks, `#text(fill: red)[…]`
 * holding a list, a paragraph with `#box[…]` inline text, or nested `#[ #[ … ] ]`.
 */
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

/** D-057(e): lines that render inline (or in their own scope) although they start with a call. */
function i7Line(usesTag: { v: boolean }): string {
  const r = int(6);
  switch (r) {
    case 0:
      return chance(0.4) ? "#lorem(5) More text follows." : "#lorem(5)";
    case 1:
      return chance(0.6) ? "#footnote[A note.] More text follows." : "#footnote[A note.]";
    case 2:
      usesTag.v = true;
      return chance(0.6) ? "#tag[draft] More text follows." : "#tag[draft]";
    case 3:
      return "#box[#rect(width: 2cm, height: 8pt)]";
    case 4:
      return "#box[\n- a\n]";
    default:
      return "#datetime(year: 2024, month: 1, day: 1).display() is the date.";
  }
}

/** A heading or list item with an I-7 line right after it, or right before it (single newline). */
function i7Pair(ctx: DocContext, usesTag: { v: boolean }, anchors: string[]): string {
  const anchor = chance(0.5) ? `${"=".repeat(1 + int(2))} ${plainProse()}` : `${chance(0.8) ? "-" : "+"} ${plainProse()}`;
  anchors.push(anchor);
  const line = i7Line(usesTag);
  return chance(0.6) ? `${anchor}\n${line}` : `${line}\n${anchor}`;
}

function genStructured(): Generated {
  // Plan the blocks first so references can point at labels anywhere.
  const numbering = chance(0.4);
  type Plan = { kind: "p" | "h" | "list" | "cb" | "raw" | "fig" | "rule" | "i7"; label?: string; rule?: string };
  const plan: Plan[] = [];
  const nBlocks = 2 + int(5);
  let labelN = 0;
  for (let i = 0; i < nBlocks; i++) {
    const r = rand();
    if (chance(0.2)) plan.push({ kind: "i7" });
    else if (r < 0.3) plan.push({ kind: "p" });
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
  // Rules go at the top or between blocks (before any use of #name).
  for (const rule of rules) {
    // Heading numbering must come before any heading a reference points at.
    const at = rule.startsWith("#let") || rule.startsWith("#set heading") ? 0 : chance(0.5) ? 0 : int(plan.length + 1);
    plan.splice(at, 0, { kind: "rule", rule });
  }
  const labels = plan.filter((b) => b.label && (b.kind === "fig" || numbering)).map((b) => b.label!);
  const ctx: DocContext = { refs: labels, hasLet };
  const parts: string[] = [];
  const usesTag = { v: false };
  const i7Anchors: string[] = [];
  for (let i = 0; i < plan.length; i++) {
    const b = plan[i];
    let text: string;
    switch (b.kind) {
      case "i7":
        text = i7Pair(ctx, usesTag, i7Anchors);
        break;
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
  return { doc: (usesTag.v ? "#let tag(x) = [(#x)]\n\n" : "") + parts.join(""), plain: false, labels, i7: i7Anchors };
}

export function genDoc(): Generated {
  if (chance(0.3)) return { doc: plainProse(), plain: true, labels: [] };
  return genStructured();
}

// --------------------------------------------------------------- selections

interface Line {
  from: number;
  to: number;
  text: string;
}
export function linesOf(doc: string): Line[] {
  const out: Line[] = [];
  let from = 0;
  for (const text of doc.split("\n")) {
    out.push({ from, to: from + text.length, text });
    from += text.length + 1;
  }
  return out;
}
const isBlank = (l: Line): boolean => l.text.trim() === "";
/** toggleRaw's rule: a non-empty selection whose lines differ (a selection ending at a line start excludes that line). */
export function spansLines(doc: string, s: { anchor: number; head: number }): boolean {
  const from = Math.min(s.anchor, s.head);
  const to = Math.max(s.anchor, s.head);
  if (from === to) return false;
  const lines = linesOf(doc);
  const first = lines.findIndex((l) => l.from <= from && from <= l.to);
  const last = lines.findIndex((l) => l.from <= to && to <= l.to);
  return first !== last;
}
const isItemOrHeading = (l: Line): boolean => /^\s*([-+]|=+|\d+\.)\s/.test(l.text);
const between = (a: number, b: number): number => a + int(b - a + 1);

export interface Sel {
  anchor: number;
  head: number;
  shape: string;
}
function sel(a: number, b: number, shape: string): Sel {
  return chance(0.15) ? { anchor: b, head: a, shape } : { anchor: a, head: b, shape };
}

/** Every ContentBlock node (`[…]`, the brackets included), in document order. */
export function contentBlocks(doc: string): TNode[] {
  const out: TNode[] = [];
  const rec = (n: TNode) => {
    if (n.kind === "ContentBlock") out.push(n);
    for (const c of n.children) rec(c);
  };
  rec(parseTypst(doc));
  return out;
}

/** D-053: selections across two items or headings inside a content block, and lines inside one (for line commands). */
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
    return sel(between(items[i].from, items[i].to), between(items[j].from, items[j].to), "across items in content block");
  }
  const l = items.length > 0 && chance(0.7) ? pick(items) : pick(ls);
  if (chance(0.3)) return sel(l.from, Math.min(doc.length, l.to + 1), "line in content block (triple-click)");
  const p = between(l.from, l.to);
  return sel(p, p, "line in content block");
}

/** Leaves that are markup delimiters: a cursor next to one "touches markup" (D-058(g)). */
const DELIM_LEAVES = new Set(["Star", "Underscore", "Dollar", "RawDelim", "Hash", "LeftBracket", "RightBracket"]);
/** D-058(e)(f): elements a partial selection snaps to or extends. */
const PARTIAL_NODES = new Set(["Strong", "Emph", "FuncCall", "Raw", "Ref", "Link"]);

/** The nodes and leaves of a document, flattened, with their ranges (a FuncCall's range includes its `#`). */
export function flatNodes(doc: string): Array<{ kind: string; from: number; to: number }> {
  const out: Array<{ kind: string; from: number; to: number }> = [];
  const rec = (n: TNode) => {
    const from = n.kind === "FuncCall" && doc[n.from - 1] === "#" ? n.from - 1 : n.from;
    out.push({ kind: n.kind, from, to: n.to });
    for (const c of n.children) rec(c);
  };
  rec(parseTypst(doc));
  return out;
}

/**
 * D-058 situations: a cursor touching markup, a selection partly inside a
 * link, reference, raw or wrapper, a selection or cursor inside maths, and a
 * selection across paragraphs (from inside one block to inside a later one).
 */
function genD058Selection(doc: string, lines: Line[]): Sel | null {
  const nodes = flatNodes(doc);
  const lineEnd = (p: number) => {
    const e = doc.indexOf("\n", p);
    return e < 0 ? doc.length : e;
  };
  const lineStart = (p: number) => doc.lastIndexOf("\n", p - 1) + 1;
  const r = int(4);
  if (r === 0) {
    const delims = leaves(parseTypst(doc)).filter((l) => DELIM_LEAVES.has(l.kind));
    if (delims.length === 0) return null;
    const l = pick(delims);
    const p = chance(0.5) ? l.from : l.to;
    return sel(p, p, "cursor touching markup");
  }
  if (r === 1) {
    const els = nodes.filter((n) => PARTIAL_NODES.has(n.kind) && n.to - n.from >= 3 && !doc.slice(n.from, n.to).includes("\n"));
    if (els.length === 0) return null;
    const n = pick(els);
    const inside = between(n.from + 1, n.to - 1);
    const s = rand();
    if (s < 0.4) return sel(inside, between(n.to, lineEnd(n.to)), `partly inside ${n.kind} (end outside)`);
    if (s < 0.8) return sel(between(lineStart(n.from), n.from), inside, `partly inside ${n.kind} (start outside)`);
    const other = between(n.from + 1, n.to - 1);
    return sel(Math.min(inside, other), Math.max(inside, other), `inside ${n.kind}`);
  }
  if (r === 2) {
    const eqs = nodes.filter((n) => n.kind === "Equation");
    if (eqs.length === 0) return null;
    const eq = pick(eqs);
    const atoms = leaves(parseTypst(doc)).filter((l) => (l.kind === "MathText" || l.kind === "MathIdent") && l.from > eq.from && l.to < eq.to);
    if (atoms.length > 0 && chance(0.7)) {
      const a = pick(atoms);
      return sel(a.from, a.to, "maths atom");
    }
    const p = between(eq.from + 1, eq.to - 1);
    return chance(0.5) ? sel(p, p, "cursor in maths") : sel(p, between(p, eq.to - 1), "range in maths");
  }
  const blocks = lines.filter((l) => !isBlank(l));
  const pairs = blocks.flatMap((l, i) => blocks.slice(i + 1).filter((m) => lines.slice(lines.indexOf(l) + 1, lines.indexOf(m)).some(isBlank)).map((m) => [l, m] as const));
  if (pairs.length === 0) return null;
  const [x, y] = pick(pairs);
  return sel(between(x.from, x.to), between(y.from, y.to), "across paragraphs");
}

export function genSelection(g: Generated): Sel {
  const doc = g.doc;
  const lines = linesOf(doc);
  const nonBlank = lines.filter((l) => !isBlank(l));
  const randomPos = (): number => int(doc.length + 1);
  if (!g.plain && chance(0.3)) {
    const s = genD058Selection(doc, lines);
    if (s) return s;
  }
  if (g.plain) {
    const r = rand();
    if (r < 0.4) {
      const p = randomPos();
      return sel(p, p, "cursor");
    }
    if (r < 0.75) {
      const a = randomPos();
      const b = randomPos();
      return sel(Math.min(a, b), Math.max(a, b), "range");
    }
    if (r < 0.85) return sel(0, doc.length, "whole line");
    const words = [...doc.matchAll(/[^\s]+/g)];
    const w = pick(words);
    return sel(w.index, w.index + w[0].length, "word");
  }
  if (g.i7 && g.i7.length > 0 && chance(0.4)) {
    const l = lines.find((x) => x.text === pick(g.i7!));
    if (l) {
      const p = between(l.from, l.to);
      return sel(p, p, "i7 anchor");
    }
  }
  if (chance(0.3)) {
    const s = genContentBlockSelection(doc, lines);
    if (s) return s;
  }
  const r = rand();
  if (r < 0.15) {
    const l = pick(nonBlank);
    return sel(l.from, Math.min(doc.length, l.to + 1), "triple-click");
  }
  if (r < 0.25) {
    const idx = lines.indexOf(pick(nonBlank));
    let a = idx;
    let b = idx;
    while (a > 0 && !isBlank(lines[a - 1])) a--;
    while (b < lines.length - 1 && !isBlank(lines[b + 1])) b++;
    const end = chance(0.3) ? Math.min(doc.length, lines[b].to + 1) : lines[b].to;
    return sel(lines[a].from, end, "paragraph");
  }
  if (r < 0.4) {
    const idx = lines.map((l, i) => (isItemOrHeading(l) && lines.slice(i + 1).some(isItemOrHeading) ? i : -1)).filter((i) => i >= 0);
    if (idx.length > 0) {
      const i = pick(idx);
      const j = lines.findIndex((l, k) => k > i && isItemOrHeading(l));
      return sel(between(lines[i].from, lines[i].to), between(lines[j].from, lines[j].to), "across items");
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
      if (s < 0.4) return sel(textStart, lEnd, "label (Shift+End)");
      if (s < 0.6) return sel(lStart + (m[0][0] === " " ? 1 : 0), lEnd, "label");
      return sel(between(textStart, lStart), between(lStart, lEnd), "label (partial)");
    }
  }
  if (r < 0.58) {
    const blanks = lines.filter(isBlank);
    if (blanks.length > 0) {
      const l = pick(blanks);
      if (chance(0.5)) return sel(l.from, l.from, "blank line");
      const next = lines.find((x) => x.from > l.from && !isBlank(x));
      return sel(l.from, next ? between(next.from, next.to) : l.to, "from a blank line");
    }
  }
  if (r < 0.78) {
    const p = randomPos();
    return sel(p, p, "cursor");
  }
  const a = randomPos();
  const b = randomPos();
  return sel(Math.min(a, b), Math.max(a, b), "range");
}

/** `preferLine`: mostly line commands, for a selection made for them. */
export function genCommand(g: Generated, preferLine = false): Cmd {
  const base = preferLine && chance(0.75) ? pick(LINE) : pick(ALL_COMMANDS);
  return withArguments(base, () => (g.labels.length > 0 && chance(0.8) ? pick(g.labels) : null));
}
