import { EditorSelection, EditorState } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { beforeAll, expect, it } from "vitest";
import { ALL_COMMANDS, LINE, command, contentBlocks, flatNodes, genCommand, genDoc, genSelection, linesOf, seed, spansLines } from "@/test/formatFuzz";
import type { Cmd, Generated, Sel } from "@/test/formatFuzz";
import { make, realisticReport, wordsOf } from "@/test/format";
import { env, findTypst, typst } from "@/test/node";
import { HEADER, diagnose as diagnoseWith, loadCompiler } from "@/test/typstCompiler";
import { typstLanguage } from "./editorTheme";
import { leaves, parseTypst } from "./typstSyntax";
import type { TNode } from "./typstSyntax";

/**
 * D-049: rendered-output fuzz oracle. Random documents, selections and
 * commands; every spec a command returns is compiled with typst.ts (D-036,
 * with the sentinel) and, before and after, with the Typst CLI's HTML export.
 * The HTML is parsed into blocks (p, li with depth and list type, h with
 * level) and compared: block kinds, block text, and the one new formatting
 * element. Results are treated generically: null, { refused: true } or a spec.
 * The D-043 fuzz file stays as a second, cheaper check.
 */

seed(20261217);
const CASES = Number(env.FUZZ_CASES ?? 5000);
const CASES_PER_DOC = 5;
const POOL = 8;
/** Failing cases shown per category (FUZZ_EXAMPLES overrides; handy when fixing the commands). */
const EXAMPLES = Number(env.FUZZ_EXAMPLES ?? 3);
const FONT_DIR = decodeURIComponent(new URL("../../../public/fonts/typst/", import.meta.url).pathname);
const KNOWN_IGNORED = /^warning: (rect was ignored during HTML export|underline was ignored during MathML export|heading of level 6 was transformed to .*)\s*$/;
const HTML_WARNING = "html export is under active development and incomplete";

let compiler: Awaited<ReturnType<typeof loadCompiler>>;
/** D-036 compile with the sentinel; "" when clean. */
const diagnose = (body: string): Promise<string> => diagnoseWith(compiler, body);

beforeAll(async () => {
  // D-051(a): 0.14's HTML export drops every equation, so the oracle needs 0.15 or newer.
  const version = (await typst(["--version"])).stdout.trim();
  const m = /typst (\d+)\.(\d+)\./.exec(version);
  if (!m || (Number(m[1]) === 0 && Number(m[2]) < 15)) {
    throw new Error(`${findTypst()} reports ${JSON.stringify(version)}; the render fuzz test needs Typst 0.15 or newer. Set TYPST_BIN to a 0.15 binary.`);
  }
  compiler = await loadCompiler();
}, 60_000);

// ---------------------------------------------------------------------- CLI

function makePool(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    while (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
const pool = makePool(POOL);

interface CliResult {
  /** "" when clean: exit 0 and no diagnostic except the HTML-export warning. */
  problem: string;
  html: string;
}

async function cliOnce(body: string): Promise<CliResult> {
  const args = ["compile", "--features", "html", "--format", "html", "--font-path", FONT_DIR, "--ignore-system-fonts", "-", "-"];
  // A CLI that cannot start fails its case, so the report still names the document.
  const cannotRun = (e: Error) => ({ code: null, stdout: "", stderr: `error: cannot run typst: ${e.message}` });
  const { code, stdout, stderr } = await typst(args, HEADER + body).catch(cannotRun);
  const problems = stderr
    .split("\n")
    .filter((l) => /^(warning|error)\b/.test(l))
    .filter((l) => !(l.startsWith("warning") && l.includes(HTML_WARNING)))
    // D-059(g): only the exports' known drops are exempt. Running the fuzz (1,500 cases) produced exactly:
    //   "rect was ignored during HTML export"       (D-057(e): `#box[#rect(…)]`; the box element stays)
    //   "underline was ignored during MathML export" (D-058(d): `underline(x)` in maths)
    // Any other "ignored" warning (another element, or the same one in another export) fails the case.
    .filter((l) => !KNOWN_IGNORED.test(l));
  if (code !== 0) problems.unshift(`exit code ${code}`);
  return { problem: problems.join("; "), html: stdout };
}
const cli = (body: string): Promise<CliResult> => pool(() => cliOnce(body));

// --------------------------------------------------------------------- HTML

interface El {
  tag: string;
  attrs: Record<string, string>;
  children: Array<El | string>;
}
const VOID = new Set(["br", "hr", "img", "meta", "link", "input", "wbr", "col", "source", "area", "base", "embed", "param", "track"]);

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/g, (_m, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[e];
  });
}

/** A small tokenizer for Typst's well-formed HTML: the <body> only. */
function parseHtml(html: string): El {
  const start = html.indexOf("<body>");
  const end = html.lastIndexOf("</body>");
  const body = start >= 0 && end > start ? html.slice(start + 6, end) : "";
  const root: El = { tag: "body", attrs: {}, children: [] };
  const stack: El[] = [root];
  const re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  for (const m of body.matchAll(re)) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) {
      top.children.push(decodeEntities(m[5]));
      continue;
    }
    const tag = m[2].toLowerCase();
    if (m[1] === "/") {
      const i = stack.map((e) => e.tag).lastIndexOf(tag);
      if (i > 0) stack.length = i;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of (m[3] ?? "").matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) attrs[a[1]] = decodeEntities(a[2] ?? "");
    const el: El = { tag, attrs, children: [] };
    top.children.push(el);
    if (!VOID.has(tag) && m[4] !== "/") stack.push(el);
  }
  return root;
}

function textOf(n: El | string): string {
  if (typeof n === "string") return n;
  if (n.tag === "br") return " ";
  return n.children.map(textOf).join("");
}
/** D-054(b): HTML resolves smart quotes per element, so every text comparison folds them to one form. */
const normQuotes = (s: string): string => s.replace(/['‘’‚]/g, "'").replace(/["“”„]/g, '"');
const norm = (s: string): string => normQuotes(s).replace(/\s+/g, " ").trim();

interface Block {
  kind: string;
  /** Normalised text, with references as rendered. */
  text: string;
  /** Text with references as `@label` and heading numbering removed (for line commands). */
  plain: string;
  /** Formatting elements directly in this block (not in nested blocks): tag -> texts. */
  fmt: Map<string, string[]>;
  /** D-058(c): the kind of the list item a heading sits in (`- = Title`). */
  within?: string;
}
interface Rendered {
  blocks: Block[];
  /** Text and formatting outside every p, li and h (raw blocks, figures, display maths). */
  outside: Block;
  /** References and ids, in order. */
  anchors: string[];
  /** Q-08: one block per footnote entry (judged against the footnote's own text); never list items of the flow. */
  notes: Block[];
}

function fmtKey(el: El): string | null {
  if (el.attrs.role === "doc-noteref") return null; // the footnote marker is not user formatting
  switch (el.tag) {
    case "strong":
    case "em":
    case "s":
    case "mark":
    case "sup":
    case "sub":
    case "code":
      return el.tag;
    case "span": {
      const style = el.attrs.style ?? "";
      if (style.includes("underline")) return "u";
      if (style.includes("small-caps")) return "sc";
      return null;
    }
    default:
      return null;
  }
}

function analyse(html: string): Rendered {
  const root = parseHtml(html);
  const blocks: Block[] = [];
  const notes: Block[] = [];
  const anchors: string[] = [];
  const parts = new Map<Block, { text: string[]; plain: string[] }>();
  const newBlock = (kind: string): Block => {
    const b: Block = { kind, text: "", plain: "", fmt: new Map() };
    parts.set(b, { text: [], plain: [] });
    return b;
  };
  const outside = newBlock("outside");
  const walk = (n: El | string, cur: Block, lists: string[], parent?: El, inNotes = false): void => {
    if (typeof n === "string") {
      parts.get(cur)!.text.push(n);
      parts.get(cur)!.plain.push(n);
      return;
    }
    // D-057(e): footnote entries render at the page bottom: they are not blocks of the flow.
    // Q-08: read the section as separate "note" blocks, for judging edits inside footnotes only.
    if (n.tag === "section" && n.attrs.role === "doc-endnotes") {
      for (const c of n.children) walk(c, outside, [], n, true);
      return;
    }
    if (inNotes) {
      let target = cur;
      if (n.tag === "li") {
        target = newBlock("note");
        notes.push(target);
      }
      if (n.tag === "br") {
        parts.get(target)!.text.push(" ");
        parts.get(target)!.plain.push(" ");
        return;
      }
      const key = fmtKey(n);
      if (key && target.kind === "note") {
        const list = target.fmt.get(key) ?? [];
        list.push(norm(textOf(n)));
        target.fmt.set(key, list);
      }
      for (const c of n.children) walk(c, target, lists, n, true);
      return;
    }
    if (n.attrs.id !== undefined) anchors.push(`#${n.attrs.id}`);
    let target = cur;
    // Level 6 has no HTML tag of its own.
    const h = /^h([1-7])$/.exec(n.attrs.role === "heading" ? `h${n.attrs["aria-level"]}` : n.tag);
    // A paragraph directly inside a list item (a wide list) is part of the item's block.
    const pInItem = n.tag === "p" && cur.kind.startsWith("li:") && parent?.tag === "li";
    if ((n.tag === "p" && !pInItem) || n.tag === "li" || h) {
      const kind = h ? `h${Number(h[1]) - 1}` : n.tag === "li" ? `li:${lists.length}:${lists[lists.length - 1] ?? "?"}` : "p";
      target = newBlock(kind);
      if (h && cur.kind.startsWith("li:")) target.within = cur.kind;
      blocks.push(target);
    }
    if (n.tag === "br") {
      parts.get(target)!.text.push(" ");
      parts.get(target)!.plain.push(" ");
      return;
    }
    const key = fmtKey(n);
    if (key) {
      const list = target.fmt.get(key) ?? [];
      list.push(norm(textOf(n)));
      target.fmt.set(key, list);
    }
    if (n.tag === "a") {
      const href = n.attrs.href ?? "";
      anchors.push(`${href}|${norm(textOf(n))}`);
      if (href.startsWith("#")) {
        parts.get(target)!.text.push(textOf(n));
        parts.get(target)!.plain.push(`@${href.slice(1)}`);
        return;
      }
    }
    const nextLists = n.tag === "ul" || n.tag === "ol" ? [...lists, n.tag] : lists;
    for (const c of n.children) walk(c, target, nextLists, n);
  };
  for (const c of root.children) walk(c, outside, []);
  for (const [b, p] of parts) {
    b.text = norm(p.text.join(""));
    b.plain = norm(p.plain.join(""));
    // Numbering may run straight into the heading's text (`1.0.1.@loc`, an empty first child).
    if (b.kind.startsWith("h")) b.plain = b.plain.replace(/^\d+(\.\d+)*(\.?(\s+|$)|\.(?=\S))/, "");
  }
  return { blocks, outside, anchors, notes };
}

// ------------------------------------------------------------------- oracle

type Category = "I-1 paragraph merge" | "I-2 structure" | "I-3 code or label" | "I-5 content block" | "other";
const CATEGORIES: Category[] = ["I-1 paragraph merge", "I-2 structure", "I-3 code or label", "I-5 content block", "other"];

interface Case {
  index: number;
  gen: Generated;
  sel: Sel;
  cmd: Cmd;
  after: string;
}
/** The HTML element bold..smallCaps and inline raw must add or remove (D-049 step 5). */
const TAG: Record<string, string> = {
  bold: "strong",
  italic: "em",
  underline: "u",
  strike: "s",
  highlight: "mark",
  superscript: "sup",
  subscript: "sub",
  smallCaps: "sc",
  toggleRaw: "code",
};
function groupOf({ cmd: { base }, gen, sel }: Case): "format" | "colour" | "literal" | "line" {
  if (LINE.includes(base)) return "line";
  // D-051(c): multi-line toggleRaw (fence or unfence) is a line command.
  if (base === "toggleRaw") return spansLines(gen.doc, sel) ? "line" : "literal";
  if (base === "setTextColour" || base === "setFont") return "colour";
  return base in TAG ? "format" : "literal";
}
interface Failure {
  c: Case;
  category: Category;
  message: string;
}

const VISIBLE = new Set(["Text", "SmartQuote", "Shorthand", "Escape", "MathText", "MathIdent", "RawTrimmed", "Link"]);
const letters = (s: string): string => s.normalize("NFKC").replace(/[^\p{L}\p{N}\p{M}]/gu, "");
const WORD_CHAR = /[\p{L}\p{N}\p{M}_'’]/u;

const LABEL_RE = /<[\p{L}\p{N}_][\p{L}\p{N}_\-.:]*>/gu;
const BLOCK_MARKER = /^\s*(?:=+|[-+]|\d+\.)\s/;

/** The link, reference or one-line raw span a position lies strictly inside (D-058 amendment, Q-08), or null. */
function unitAround(doc: string, pos: number): [number, number] | null {
  let found: [number, number] | null = null;
  const rec = (n: TNode) => {
    if ((n.kind === "Link" || n.kind === "Ref" || n.kind === "Raw") && n.from < pos && pos < n.to && !doc.slice(n.from, n.to).includes("\n")) {
      found = [n.from, n.to];
    }
    for (const ch of n.children) rec(ch);
  };
  rec(parseTypst(doc));
  return found;
}

/**
 * The range bold..smallCaps and inline raw act on: the word around a cursor, or
 * the selection shrunk as D-052(a) says: trim whitespace and newlines; move a
 * start at or inside a line's block marker past the marker and its space;
 * drop labels (and the whitespace before them) at either end.
 */
function targetRange(doc: string, s: Sel): [number, number] {
  let a = Math.min(s.anchor, s.head);
  let b = Math.max(s.anchor, s.head);
  if (a === b) {
    // D-058 amendment (Q-08): a bare cursor strictly inside a link, reference or one-line raw span counts as inside a word:
    // the unit is the whole element.
    const unit = unitAround(doc, a);
    if (unit) return unit;
    // D-058(g): an emphasis delimiter `_` is markup, not part of a word (`‸_e_` touches markup).
    const delims = new Set(leaves(parseTypst(doc)).filter((l) => l.kind === "Underscore").map((l) => l.from));
    // An apostrophe is part of a word only between two word characters (don't, not on').
    const inWord = (i: number): boolean =>
      i >= 0 && i < doc.length && WORD_CHAR.test(doc[i]) && !delims.has(i) &&
      (!/['’]/.test(doc[i]) || (i > 0 && /[\p{L}\p{N}\p{M}_]/u.test(doc[i - 1]) && /[\p{L}\p{N}\p{M}_]/u.test(doc[i + 1] ?? "")));
    while (inWord(a - 1)) a--;
    while (inWord(b)) b++;
    return [a, b];
  }
  const trim = () => {
    while (a < b && /\s/.test(doc[a])) a++;
    while (b > a && /\s/.test(doc[b - 1])) b--;
  };
  trim();
  const lineFrom = doc.lastIndexOf("\n", a - 1) + 1;
  const marker = BLOCK_MARKER.exec(doc.slice(lineFrom));
  if (marker && a < lineFrom + marker[0].length) a = Math.min(b, lineFrom + marker[0].length);
  trim();
  for (const m of doc.matchAll(LABEL_RE)) {
    const from = m.index;
    const to = m.index + m[0].length;
    if (b > from && b <= to) b = from; // the label at the end
    if (a >= from && a < to) a = Math.min(b, to); // the label at the start
    if (a > b) a = b;
    trim();
  }
  return [a, b];
}

/** The rendered text expected inside the new element: exact letters, or (with a reference) its non-reference pieces in order. */
type Expected = { exact: string } | { pieces: string[] };

function expectedText(doc: string, s: Sel, raw: boolean, range?: [number, number]): Expected | null {
  const [a, b] = range ?? targetRange(doc, s);
  // D-058(a): lines holding only a code statement are skipped by a cross-block command.
  const codeLines = linesOf(doc).filter((l) => /^\s*#(set|show|let|import|include)\b/.test(l.text));
  const onCodeLine = (p: number) => codeLines.some((l) => l.from <= p && p <= l.to);
  // D-052(b)3: a string show rule applies only to text after its line.
  const rules = [...doc.matchAll(/^#show "([^"]+)": "([^"]+)"[^\n]*$/gm)].map((m) => ({ end: m.index + m[0].length, from: m[1], to: m[2] }));
  if (raw) {
    // String show rules apply to raw text too (HTML shows `cat` in `<code>` as "dog").
    let text = doc.slice(a, b);
    for (const r of rules) if (a >= r.end) text = text.replaceAll(r.from, r.to);
    return { exact: letters(text) };
  }
  const pieces: string[] = [""];
  let hasRef = false;
  for (const l of leaves(parseTypst(doc))) {
    if (l.to <= a || l.from >= b) continue;
    if (doc.slice(a, b).includes("\n") && onCodeLine(l.from)) continue;
    if (l.kind === "Ident") return null;
    // D-052(b)1: a reference renders as "Section 1" or "Figure 1": unpredictable.
    if (l.kind === "RefMarker" || l.path.split("/").includes("Ref")) {
      hasRef = true;
      if (pieces[pieces.length - 1] !== "") pieces.push("");
      continue;
    }
    if (!VISIBLE.has(l.kind)) continue;
    let text = doc.slice(Math.max(a, l.from), Math.min(b, l.to));
    for (const r of rules) if (l.from >= r.end) text = text.replaceAll(r.from, r.to);
    pieces[pieces.length - 1] += text;
  }
  if (!hasRef) return { exact: letters(pieces.join("")) };
  return { pieces: pieces.map(letters).filter((p) => p !== "") };
}

/** Whether the element's text matches what is expected. */
function matchesExpected(text: string, want: Expected): boolean {
  const got = letters(text);
  if ("exact" in want) return got === want.exact;
  let at = 0;
  for (const p of want.pieces) {
    const i = got.indexOf(p, at);
    if (i < 0) return false;
    at = i + p.length;
  }
  return true;
}

/** The edited range in the before document: the selection plus the changed span. */
function editRange(before: string, after: string, s: Sel): [number, number] {
  let from = Math.min(s.anchor, s.head);
  let to = Math.max(s.anchor, s.head);
  if (after !== "" && after !== before) {
    let p = 0;
    const max = Math.min(before.length, after.length);
    while (p < max && before[p] === after[p]) p++;
    let sfx = 0;
    while (sfx < max - p && before[before.length - 1 - sfx] === after[after.length - 1 - sfx]) sfx++;
    from = Math.min(from, p);
    to = Math.max(to, before.length - sfx);
  }
  return [from, to];
}

/** I-5: the edit lies inside a content block (between its brackets). */
function inContentBlock(c: Case): boolean {
  const [from, to] = editRange(c.gen.doc, c.after, c.sel);
  return contentBlocks(c.gen.doc).some((n) => n.from < from && to < n.to);
}

/** A failure, tallied as I-5 when its edit lies inside a content block. */
function failure(c: Case, category: Category, message: string): Failure {
  return { c, category: inContentBlock(c) ? "I-5 content block" : category, message };
}

// D-054(c): element show rules. The command's own element, and the HTML tag (fmtKey) of each element.
const COMMAND_ELEMENT: Record<string, string> = {
  bold: "strong",
  italic: "emph",
  underline: "underline",
  strike: "strike",
  highlight: "highlight",
  superscript: "super",
  subscript: "sub",
  smallCaps: "smallcaps",
  toggleRaw: "raw",
};
const ELEMENT_TAG: Record<string, string> = {
  strong: "strong",
  emph: "em",
  underline: "u",
  strike: "s",
  highlight: "mark",
  super: "sup",
  sub: "sub",
  smallcaps: "sc",
  raw: "code",
};
const MAPPABLE = new Set(["strong", "emph", "underline", "strike", "highlight", "super", "sub", "smallcaps"]);

/**
 * The element step 5 expects: the command's tag mapped through the `#show A: B`
 * rules in effect at the edit (before its line, in the same or an enclosing
 * scope); "skip" when another show rule targets an element in that chain (a
 * function, a set rule, a `.where` selector); null when the command has none.
 */
function stepFiveTag(c: Case): string | "skip" | null {
  const tag = TAG[c.cmd.base];
  if (!tag) return null;
  const element = COMMAND_ELEMENT[c.cmd.base];
  if (!element) return tag;
  const doc = c.gen.doc;
  const at = Math.min(c.sel.anchor, c.sel.head);
  const lineStart = doc.lastIndexOf("\n", at - 1) + 1;
  const simple = new Map<string, string>();
  const other = new Set<string>();
  const rec = (n: TNode, scope: TNode) => {
    if (n.kind === "ShowRule") {
      if (n.to <= lineStart && scope.from <= at && at <= scope.to) {
        const text = doc.slice(n.from, n.to);
        const m = /^#?show\s+([A-Za-z]+)\s*:\s*([A-Za-z]+)\s*$/.exec(text);
        if (m && MAPPABLE.has(m[1]) && MAPPABLE.has(m[2])) simple.set(m[1], m[2]);
        else {
          const target = /^#?show\s+([A-Za-z]+)/.exec(text);
          if (target) other.add(target[1]);
        }
      }
      return;
    }
    const next = n.kind === "ContentBlock" ? n : scope;
    for (const ch of n.children) rec(ch, next);
  };
  const root = parseTypst(doc);
  rec(root, root);
  let cur = element;
  const seen = new Set([cur]);
  if (other.has(cur)) return "skip";
  while (simple.has(cur)) {
    cur = simple.get(cur)!;
    if (seen.has(cur) || other.has(cur)) return "skip";
    seen.add(cur);
  }
  return ELEMENT_TAG[cur];
}

/** The edit touches a #set/#show/#let line or a label. */
function touchesCodeOrLabel(before: string, after: string, s: Sel): boolean {
  let p = 0;
  const max = Math.min(before.length, after.length);
  while (p < max && before[p] === after[p]) p++;
  let sfx = 0;
  while (sfx < max - p && before[before.length - 1 - sfx] === after[after.length - 1 - sfx]) sfx++;
  const from = Math.min(p, s.anchor, s.head);
  const to = Math.max(before.length - sfx, s.anchor, s.head);
  for (const l of linesOf(before)) {
    if (/^\s*#(set|show|let|import|include)\b/.test(l.text) && l.from <= to && from <= l.to) return true;
  }
  for (const m of before.matchAll(/<[\w\-.:]+>/g)) {
    if (m.index <= to && from <= m.index + m[0].length) return true;
  }
  return false;
}

function multisetDiff(a: string[], b: string[]): string[] {
  const rest = [...b];
  const out: string[] = [];
  for (const x of a) {
    const i = rest.indexOf(x);
    if (i >= 0) rest.splice(i, 1);
    else out.push(x);
  }
  return out;
}

function fmtEqual(x: Block, y: Block): boolean {
  const keys = new Set([...x.fmt.keys(), ...y.fmt.keys()]);
  for (const k of keys) {
    const a = x.fmt.get(k) ?? [];
    const b = y.fmt.get(k) ?? [];
    if (a.length !== b.length || multisetDiff(a, b).length > 0) return false;
  }
  return true;
}

// D-051(c): line commands (setHeading, toggleList, multi-line toggleRaw).
// Target lines are found by diffing the source line by line. To learn which
// rendered blocks hold which target line, the before and after documents are
// compiled once more with a marker word at the start of each target line's
// content (MARK<n>MARK, n = the line's index in that document).

const MARK = /XZQ(\d+)QZX/g;
const markOf = (n: number): string => `XZQ${n}QZX`;
/** Leading indentation and markers, possibly stacked (`- == Heading`): the marker word goes after them. */
const LEAD = /^\s*(?:(?:=+|[-+]|\d+\.)(?:\s+|$))*/;

/** A marker would not change the line's structure (no new paragraph, no broken fence or code line). */
function markable(text: string): boolean {
  if (text.trim() === "" || /^\s*```/.test(text)) return false;
  const content = text.slice(LEAD.exec(text)![0].length);
  // Content-block brackets (D-053): a marker beside them would add text to the enclosing block.
  return content !== "" && !/^#(set|show|let|import|include|figure|text|box)\b/.test(content) && !/^(#\[|\])/.test(content);
}

function markLines(doc: string, targets: number[]): string {
  const lines = doc.split("\n");
  for (const n of targets) {
    if (!markable(lines[n])) continue;
    const lead = LEAD.exec(lines[n])![0];
    lines[n] = `${lead}${markOf(n)} ${lines[n].slice(lead.length)}`;
  }
  return lines.join("\n");
}

const markersIn = (text: string): number[] => [...text.matchAll(MARK)].map((m) => Number(m[1]));

/** Target lines of before and after: the lines that differ (same line count), or the differing middle. */
function targetLines(before: string, after: string): { tb: number[]; ta: number[] } {
  const lb = before.split("\n");
  const la = after.split("\n");
  if (lb.length === la.length) {
    const t = lb.map((_, i) => i).filter((i) => lb[i] !== la[i]);
    return { tb: t, ta: t };
  }
  let p = 0;
  while (p < Math.min(lb.length, la.length) && lb[p] === la[p]) p++;
  let s = 0;
  while (s < Math.min(lb.length, la.length) - p && lb[lb.length - 1 - s] === la[la.length - 1 - s]) s++;
  const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
  return { tb: range(p, lb.length - s), ta: range(p, la.length - s) };
}

const sameBlock = (x: Block, y: Block): boolean => x.kind === y.kind && x.plain === y.plain;
const describe = (bs: Block[]): string => JSON.stringify(bs.map((x) => `${x.kind} ${x.plain}`));

async function checkLine(c: Case, before: Rendered, after: Rendered): Promise<{ category: Category; message: string } | null> {
  const { tb, ta } = targetLines(c.gen.doc, c.after);
  const [mb, ma] = await Promise.all([cli(markLines(c.gen.doc, tb)), cli(markLines(c.after, ta))]);
  if (mb.problem !== "" || ma.problem !== "") {
    return { category: "other", message: `[oracle] a marked document did not compile: ${mb.problem || ma.problem}` };
  }
  const MB = analyse(mb.html);
  const MA = analyse(ma.html);
  const kinds = (r: Rendered) => r.blocks.map((b) => b.kind).join(" ");
  if (kinds(MB) !== kinds(before) || kinds(MA) !== kinds(after)) {
    return { category: "other", message: "[oracle] the marker words changed the block structure; cannot map target lines" };
  }
  const A = before.blocks;
  const B = after.blocks;
  const n = A.length;
  const m = B.length;
  // Before blocks that overlap a target line.
  const T = MB.blocks.map((b, i) => (markersIn(b.text).length > 0 ? i : -1)).filter((i) => i >= 0);
  let pn: number;
  let sn: number;
  if (T.length > 0) {
    pn = T[0];
    sn = n - 1 - T[T.length - 1];
  } else {
    let lp = 0;
    while (lp < Math.min(n, m) && sameBlock(A[lp], B[lp])) lp++;
    pn = lp;
    sn = n - pn;
  }
  // Every block that doesn't overlap a target line stays identical, in order.
  // A paragraph of nothing but boxes gets the text of a list in one of them that becomes raw.
  const onlyBoxes = (x: Block, now?: Block) => x.kind === "p" && x.plain.trim() === "" && now?.kind === "p";
  const prefixOk = pn <= m && A.slice(0, pn).every((x, i) => sameBlock(x, B[i]) || onlyBoxes(x, B[i]));
  const suffixOk = pn + sn <= m && A.slice(n - sn).every((x, i) => sameBlock(x, B[m - sn + i]));
  const M = B.slice(pn, m - sn);
  const MM = MA.blocks.slice(pn, m - sn);
  const midNonTarget = A.slice(pn, n - sn).filter((_, i) => !T.includes(pn + i));
  let k = 0;
  for (const x of M) if (k < midNonTarget.length && sameBlock(midNonTarget[k], x)) k++;
  if (!prefixOk || !suffixOk || k < midNonTarget.length) {
    const desc = `${describe(A)} -> ${describe(B)}`;
    return m < n
      ? { category: "I-1 paragraph merge", message: `a non-target block was merged: ${desc}` }
      : { category: "I-2 structure", message: `a non-target block changed: ${desc}` };
  }
  const base = c.cmd.base;
  const fence = base === "toggleRaw" && c.after.split("\n").length > c.gen.doc.split("\n").length;
  const unfence = base === "toggleRaw" && !fence;
  if (!fence && !unfence && before.outside.plain !== after.outside.plain) {
    return { category: "other", message: `text outside blocks: ${JSON.stringify(before.outside.plain)} -> ${JSON.stringify(after.outside.plain)}` };
  }
  const afterLines = c.after.split("\n");
  const marked = ta.filter((i) => markable(afterLines[i]));
  if (fence) {
    // All target lines become one raw block: no p, li or h holds them any more.
    const held = MM.filter((b) => markersIn(b.text).some((x) => ta.includes(x)));
    if (held.length > 0) return { category: "I-2 structure", message: `fenced lines still in blocks: ${describe(held)}` };
    return null;
  }
  if (unfence) return null; // off: target lines may merge with each other; non-target blocks checked above
  // The target lines' text, without markers, is preserved (concatenated).
  const tText = A.slice(pn, n - sn).map((x) => x.plain).join("").replace(/\s+/g, "");
  const mText = M.map((x) => x.plain).join("").replace(/\s+/g, "");
  if (tText !== mText) return { category: "I-2 structure", message: `target text changed: ${describe(A.slice(pn, n - sn))} -> ${describe(M)}` };
  let on: boolean;
  let want: (kind: string) => boolean;
  if (base === "setHeading") {
    const level = Number(/\((\d)\)/.exec(c.cmd.name)![1]);
    on = level > 0;
    want = (kind) => kind === `h${level}`;
  } else {
    const marker = c.cmd.name.includes('"-"') ? "-" : "+";
    const type = marker === "-" ? "ul" : "ol";
    on = ta.filter((i) => afterLines[i].trim() !== "").every((i) => afterLines[i].trimStart().startsWith(`${marker} `));
    want = (kind) => kind.startsWith("li:") && kind.endsWith(`:${type}`);
  }
  if (!on) return null;
  // On: each target line becomes exactly one block of the requested kind.
  for (const line of marked) {
    const holders = MA.blocks.filter((b) => markersIn(b.text).includes(line));
    // D-058(c): a list marker on a heading gives a list item holding the heading (`- = Title`).
    const kindOk = (h: Block) => want(h.kind) || (h.within !== undefined && want(h.within));
    if (holders.length !== 1 || !kindOk(holders[0]) || markersIn(holders[0].text).length !== 1) {
      return {
        category: "I-2 structure",
        message: `target line ${line + 1} is in ${JSON.stringify(holders.map((h) => `${h.kind} ${h.plain}`))}, expected one block of the requested kind`,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------- D-058 intent

/** Cases the oracle accepts without judging their formatting, by reason (reset per test, printed). */
const notJudged = new Map<string, number>();
const noteNotJudged = (why: string): void => void notJudged.set(why, (notJudged.get(why) ?? 0) + 1);

/** D-058(e): the wrappers of each command's own kind: a markup node and/or a function name. */
const SAME_KIND: Record<string, { node?: string; fn: string }> = {
  bold: { node: "Strong", fn: "strong" },
  italic: { node: "Emph", fn: "emph" },
  underline: { fn: "underline" },
  strike: { fn: "strike" },
  highlight: { fn: "highlight" },
  superscript: { fn: "super" },
  subscript: { fn: "sub" },
  smallCaps: { fn: "smallcaps" },
};

/**
 * D-058(e)(f): the range a command acts on once a selection that partly covers
 * a link, reference or inline raw snaps to the whole element, and one that
 * partly covers a wrapper of the command's own kind extends to the union.
 * Repeated until stable. A selection wholly inside a wrapper is not extended
 * (that is toggling off).
 */
function snappedRange(doc: string, range: [number, number], base: string): [number, number] {
  let [a, b] = range;
  if (a === b) return range;
  const els: Array<{ from: number; to: number; wrap: boolean }> = [];
  const kind = SAME_KIND[base];
  const rec = (n: TNode) => {
    if (n.kind === "Raw" || n.kind === "Ref" || n.kind === "Link") els.push({ from: n.from, to: n.to, wrap: false });
    if (kind?.node && n.kind === kind.node) els.push({ from: n.from, to: n.to, wrap: true });
    const callee = n.children[0];
    if (kind && n.kind === "FuncCall" && callee?.kind === "Ident" && doc.slice(callee.from, callee.to) === kind.fn) {
      els.push({ from: doc[n.from - 1] === "#" ? n.from - 1 : n.from, to: n.to, wrap: true });
    }
    for (const ch of n.children) rec(ch);
  };
  rec(parseTypst(doc));
  for (let changed = true; changed; ) {
    changed = false;
    for (const e of els) {
      const snap = e.wrap
        ? (e.from < a && a < e.to && b > e.to) || (e.from < b && b < e.to && a < e.from)
        : a < e.to && b > e.from && !(a <= e.from && b >= e.to);
      if (snap) {
        a = Math.min(a, e.from);
        b = Math.max(b, e.to);
        changed = true;
      }
    }
  }
  return [a, b];
}

/** D-058(d): the selection (or cursor) lies strictly inside an equation. */
function inMaths(doc: string, s: Sel): boolean {
  const a = Math.min(s.anchor, s.head);
  const b = Math.max(s.anchor, s.head);
  return flatNodes(doc).some((n) => n.kind === "Equation" && n.from < a && b < n.to);
}

/** A Mathematical Alphanumeric Symbol in a bold alphabet (HTML export renders `bold(x)` as 𝒙). */
function isBoldMath(ch: string): boolean {
  const cp = ch.codePointAt(0)!;
  const ranges: Array<[number, number]> = [
    [0x1d400, 0x1d433], [0x1d468, 0x1d49b], [0x1d4d0, 0x1d503], [0x1d56c, 0x1d59f], [0x1d5d4, 0x1d607],
    [0x1d63c, 0x1d66f], [0x1d6a8, 0x1d6e1], [0x1d71c, 0x1d755], [0x1d756, 0x1d7c9], [0x1d7ce, 0x1d7d7], [0x1d7ec, 0x1d7f5],
  ];
  return ranges.some(([lo, hi]) => lo <= cp && cp <= hi);
}

/**
 * D-058(d): bold, italic and underline inside maths use maths functions. HTML
 * export shows maths as MathML with styled letters: `bold(x)` renders as 𝒙,
 * so bold is judged (exactly the selected letters turn bold, or bold ones turn
 * plain); `italic(x)` and `underline(x)` render the same as `x`, so those are
 * not judged beyond "nothing else changed".
 */
function checkMaths(c: Case, AA: Block[], BB: Block[]): { category: Category; message: string } | null {
  const fold = (t: string) => t.normalize("NFKC");
  const changed = AA.map((_, k) => k).filter((k) => AA[k].text !== BB[k].text);
  const bad = changed.filter((k) => fold(AA[k].text) !== fold(BB[k].text));
  if (bad.length > 0) {
    const desc = bad.map((k) => `${AA[k].kind}: ${JSON.stringify(AA[k].text)} -> ${JSON.stringify(BB[k].text)}`).join("; ");
    return { category: "other", message: `maths (D-058(d)): text changed beyond letter styles: ${desc}` };
  }
  const fmtDiffs = AA.map((_, k) => k).filter((k) => !fmtEqual(AA[k], BB[k]));
  if (fmtDiffs.length > 0) return { category: "other", message: `maths (D-058(d)): formatting elements changed in ${fmtDiffs.map((k) => AA[k].kind).join(", ")}` };
  if (c.cmd.base !== "bold") {
    noteNotJudged(`maths ${c.cmd.base}: HTML export renders ${c.cmd.base}(x) like x`);
    return null;
  }
  const want = expectedText(c.gen.doc, c.sel, false);
  if (changed.length === 0) {
    if (want !== null && "exact" in want && want.exact !== "") return { category: "other", message: "maths bold (D-058(d)): nothing turned bold" };
    noteNotJudged("maths bold on symbols without a bold form");
    return null;
  }
  if (changed.length !== 1) return { category: "other", message: `maths bold (D-058(d)): ${changed.length} blocks changed (expected 1)` };
  const x = [...AA[changed[0]].text];
  const y = [...BB[changed[0]].text];
  if (x.length !== y.length) return { category: "other", message: "maths bold (D-058(d)): the maths changed shape" };
  const at = x.map((_, i) => i).filter((i) => x[i] !== y[i]);
  const on = at.every((i) => !isBoldMath(x[i]) && isBoldMath(y[i]));
  const off = at.every((i) => isBoldMath(x[i]) && !isBoldMath(y[i]));
  if (!on && !off) return { category: "other", message: `maths bold (D-058(d)): letters changed style both ways: ${JSON.stringify(x.join(""))} -> ${JSON.stringify(y.join(""))}` };
  if (off || want === null) return null;
  const got = letters(at.map((i) => y[i]).join(""));
  if ("exact" in want && got !== want.exact) {
    const [a, b] = targetRange(c.gen.doc, c.sel);
    if (leaves(parseTypst(c.gen.doc)).some((l) => l.kind === "MathIdent" && l.to > a && l.from < b)) {
      noteNotJudged("maths bold on a named symbol (alpha renders as α)");
      return null;
    }
    return { category: "other", message: `maths bold (D-058(d)): ${JSON.stringify(got)} turned bold, expected ${JSON.stringify(want.exact)}` };
  }
  return null;
}

/** D-058(g): a format command at a bare cursor outside any word, and the edit is a pure insertion at the cursor. */
function emptyWrapperAtCursor(c: Case, ta: number, tb: number): boolean {
  if (groupOf(c) !== "format" || c.sel.anchor !== c.sel.head || ta !== tb) return false;
  const cur = c.sel.anchor;
  const doc = c.gen.doc;
  return c.after.length > doc.length && c.after.startsWith(doc.slice(0, cur)) && c.after.endsWith(doc.slice(cur));
}

function check(c: Case, before: Rendered, after: Rendered): { category: Category; message: string } | null {
  const A = before.blocks;
  const B = after.blocks;
  const kinds = (bs: Block[]) => bs.map((b) => b.kind).join(" ");
  // Step 3: the same block kinds, in order.
  if (B.length < A.length) return { category: "I-1 paragraph merge", message: `blocks ${A.length} -> ${B.length}: [${kinds(A)}] -> [${kinds(B)}]` };
  if (kinds(A) !== kinds(B)) return { category: "I-2 structure", message: `block kinds [${kinds(A)}] -> [${kinds(B)}]` };
  // Step 4: every block's text stays, except one block for literal commands.
  // Q-08: footnote entries are judged as blocks of their own (when the edit left their number alone).
  // D-059(g): the footnote section is always compared: same count, and the same text except the intended edit.
  if (before.notes.length !== after.notes.length) return { category: "I-2 structure", message: `footnote entries ${before.notes.length} -> ${after.notes.length}` };
  const all = (r: Rendered) => [...r.blocks, ...r.notes, r.outside];
  const AA = all(before);
  const BB = all(after);
  if (["bold", "italic", "underline"].includes(c.cmd.base) && inMaths(c.gen.doc, c.sel)) return checkMaths(c, AA, BB);
  /** A show rule's effect changed: undoing every string show rule makes the texts equal again. */
  const showEffectChanged = (): boolean =>
    AA.some((x, k) => {
      if (x.text === BB[k].text) return false;
      let a = x.text;
      let b = BB[k].text;
      for (const m of c.gen.doc.matchAll(/^#show "([^"]+)": "([^"]+)"/gm)) {
        a = a.replaceAll(m[2], m[1]);
        b = b.replaceAll(m[2], m[1]);
      }
      return a === b;
    });
  const soft = (message: string): { category: Category; message: string } => {
    const anchorsChanged = c.cmd.base !== "insertReference" && before.anchors.join("\n") !== after.anchors.join("\n");
    const code = anchorsChanged || showEffectChanged() || touchesCodeOrLabel(c.gen.doc, c.after, c.sel);
    return { category: code ? "I-3 code or label" : "other", message };
  };
  const changed = AA.map((_, k) => k).filter((k) => AA[k].text !== BB[k].text);
  const allowed = groupOf(c) === "literal" ? 1 : 0;
  const doc = c.gen.doc;
  const [ta, tb] = targetRange(doc, c.sel);
  const emptyWrapperCase = emptyWrapperAtCursor(c, ta, tb);
  // Q-08 (D-058 amendment): next to an inserted empty wrapper, whitespace-only text changes are allowed, and nothing else.
  const spaceOnly = (k: number) => AA[k].text.replace(/\s+/g, "") === BB[k].text.replace(/\s+/g, "");
  if (emptyWrapperCase && changed.length === 1 && spaceOnly(changed[0])) changed.length = 0;
  if (changed.length > allowed) {
    const desc = changed.map((k) => `${AA[k].kind}: ${JSON.stringify(AA[k].text)} -> ${JSON.stringify(BB[k].text)}`).join("; ");
    return soft(`text changed in ${changed.length} block(s): ${desc}`);
  }
  // D-058(g): a bare cursor that isn't inside a word gets an empty wrapper, and nothing else renders differently.
  if (groupOf(c) === "format" && c.sel.anchor === c.sel.head && ta === tb) {
    const cur = c.sel.anchor;
    const pure = c.after.length > doc.length && c.after.startsWith(doc.slice(0, cur)) && c.after.endsWith(doc.slice(cur));
    if (!pure) return soft(`expected an empty wrapper inserted at the cursor (D-058(g)), got another edit`);
    for (let k = 0; k < AA.length; k++) {
      const keys = new Set([...AA[k].fmt.keys(), ...BB[k].fmt.keys()]);
      for (const key of keys) {
        const x = AA[k].fmt.get(key) ?? [];
        const y = BB[k].fmt.get(key) ?? [];
        if (multisetDiff(x, y).length > 0 || multisetDiff(y, x).some((t) => t !== "")) {
          return soft(`expected only an empty wrapper (D-058(g)); <${key}> ${JSON.stringify(x)} -> ${JSON.stringify(y)} in ${AA[k].kind}`);
        }
      }
    }
    return null;
  }
  // Step 5: one new (or one fewer) matching element per block the command acts on, and no other formatting changes.
  // D-054(c): the expected element, mapped through element show rules.
  const tag = stepFiveTag(c);
  if (tag === null || tag === "skip") return null;
  // D-058(a): a selection across blocks formats each block's selected text, so several blocks may change.
  const multi = ta < tb && doc.slice(ta, tb).includes("\n");
  const diffs = AA.map((_, k) => k).filter((k) => !fmtEqual(AA[k], BB[k]));
  const tagDiffs = diffs.filter((k) => {
    const a = AA[k].fmt.get(tag) ?? [];
    const b = BB[k].fmt.get(tag) ?? [];
    return a.length !== b.length || multisetDiff(a, b).length > 0;
  });
  if (tagDiffs.length === 0 || (!multi && tagDiffs.length !== 1)) {
    return soft(`<${tag}> changed in ${tagDiffs.length} blocks (expected ${multi ? "one or more, one per block (D-058(a))" : "1"})`);
  }
  const others = diffs.filter((k) => !tagDiffs.includes(k));
  if (others.length > 0) return soft(`formatting changed in other blocks: ${others.map((k) => AA[k].kind).join(", ")}`);
  // Per block: one removed (off), one added (on), or one added that absorbs the same-kind wrappers it extends (D-058(e)).
  const addedTexts: string[] = [];
  let offs = 0;
  for (const k of tagDiffs) {
    const a = AA[k].fmt.get(tag) ?? [];
    const b = BB[k].fmt.get(tag) ?? [];
    const added = multisetDiff(b, a);
    const removed = multisetDiff(a, b);
    if (added.length === 0 && removed.length === 1) {
      offs++;
      continue;
    }
    const extend = added.length === 1 && removed.length > 0 && removed.every((r) => letters(added[0]).includes(letters(r)));
    if (!(added.length === 1 && (removed.length === 0 || extend))) {
      return soft(`<${tag}> elements ${JSON.stringify(a)} -> ${JSON.stringify(b)} in ${AA[k].kind} (expected exactly one added or removed)`);
    }
    addedTexts.push(added[0]);
  }
  if (offs > 0 && addedTexts.length > 0) return soft(`<${tag}> toggled off in ${offs} block(s) and on in ${addedTexts.length} (D-058(a) toggles all one way)`);
  if (offs > 0) return null; // toggled off
  const raw = TAG[c.cmd.base] === "code";
  // D-058(e)(f): the union with a partly selected wrapper, or the whole link, reference or raw.
  const ranges: Array<[number, number]> = [snappedRange(doc, [ta, tb], c.cmd.base)];
  // A bare cursor inside a word in a link or raw: the word, or the whole element.
  if (c.sel.anchor === c.sel.head) ranges.push([ta, tb]);
  const wants = ranges.map((r) => expectedText(doc, c.sel, raw, r));
  if (wants.some((w) => w === null)) return null;
  const got = addedTexts.join(" ");
  if (wants.some((w) => matchesExpected(got, w!))) return null;
  const want = wants[0]!;
  if (multi) {
    // D-058(a) mixed: segments already formatted stay; each gap between the new elements' text was formatted before.
    if (!("exact" in want)) {
      noteNotJudged("a cross-block selection with references and already formatted segments");
      return null;
    }
    const had = letters(AA.flatMap((x) => x.fmt.get(tag) ?? []).join(""));
    const gaps: string[] = [];
    let at = 0;
    let ok = true;
    for (const t of addedTexts.map(letters)) {
      const i = want.exact.indexOf(t, at);
      if (i < 0) {
        ok = false;
        break;
      }
      if (i > at) gaps.push(want.exact.slice(at, i));
      at = i + t.length;
    }
    if (at < want.exact.length) gaps.push(want.exact.slice(at));
    if (ok && gaps.every((g) => had.includes(g))) return null;
  }
  return soft(`new <${tag}> holds ${JSON.stringify(addedTexts)}, expected the text ${JSON.stringify(want)}`);
}

// --------------------------------------------------------------------- test

/**
 * D-058(g): an empty wrapper at a bare cursor (`**`, as typst.app inserts) makes Typst warn "no text within
 * stars" until the user types into it. That warning alone is allowed for a pure insertion at a bare cursor.
 */
function onlyEmptyWrapperWarning(c: Case, problem: string): boolean {
  const cur = c.sel.anchor;
  if (c.sel.anchor !== c.sel.head || groupOf(c) !== "format") return false;
  if (!(c.after.length > c.gen.doc.length && c.after.startsWith(c.gen.doc.slice(0, cur)) && c.after.endsWith(c.gen.doc.slice(cur)))) return false;
  const parts = problem.split(/\n|; /).filter((p) => p.trim() !== "");
  return parts.length > 0 && parts.every((p) => /^\s*warning\b.*no text within (stars|underscores)/.test(p));
}

/** Oracle steps 2 to 5 for one spec result, given the before document's CLI result (which must be clean). */
async function oracle(c: Case, before: CliResult): Promise<{ category: Category; message: string } | null> {
  const a = await cli(c.after);
  if (a.problem !== "" && !onlyEmptyWrapperWarning(c, a.problem)) return { category: "I-3 code or label", message: `[CLI] ${a.problem}` };
  const rb = analyse(before.html);
  const ra = analyse(a.html);
  return groupOf(c) === "line" ? checkLine(c, rb, ra) : check(c, rb, ra);
}

/** A refusal reason with quoted names, positions and block lists folded, so equal reasons count together. */
const normReason = (r: unknown): string =>
  typeof r === "string"
    ? r.replace(/"[^"]*"|`[^`]*`/g, "\"…\"").replace(/\d+/g, "N").replace(/\[[^\]]*\]/g, "[…]")
    : "(no reason)";
const topReasons = (m: Map<string, number>): string =>
  "\n" + [...m].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([r, n]) => `    ${n}  ${r}`).join("\n");

const resultKind = (result: unknown): keyof Counts =>
  result === null || result === undefined
    ? "nul"
    : typeof result === "object" && (result as { refused?: unknown }).refused === true
      ? "refused"
      : "spec";

/** Runs the case's command on `state`; a throw is recorded as a failure. */
function runCase(c: Case, state: EditorState, failures: Failure[]): [keyof Counts | "threw", unknown] {
  try {
    const result = c.cmd.run(state);
    return [resultKind(result), result];
  } catch (e) {
    failures.push(failure(c, "other", `threw: ${String(e)}`));
    return ["threw", null];
  }
}
/** Sets `c.after` from a spec; false (and a failure recorded) when the spec does not apply. */
function applySpec(c: Case, state: EditorState, spec: unknown, failures: Failure[]): boolean {
  try {
    c.after = state.update(spec as TransactionSpec).state.doc.toString();
    return true;
  } catch (e) {
    failures.push(failure(c, "other", `spec did not apply: ${String(e)}`));
    return false;
  }
}

const describeFailure = (f: Failure): string =>
  `[${f.category}] #${f.c.index} ${f.c.cmd.name} selection=${f.c.sel.anchor}..${f.c.sel.head} (${f.c.sel.shape})\n` +
  `  doc=${JSON.stringify(f.c.gen.doc)}\n  output=${JSON.stringify(f.c.after)}\n  ${f.message}`;

interface Counts {
  spec: number;
  nul: number;
  refused: number;
}
/** Whether an end of the selection lies inside a grapheme cluster. */
function splitsGrapheme(doc: string, s: { anchor: number; head: number }): boolean {
  const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const bounds = new Set<number>([doc.length]);
  for (const g of seg.segment(doc)) bounds.add(g.index);
  return !bounds.has(s.anchor) || !bounds.has(s.head);
}
const rate = (c: Counts): string => {
  const total = c.spec + c.nul + c.refused;
  return total === 0 ? "n/a" : `${((100 * c.refused) / total).toFixed(1)}%`;
};
const refusalFraction = (c: Counts): number => {
  const total = c.spec + c.nul + c.refused;
  return total === 0 ? 0 : c.refused / total;
};

it(
  "render fuzz: every spec keeps the rendered structure and text (D-049)",
  async () => {
    const started = Date.now();
    const failures: Failure[] = [];
    const overall = new Map<string, Counts>();
    const plainCounts = new Map<string, Counts>();
    /** Plain prose without selections that split a grapheme cluster (random offsets the browser cannot produce). */
    const plainWhole = new Map<string, Counts>();
    const bump = (m: Map<string, Counts>, k: string, f: keyof Counts) => {
      const c = m.get(k) ?? { spec: 0, nul: 0, refused: 0 };
      c[f]++;
      m.set(k, c);
    };
    const beforeCache = new Map<string, Promise<CliResult>>();
    const pending: Array<Promise<void>> = [];
    let beforeRejected = 0;
    let firstBeforeRejection = "";
    let docsRejected = 0;
    let cases = 0;
    notJudged.clear();
    const reasonsOverall = new Map<string, number>();
    const reasonsPlain = new Map<string, number>();

    const evaluate = async (c: Case, tsDiag: string): Promise<void> => {
      const fail = (category: Category, message: string) => failures.push(failure(c, category, message));
      if (tsDiag !== "" && !onlyEmptyWrapperWarning(c, tsDiag)) return void fail("I-3 code or label", `[typst.ts] ${tsDiag}`);
      const b = await beforeCache.get(c.gen.doc)!;
      if (b.problem !== "") {
        beforeRejected++;
        if (beforeRejected === 1) firstBeforeRejection = `${JSON.stringify(c.gen.doc)}: ${b.problem}`;
        return;
      }
      const r = await oracle(c, b);
      if (r) fail(r.category, r.message);
    };

    while (cases < CASES) {
      let gen = genDoc();
      for (let tries = 0; ; tries++) {
        if ((await diagnose(gen.doc)) === "") break;
        docsRejected++;
        gen = genDoc();
        if (tries > 1000) throw new Error("cannot generate a clean document");
      }
      if (!beforeCache.has(gen.doc)) beforeCache.set(gen.doc, cli(gen.doc));
      for (let k = 0; k < CASES_PER_DOC && cases < CASES; k++) {
        const index = cases++;
        const s = genSelection(gen);
        const cmd = genCommand(gen, s.shape.startsWith("line in content block") || s.shape === "i7 anchor");
        const state = EditorState.create({ doc: gen.doc, selection: EditorSelection.single(s.anchor, s.head) });
        const c: Case = { index, gen, sel: s, cmd, after: "" };
        const [kind, result] = runCase(c, state, failures);
        if (kind === "threw") continue;
        bump(overall, cmd.base, kind);
        if (gen.plain) bump(plainCounts, cmd.base, kind);
        if (gen.plain && !splitsGrapheme(gen.doc, s)) bump(plainWhole, cmd.base, kind);
        if (kind === "refused") {
          const why = normReason((result as { reason?: unknown }).reason);
          reasonsOverall.set(why, (reasonsOverall.get(why) ?? 0) + 1);
          if (gen.plain) reasonsPlain.set(why, (reasonsPlain.get(why) ?? 0) + 1);
        }
        if (kind !== "spec" || !applySpec(c, state, result, failures)) continue;
        const tsDiag = await diagnose(c.after);
        pending.push(evaluate(c, tsDiag));
      }
    }
    await Promise.all(pending);

    // ---------------------------------------------------------------- report
    const lines: string[] = [];
    lines.push(`render fuzz cases: ${cases}`);
    lines.push(`typst: ${findTypst()}; documents rejected before use (typst.ts): ${docsRejected}; seconds: ${((Date.now() - started) / 1000).toFixed(1)}`);
    const sum = (m: Map<string, Counts>): Counts => {
      const t = { spec: 0, nul: 0, refused: 0 };
      for (const c of m.values()) {
        t.spec += c.spec;
        t.nul += c.nul;
        t.refused += c.refused;
      }
      return t;
    };
    const limitProblems: string[] = [];
    for (const base of ALL_COMMANDS) {
      const o = overall.get(base) ?? { spec: 0, nul: 0, refused: 0 };
      const p = plainCounts.get(base) ?? { spec: 0, nul: 0, refused: 0 };
      lines.push(
        `  ${base}: spec=${o.spec} null=${o.nul} refused=${o.refused} refusal rate=${rate(o)}` +
          ` | plain prose: spec=${p.spec} null=${p.nul} refused=${p.refused} refusal rate=${rate(p)}`,
      );
      // D-051(d): maths must refuse multi-letter prose words (D-044(c)), so it has no limit; its rate is still reported.
      const limit = LINE.includes(base) ? 0 : base === "math" ? 1 : 0.35;
      if (refusalFraction(p) > limit) limitProblems.push(`${base} refuses ${rate(p)} of plain prose (limit ${limit * 100}%)`);
    }
    lines.push(`refusal rate overall: ${rate(sum(overall))}; plain prose: ${rate(sum(plainCounts))}`);
    lines.push(`refusal rate, plain prose excluding selections that split a grapheme cluster: ${rate(sum(plainWhole))} (of ${(() => { const t = sum(plainWhole); return t.spec + t.nul + t.refused; })()} cases)`);
    lines.push(`refusals by reason, plain prose (top 15): ${topReasons(reasonsPlain)}`);
    lines.push(`refusals by reason, overall (top 15): ${topReasons(reasonsOverall)}`);
    lines.push(`accepted but not judged (D-058): ${JSON.stringify(Object.fromEntries(notJudged))}`);
    for (const cat of CATEGORIES) lines.push(`${cat}: ${failures.filter((f) => f.category === cat).length}`);
    const byCommand = new Map<string, number>();
    for (const f of failures) byCommand.set(`${f.category} / ${f.c.cmd.base}`, (byCommand.get(`${f.category} / ${f.c.cmd.base}`) ?? 0) + 1);
    lines.push(`failures by category and command: ${JSON.stringify(Object.fromEntries([...byCommand].sort()))}`);
    if (beforeRejected > 0) {
      lines.push(`cases whose before document the CLI rejects (generator problem): ${beforeRejected}; first: ${firstBeforeRejection}`);
    }
    if (limitProblems.length > 0) lines.push(`refusal limits exceeded: ${limitProblems.join("; ")}`);
    const examples: string[] = [];
    for (const cat of CATEGORIES) {
      for (const f of failures.filter((x) => x.category === cat).slice(0, EXAMPLES)) examples.push(describeFailure(f));
    }
    console.log(lines.join("\n"));
    if (examples.length > 0) console.log(`examples:\n${examples.join("\n")}`);
    const problems = failures.length + limitProblems.length + beforeRejected;
    if (problems > 0) {
      throw new Error(
        `${failures.length} of ${cases} render fuzz cases failed; ${limitProblems.length} refusal limit(s) exceeded; ` +
          `${beforeRejected} case(s) with a before document the CLI rejects.\n${lines.join("\n")}`,
      );
    }
    expect(problems).toBe(0);
  },
  240_000,
);


/**
 * D-058: the oracle judges each new behaviour by its intent. The table's
 * intended outputs must pass, and wrong outputs (including Z-04's inner-word
 * target at a cursor touching markup) must fail. Independent of the commands.
 */
it("oracle self-check: D-058 intended outputs pass, wrong ones fail", async () => {
  const REF = '#set heading(numbering: "1.")\n= Plan <plan>\n\n';
  // [command, argument, input, output, should pass]
  const rows: Array<[string, unknown, string, string, boolean]> = [
    ["bold", null, "First paragraph ‹here.\n\nSecond› paragraph here.", "First paragraph *here.*\n\n*Second* paragraph here.", true],
    ["bold", null, "- ‹one\n- two›", "- *one*\n- *two*", true],
    ["bold", null, "= ‹Title\nBody› text.", "= *Title*\n*Body* text.", true],
    ["bold", null, "‹*a*\n\n*b*›", "a\n\nb", true],
    ["bold", null, "‹*a*\n\nb›", "*a*\n\n*b*", true],
    ["underline", null, "‹one\n\n#set text(size: 12pt)\n\ntwo›", "#underline[one]\n\n#set text(size: 12pt)\n\n#underline[two]", true],
    ["bold", null, "First paragraph ‹here.\n\nSecond› paragraph here.", "First paragraph *here.*\n\nSecond paragraph here.", false],
    ["bold", null, "First paragraph ‹here.\n\nSecond› paragraph here.", "First paragraph *here. Second* paragraph here.", false],
    ["setHeading", 0, "= Introduc‸tion\n#lorem(12)", "Introduction\n\n#lorem(12)", true],
    ["setHeading", 0, "#lorem(5)\n= Ti‸tle", "#lorem(5)\n\nTitle", true],
    ["toggleList", "-", "- Fir‸st point\n#lorem(8)", "First point\n\n#lorem(8)", true],
    ["setHeading", 0, "= Ti‸tle\n#box[\n- a\n- b\n]", "Title\n\n#box[\n- a\n- b\n]", true],
    ["setHeading", 0, "= Ti‸tle\n\nBody.", "Title\n\nBody.", true],
    ["setHeading", 0, "= Introduc‸tion\n#lorem(12)", "Introduction\n#lorem(12)", false],
    ["toggleList", "-", "= Ti‸tle\nBody text.", "- = Title\nBody text.", true],
    ["bold", null, "Sum $‹x› + y$ done.", "Sum $bold(x) + y$ done.", true],
    ["bold", null, "Sum $bold(‹x›) + y$ done.", "Sum $x + y$ done.", true],
    ["italic", null, "Sum $‹x› + y$ done.", "Sum $italic(x) + y$ done.", true],
    ["underline", null, "Sum $‹x› + y$ done.", "Sum $underline(x) + y$ done.", true],
    ["bold", null, "Sum $‹x› + y$ done.", "Sum $bold(x + y)$ done.", false],
    ["bold", null, "Some *bold ‹text* here›.", "Some *bold text here*.", true],
    ["bold", null, "‹Some *bold› text* here.", "*Some bold text* here.", true],
    ["bold", null, "Some *bold ‹text* here›.", "Some *bold* *text here*.", false],
    ["bold", null, "Use `code ‹here›` now.", "Use *`code here`* now.", true],
    ["bold", null, "Use `code ‹here›` now.", "Use `code` *here* now.", false],
    ["bold", null, "See https://wiki.exa‹mple›.com/ops now.", "See #strong[https://wiki.example.com/ops] now.", true],
    ["bold", null, `${REF}see @pl‹an› for`, `${REF}see *@plan* for`, true],
    ["bold", null, "x ‸_e_ y", "x **_e_ y", true],
    ["bold", null, "x ‸_e_ y", "x #strong[]_e_ y", true],
    ["bold", null, "x ‸_e_ y", "x _*e*_ y", false], // Z-04's inner-word target: wrong under D-058(g)
    ["bold", null, "a ‸ b", "a ** b", true],
    ["bold", null, "I do‸n't know.", "I *don't* know.", true],
    ["bold", null, "#figure([Box], caption: [A b‸ox])", "#figure([Box], caption: [A *box*])", true],
    ["toggleList", "-", "#text(fill: red)[\n- on f‸oo\n]", "#text(fill: red)[\non foo\n]", true],
    // Q-08: a link, reference or raw span is one word for a bare cursor: the whole element, never an empty wrapper inside it.
    ["underline", null, "See https:‸//wiki.example.com/ops now.", "See #underline[https://wiki.example.com/ops] now.", true],
    ["underline", null, "See https:‸//wiki.example.com/ops now.", "See https:#underline[]//wiki.example.com/ops now.", false],
    ["italic", null, "See https://x.example/a‸_b now.", "See #emph[https://x.example/a_b] now.", true],
    ["italic", null, "See https://x.example/a‸_b now.", "See https://x.example/a#emph[]_b now.", false],
    ["bold", null, "Use `co‸de` now.", "Use *`code`* now.", true],
    ["bold", null, "Use `co‸de` now.", "Use `co#strong[]de` now.", false],
    // Q-08: footnote text is judged against the footnote's own text.
    ["superscript", null, "Text#footnote[A n‸ote.] more.", "Text#footnote[A #super[note].] more.", true],
    ["superscript", null, "Text#footnote[A n‸ote.] more.", "Text#footnote[#super[A] note.] more.", false],
    ["superscript", null, "Text#footnote[A n‸ote.] more.", "Text#footnote[A #super[nope].] more.", false],
    // Q-08: whitespace-only changes next to an inserted empty wrapper are allowed; any other change is not.
    ["superscript", null, "alpha. ‸#footnote[A note.] More text.", "alpha. #super[]#footnote[A note.] More text.", true],
    ["superscript", null, "alpha. ‸#footnote[A note.] More text.", "alpha. #super[]#footnote[A note.] Mxre text.", false],
    // D-059(g): the footnote section is compared: an edit elsewhere must not change a footnote's text or drop it.
    ["bold", null, "‹Text› one#footnote[A note.] more.", "*Text* one#footnote[A note.] more.", true],
    ["bold", null, "‹Text› one#footnote[A note.] more.", "*Text* one#footnote[A nxte.] more.", false],
    ["bold", null, "‹Text› one#footnote[A note.] more.", "*Text* one more.", false],
    // D-059(g): an unexpected element ignored during export fails the case.
    ["bold", null, "a ‸ b", "a #circle(width: 1em) b", false],
  ];
  const wrong: string[] = [];
  // D-059(g): the warning filter exempts only the known drops.
  for (const [src, ok] of [
    ["#box[#rect(width: 1em)]", true],
    ["$underline(x)$", true],
    ["#circle(width: 1em)", false],
    ["#box[#line(length: 1em)]", false],
  ] as const) {
    const r = await cli(src);
    if (ok !== (r.problem === "")) wrong.push(`warning filter: ${JSON.stringify(src)} ${ok ? "should be exempt" : "should fail"}: ${r.problem}`);
  }
  await Promise.all(
    rows.map(async ([base, arg, input, output, pass], i) => {
      const state = make(input);
      const doc = state.doc.toString();
      const { anchor, head } = state.selection.main;
      const c: Case = { index: i, gen: { doc, plain: false, labels: [] }, sel: { anchor, head, shape: "self-check" }, cmd: arg === null ? command(base) : command(base, arg), after: output };
      const before = await cli(doc);
      if (before.problem !== "") return void wrong.push(`#${i} the input does not compile: ${before.problem}`);
      const tsDiag = await diagnose(output);
      const r = tsDiag !== "" && !onlyEmptyWrapperWarning(c, tsDiag) ? { category: "I-3 code or label", message: `[typst.ts] ${tsDiag}` } : await oracle(c, before);
      if (pass && r) wrong.push(`#${i} ${base} ${JSON.stringify(input)} -> ${JSON.stringify(output)} should pass: ${r.message}`);
      if (!pass && !r) wrong.push(`#${i} ${base} ${JSON.stringify(input)} -> ${JSON.stringify(output)} should fail`);
    }),
  );
  console.log(`self-check not judged: ${JSON.stringify(Object.fromEntries(notJudged))}`);
  expect(wrong).toEqual([]);
}, 60_000);

/**
 * D-054(d): the double-click metric. Every word of the reviewer's realistic
 * report, selected as CodeMirror's wordAt range in a state with the editor's
 * language (one selection), gets bold, italic, underline and setTextColour("blue").
 * Every spec passes oracle steps 1 to 5; each command refuses at most 8% of words.
 */
const DOUBLE_CLICK_LIMIT = 0.08;
it(
  "double-click metric: realistic report words (D-054(d))",
  async () => {
    const doc = realisticReport();
    const words = wordsOf(doc);
    const gen: Generated = { doc, plain: false, labels: [] };
    const cmds = [command("bold"), command("italic"), command("underline"), command("setTextColour", "blue")];
    const setup: string[] = [];
    const beforeDiag = await diagnose(doc);
    if (beforeDiag !== "") setup.push(`[typst.ts] the fixture does not compile cleanly: ${beforeDiag}`);
    const before = await cli(doc);
    if (before.problem !== "") setup.push(`[CLI] the fixture does not compile cleanly: ${before.problem}`);
    const failures: Failure[] = [];
    const pending: Array<Promise<void>> = [];
    const lines: string[] = [];
    const limitProblems: string[] = [];
    let index = 0;
    for (const cmd of cmds) {
      const counts: Counts = { spec: 0, nul: 0, refused: 0 };
      for (const w of words) {
        const sel: Sel = { anchor: w.from, head: w.to, shape: "double-click" };
        // A fresh language per state, as each editor has its own: the package's incremental parser keeps
        // the last document it parsed, so sharing one across unrelated states breaks later updates.
        const state = EditorState.create({ doc, extensions: [typstLanguage()], selection: EditorSelection.single(w.from, w.to) });
        const c: Case = { index: index++, gen, sel, cmd, after: "" };
        const [kind, result] = runCase(c, state, failures);
        if (kind === "threw") continue;
        counts[kind]++;
        if (kind !== "spec" || !applySpec(c, state, result, failures)) continue;
        const tsDiag = await diagnose(c.after);
        pending.push(
          (async () => {
            if (tsDiag !== "") return void failures.push(failure(c, "I-3 code or label", `[typst.ts] ${tsDiag}`));
            if (before.problem !== "") return;
            const r = await oracle(c, before);
            if (r) failures.push(failure(c, r.category, r.message));
          })(),
        );
      }
      const pct = words.length === 0 ? 0 : (100 * counts.refused) / words.length;
      lines.push(`double-click ${cmd.name}: words=${words.length} refused=${counts.refused} refusal rate=${pct.toFixed(1)}%`);
      if (counts.refused > DOUBLE_CLICK_LIMIT * words.length) {
        limitProblems.push(`${cmd.name} refuses ${pct.toFixed(1)}% of double-clicked words (limit ${DOUBLE_CLICK_LIMIT * 100}%)`);
      }
    }
    await Promise.all(pending);
    lines.push(`double-click oracle failures: ${failures.length}`);
    for (const cat of CATEGORIES) lines.push(`  double-click ${cat}: ${failures.filter((f) => f.category === cat).length}`);
    lines.push(...setup);
    if (limitProblems.length > 0) lines.push(`double-click refusal limits exceeded: ${limitProblems.join("; ")}`);
    console.log(lines.join("\n"));
    const examples: string[] = [];
    for (const cat of CATEGORIES) {
      for (const f of failures.filter((x) => x.category === cat).slice(0, EXAMPLES)) examples.push(describeFailure(f));
    }
    if (examples.length > 0) console.log(`double-click examples:\n${examples.join("\n")}`);
    const problems = failures.length + limitProblems.length + setup.length;
    if (problems > 0) {
      throw new Error(
        `double-click metric: ${failures.length} oracle failure(s); ${limitProblems.length} refusal limit(s) exceeded; ` +
          `${setup.length} fixture problem(s).\n${lines.join("\n")}`,
      );
    }
    expect(problems).toBe(0);
  },
  240_000,
);
