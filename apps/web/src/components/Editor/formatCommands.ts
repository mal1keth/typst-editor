import { isolateHistory } from "@codemirror/commands";
import { ChangeSet, EditorSelection } from "@codemirror/state";
import type { EditorState, SelectionRange, Text, TransactionSpec } from "@codemirror/state";
import type { FormatRefusal, FormatResult } from "./formatResult";
import { CODE_STATEMENTS, collectBlocks, containerBlocks, validateEdit } from "./formatValidate";
import type { Block, EditPart, EditSpan, Expectation, LineKind, TargetLine } from "./formatValidate";
import { leaves, parseTypst, pathTo } from "./typstSyntax";
import type { Leaf, TNode } from "./typstSyntax";

/**
 * Format commands (D-040): every command builds candidate edits, validates
 * each against the real Typst syntax tree (D-041, formatValidate.ts),
 * dispatches the first valid one, and otherwise returns a refusal (D-039).
 */

export type FormatFn = (state: EditorState) => FormatResult;
export type TypstColour = "red" | "orange" | "green" | "blue" | "purple" | "gray";

export const TYPST_COLOURS: readonly TypstColour[] = ["red", "orange", "green", "blue", "purple", "gray"];

const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;

/** D-002 metadata, shared by every non-null spec. */
function meta(): Pick<TransactionSpec, "userEvent" | "annotations" | "scrollIntoView"> {
  return { userEvent: "input.format", annotations: isolateHistory.of("full"), scrollIntoView: true };
}

function refusal(reason: string): FormatRefusal {
  return { refused: true, reason };
}

function charBefore(doc: Text, pos: number): string {
  if (pos <= 0) return "";
  let start = pos - 1;
  const unit = doc.sliceString(start, pos).charCodeAt(0);
  if (unit >= 0xdc00 && unit <= 0xdfff && start > 0) start -= 1;
  return doc.sliceString(start, pos);
}

function charAfter(doc: Text, pos: number): string {
  if (pos >= doc.length) return "";
  let end = pos + 1;
  const unit = doc.sliceString(pos, end).charCodeAt(0);
  if (unit >= 0xd800 && unit <= 0xdbff && end < doc.length) end += 1;
  return doc.sliceString(pos, end);
}

/** A base word char (D-033(a)). */
function isWord(ch: string): boolean {
  return ch !== "" && WORD_CHAR.test(ch);
}

function isJoiner(ch: string): boolean {
  return ch === "'" || ch === "’" || ch === "_";
}

/** D-033(a): is the char just before pos a word char? */
function wordBefore(doc: Text, pos: number): boolean {
  const ch = charBefore(doc, pos);
  if (isJoiner(ch)) return isWord(charBefore(doc, pos - ch.length)) && isWord(charAfter(doc, pos));
  return isWord(ch);
}

/** D-033(a): is the char at pos a word char? */
function wordAfter(doc: Text, pos: number): boolean {
  const ch = charAfter(doc, pos);
  if (isJoiner(ch)) return isWord(charBefore(doc, pos)) && isWord(charAfter(doc, pos + ch.length));
  return isWord(ch);
}

/** The maximal run of word chars touching pos, or null (D-003 rule 2). */
function wordAround(doc: Text, pos: number): { from: number; to: number } | null {
  if (!wordBefore(doc, pos) && !wordAfter(doc, pos)) return null;
  let from = pos;
  while (wordBefore(doc, from)) from -= charBefore(doc, from).length;
  let to = pos;
  while (wordAfter(doc, to)) to += charAfter(doc, to).length;
  return { from, to };
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** D-044(b): is pos a grapheme-cluster boundary? */
function graphemeBoundary(doc: Text, pos: number): boolean {
  const line = doc.lineAt(pos);
  if (pos === line.from || pos === line.to) return true;
  const offset = pos - line.from;
  for (const seg of GRAPHEMES.segment(line.text)) {
    if (seg.index === offset) return true;
    if (seg.index > offset) return false;
  }
  return false;
}

/** D-044(b): a non-empty selection must start and end on grapheme boundaries. */
function splitsGrapheme(doc: Text, range: { from: number; to: number }): boolean {
  return range.from !== range.to && (!graphemeBoundary(doc, range.from) || !graphemeBoundary(doc, range.to));
}

/** A range from a to b (a <= b) with the direction of `like` (D-030(d)). */
function dirRange(like: SelectionRange, a: number, b: number): SelectionRange {
  return like.anchor > like.head ? EditorSelection.range(b, a) : EditorSelection.range(a, b);
}

/** Maps a range through cs: lower edge forward, upper edge backward, direction kept. */
function mapRange(range: SelectionRange, cs: ChangeSet): SelectionRange {
  if (range.empty) return EditorSelection.cursor(cs.mapPos(range.from, 1));
  const lo = cs.mapPos(range.from, 1);
  const hi = Math.max(lo, cs.mapPos(range.to, -1));
  return dirRange(range, lo, hi);
}

// ---------------------------------------------------------------- candidates

interface Change {
  from: number;
  to: number;
  insert: string;
}

/** One candidate edit for one range, in the coordinates of the original doc. */
interface Edit {
  changes: Change[];
  /** The edit's span in the original doc. */
  from: number;
  to: number;
  expect(span: EditSpan): Expectation;
  select(cs: ChangeSet, span: EditSpan): SelectionRange;
  /** A check the validator can't make; returns a reason to reject the candidate. */
  extraCheck?: (state: EditorState) => string | null;
}

type Outcome =
  | { type: "none" }
  | { type: "refuse"; reason: string }
  | { type: "edit"; edit: Edit }
  /** D-058(a): one edit per block of a selection across blocks; the range is mapped. */
  | { type: "multi"; edits: Edit[] };

function buildParts(cs: ChangeSet, edits: Edit[]): { parts: EditPart[]; spans: EditSpan[] } {
  const spans = edits.map((e) => ({
    beforeFrom: e.from,
    beforeTo: e.to,
    afterFrom: cs.mapPos(e.from, -1),
    afterTo: cs.mapPos(e.to, 1),
  }));
  return { parts: edits.map((e, i) => ({ span: spans[i]!, expect: e.expect(spans[i]!) })), spans };
}

function changeSetOf(state: EditorState, edits: Edit[]): ChangeSet {
  const all = edits.flatMap((e) => e.changes).sort((a, b) => a.from - b.from || a.to - b.to);
  return state.changes(all);
}

/** D-041 on a set of edits applied together. */
function check(state: EditorState, edits: Edit[]): { ok: true } | { ok: false; reason: string } {
  const cs = changeSetOf(state, edits);
  const before = state.doc.toString();
  const after = cs.apply(state.doc).toString();
  const parts = buildParts(cs, edits).parts.sort((a, b) => a.span.beforeFrom - b.span.beforeFrom);
  return validateEdit(before, after, { parts });
}

/** D-040: the first valid candidate, or a refusal. */
function firstValid(state: EditorState, candidates: Edit[]): Outcome {
  let reason = "no candidate";
  for (const c of candidates) {
    const v = check(state, [c]);
    if (v.ok) {
      const why = c.extraCheck?.(state) ?? null;
      if (!why) return { type: "edit", edit: c };
      reason = why;
      continue;
    }
    reason = v.reason;
  }
  return { type: "refuse", reason };
}

/** D-040 point 5: combine every range's edit, validate once, build the spec. */
function finish(state: EditorState, outcomes: Outcome[]): FormatResult {
  const refused = outcomes.find((o) => o.type === "refuse");
  if (refused && refused.type === "refuse") return refusal(refused.reason);
  const edits = outcomes.flatMap((o) => (o.type === "edit" ? [o.edit] : o.type === "multi" ? o.edits : []));
  if (edits.length === 0) return null;
  if (edits.length > 1) {
    const v = check(state, edits);
    if (!v.ok) return refusal(v.reason);
  }
  const cs = changeSetOf(state, edits);
  const { spans } = buildParts(cs, edits);
  let k = 0;
  const ranges = state.selection.ranges.map((r, i) => {
    const o = outcomes[i]!;
    if (o.type === "multi") k += o.edits.length;
    if (o.type !== "edit") return mapRange(r, cs);
    const span = spans[k++]!;
    return o.edit.select(cs, span);
  });
  return {
    changes: cs,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    ...meta(),
  };
}

// ---------------------------------------------------------------- tree helpers

function walk(node: TNode, parent: TNode | null, fn: (n: TNode, parent: TNode | null) => void): void {
  fn(node, parent);
  for (const c of node.children) walk(c, node, fn);
}

/** A node of a command's own kind (D-040 point 1). */
interface OwnNode {
  /** The whole wrapper, including a `;` after a function call's `]`. */
  outerFrom: number;
  outerTo: number;
  /** Ends a selection may have to count as selecting the whole wrapper. */
  exactEnds: number[];
  contentFrom: number;
  contentTo: number;
}

type MarkupKind = "Strong" | "Emph" | "Equation" | "Raw";

function markupNodes(root: TNode, kind: MarkupKind): OwnNode[] {
  const out: OwnNode[] = [];
  walk(root, null, (n) => {
    if (n.kind !== kind || n.children.length < 2) return;
    const first = n.children[0]!;
    const last = n.children[n.children.length - 1]!;
    if (kind === "Strong" && (first.kind !== "Star" || last.kind !== "Star")) return;
    if (kind === "Emph" && (first.kind !== "Underscore" || last.kind !== "Underscore")) return;
    if (kind === "Equation") {
      if (first.kind !== "Dollar" || last.kind !== "Dollar") return;
      if (n.children[1]!.kind === "Space" || n.children[n.children.length - 2]!.kind === "Space") return;
    }
    if (kind === "Raw" && (first.kind !== "RawDelim" || last.kind !== "RawDelim" || first.to - first.from !== 1)) {
      return;
    }
    out.push({
      outerFrom: n.from,
      outerTo: n.to,
      exactEnds: [n.to],
      contentFrom: first.to,
      contentTo: last.from,
    });
  });
  return out;
}

interface CallNode extends OwnNode {
  call: TNode;
}

/** `#name[…]` calls in markup whose only argument is the content block. */
function callNodes(root: TNode, text: string, name: string, plain: boolean): CallNode[] {
  const out: CallNode[] = [];
  walk(root, null, (n) => {
    if (n.kind !== "Markup") return;
    n.children.forEach((hash, i) => {
      if (hash.kind !== "Hash") return;
      const call = n.children[i + 1];
      if (!call || call.kind !== "FuncCall" || call.from !== hash.to) return;
      const ident = call.children[0];
      if (!ident || ident.kind !== "Ident" || text.slice(ident.from, ident.to) !== name) return;
      const args = call.children[call.children.length - 1];
      if (!args || args.kind !== "Args") return;
      if (plain && args.children.length !== 1) return;
      const block = args.children[args.children.length - 1];
      if (!block || block.kind !== "ContentBlock") return;
      const lb = block.children[0];
      const rb = block.children[block.children.length - 1];
      if (!lb || !rb || lb.kind !== "LeftBracket" || rb.kind !== "RightBracket" || lb === rb) return;
      const semi = n.children[i + 2];
      const end = semi && semi.kind === "Semicolon" && semi.from === call.to ? semi.to : call.to;
      out.push({
        call,
        outerFrom: hash.from,
        outerTo: end,
        exactEnds: [call.to, end],
        contentFrom: lb.to,
        contentTo: rb.from,
      });
    });
  });
  return out;
}

// ---------------------------------------------------------------- scope (D-048(a))

/** What the inline commands need to know about the document, parsed once per command. */
interface Ctx {
  text: string;
  root: TNode;
  /** Non-empty leaves in document order. */
  leaves: Leaf[];
  blocks: Block[];
  labels: TNode[];
  /** Line ranges [from, to] that hold a code statement (#set, #show, #let, #import, #include). */
  codeLines: Array<[number, number]>;
  /** Strings that a `#show "…": …` rule replaces. */
  showStrings: string[];
  /** D-053(c): positions of the brackets of content blocks that hold blocks. */
  brackets: number[];
  /** D-058(f): links, references and inline raw: a partial selection in one snaps to all of it. */
  atoms: Array<{ from: number; to: number }>;
}

function context(doc: Text): Ctx {
  const text = doc.toString();
  const root = parseTypst(text);
  const labels: TNode[] = [];
  const codeLines: Array<[number, number]> = [];
  const showStrings: string[] = [];
  const atoms: Array<{ from: number; to: number }> = [];
  walk(root, null, (n, parent) => {
    if (n.kind === "Label") labels.push(n);
    if (n.kind === "Link" || n.kind === "Ref") atoms.push({ from: n.from, to: n.to });
    if (n.kind === "Raw" && !text.slice(n.from, n.to).includes("\n")) atoms.push({ from: n.from, to: n.to });
    if (n.kind === "FuncCall" && parent?.kind === "Markup") {
      const ident = n.children[0];
      const prev = parent.children[parent.children.indexOf(n) - 1];
      if (ident?.kind === "Ident" && text.slice(ident.from, ident.to) === "link" && prev?.kind === "Hash" && prev.to === n.from) {
        atoms.push({ from: prev.from, to: n.to });
      }
    }
    if (CODE_STATEMENTS.has(n.kind)) codeLines.push([doc.lineAt(n.from).from, doc.lineAt(n.to).to]);
    if (n.kind === "ShowRule") {
      const selector = n.children.slice(1).find((c) => c.kind !== "Space" && !c.kind.endsWith("Comment"));
      if (!selector || selector.kind === "Colon") return;
      const src = text.slice(selector.from, selector.to);
      if (selector.kind === "Str") {
        const value = src.slice(1, -1);
        if (value !== "") showStrings.push(value);
      }
    }
  });
  const all = leaves(root).filter((l) => l.from < l.to);
  const brackets = containerBlocks(root, text).flatMap((cb) => [cb.from, cb.to - 1]);
  return { text, root, leaves: all, blocks: collectBlocks(root, text), labels, codeLines, showStrings, brackets, atoms };
}

/** The leaf holding the character at pos, or null. */
function leafAt(ctx: Ctx, pos: number): Leaf | null {
  let lo = 0;
  let hi = ctx.leaves.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ctx.leaves[mid]!.to <= pos) lo = mid + 1;
    else hi = mid;
  }
  const l = ctx.leaves[lo];
  return l && l.from <= pos ? l : null;
}

const isSpace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

interface Target {
  from: number;
  to: number;
  word: boolean;
}

/**
 * D-048(a): the range an inline command acts on, or the reason it refuses.
 * The selection is trimmed, shrunk off labels, and must lie within the content
 * of one paragraph, list or enum item, or heading, away from code statements.
 */
function inlineTarget(ctx: Ctx, doc: Text, range: SelectionRange, expandWord: boolean, snap = false): Target | string {
  const text = ctx.text;
  let from = range.from;
  let to = range.to;
  let word = false;
  if (range.empty) {
    if (/^\s*$/.test(doc.lineAt(range.from).text)) return "the cursor is on a blank line";
    const w = expandWord ? wordAround(doc, range.from) : null;
    if (w) ({ from, to, word } = { ...w, word: true });
    // D-058(g): a cursor outside a word keeps from === to: the command inserts an empty wrapper.
  } else {
    while (from < to && isSpace(text[from])) from++;
    while (to > from && isSpace(text[to - 1])) to--;
    if (from === to) return "the selection holds only whitespace";
    // D-052(a): a start at or inside a line's block marker moves past the marker and its space.
    const line = doc.lineAt(from);
    const m = /^[ \t]*(?:=+|-|\+|\d+\.)(?:[ \t]|$)/.exec(line.text);
    if (m && from < line.from + m[0].length) {
      from = line.from + m[0].length;
      while (from < to && isSpace(text[from])) from++;
      if (from >= to) return "the selection holds only a marker";
    }
  }
  // D-058(f): an edge strictly inside a link, reference or inline raw takes in the whole element.
  if (snap) {
    for (const a of ctx.atoms) {
      if ((a.from < from && from < a.to) || (a.from < to && to < a.to)) {
        from = Math.min(from, a.from);
        to = Math.max(to, a.to);
      }
    }
  }
  // Labels are never wrapped or moved: shrink the target off a label at either end.
  for (const l of ctx.labels) {
    const hit = from === to ? l.from < from && from < l.to : l.from < to && from < l.to;
    if (!hit) continue;
    if (from < l.from && l.to < to) return "a label is inside the selection";
    if (l.from <= from) {
      from = l.to;
      while (from < to && isSpace(text[from])) from++;
    } else {
      to = l.from;
      while (to > from && isSpace(text[to - 1])) to--;
    }
    if (from >= to) return "the selection is a label";
  }
  // A label right after the target would attach to the new wrapper.
  for (const l of ctx.labels) {
    if (l.from < to || !/^[ \t]*$/.test(text.slice(to, l.from)) || from === to) continue;
    const owner = pathTo(ctx.root, l.from, l.to);
    const markup = owner[owner.length - 2];
    const child = markup?.children.find((c) => c.from <= to - 1 && to - 1 < c.to);
    // Inside a heading or item, the label stays on that block; elsewhere it would move to the wrapper.
    const block = child && ["Heading", "ListItem", "EnumItem", "TermItem"].includes(child.kind);
    if (child && !block && (child.children.length === 0 || child.to === to)) return "a label follows the selection";
  }
  if (ctx.codeLines.some(([a, b]) => from <= b && a <= to)) return "the selection touches a code statement";
  // An edge inside an identifier, escape, reference or raw text cuts it in two.
  for (const pos of from === to ? [] : [from, to]) {
    const l = leafAt(ctx, pos);
    if (l && l.from < pos && l.kind !== "Text" && l.kind !== "Space") return `the selection splits a ${l.kind}`;
  }
  // Formatting part of a string that a show rule replaces stops the replacement.
  for (const str of ctx.showStrings) {
    for (let i = text.indexOf(str); i >= 0; i = text.indexOf(str, i + 1)) {
      const splits = (pos: number) => i < pos && pos < i + str.length;
      if (splits(from) || splits(to)) return "the selection splits text that a show rule replaces";
    }
  }
  // One block only.
  // A cursor in the spaces after a block's last word (typing "see " then @) is in the block.
  const end = (b: Block) => (from === to && /^[ \t]*$/.test(text.slice(b.to, to)) ? Math.max(b.to, to) : b.to);
  let block: Block | null = null;
  for (const b of ctx.blocks) {
    if (b.kind !== "x" && b.contentFrom <= from && to <= end(b) && (!block || b.from >= block.from)) block = b;
  }
  if (!block) return "the selection is not inside one paragraph, item or heading";
  const inner = block;
  const crosses = ctx.blocks.some((b) => b !== inner && b.from < to && from < b.to && !(b.contentFrom <= from && to <= b.to));
  if (crosses) return "the selection crosses a block";
  return { from, to, word };
}

interface Piece {
  from: number;
  to: number;
  /** Part of a block's content (false: text outside every block). */
  block: boolean;
}

/**
 * D-058(a): the per-block segments of a selection that spans several lines,
 * or null when it doesn't. Each paragraph, item or heading the selection
 * touches gives the selected part of its content. Text outside every block
 * (a label on its own line, a figure call) is a segment too, so the
 * single-block logic refuses it; on a line with a block segment it joins that
 * segment. Whitespace, block markers and code-statement lines are skipped.
 */
function blockSegments(ctx: Ctx, doc: Text, range: SelectionRange): Array<{ from: number; to: number }> | null {
  const text = ctx.text;
  let from = range.from;
  let to = range.to;
  while (from < to && isSpace(text[from])) from++;
  while (to > from && isSpace(text[to - 1])) to--;
  if (from === to || doc.lineAt(from).number === doc.lineAt(to).number) return null;
  const pieces: Piece[] = [];
  const covered: Array<[number, number]> = [];
  for (const b of ctx.blocks) {
    if (b.kind === "x") continue;
    covered.push([b.from, b.contentFrom]);
    const a = Math.max(from, b.contentFrom);
    const z = Math.min(to, b.to);
    if (a < z) {
      pieces.push({ from: a, to: z, block: true });
      covered.push([a, z]);
    }
  }
  const addGap = (a: number, z: number): void => {
    for (let n = doc.lineAt(a).number; n <= doc.lineAt(z).number; n++) {
      const line = doc.line(n);
      let f = Math.max(a, line.from);
      let t = Math.min(z, line.to);
      while (f < t && isSpace(text[f])) f++;
      while (t > f && isSpace(text[t - 1])) t--;
      if (f >= t) continue;
      if (ctx.codeLines.some(([p, q]) => f <= q && p <= t)) continue;
      pieces.push({ from: f, to: t, block: false });
    }
  };
  covered.sort((a, b) => a[0] - b[0]);
  let pos = from;
  for (const [a, z] of covered) {
    if (pos >= to) break;
    if (z <= pos) continue;
    if (a > pos) addGap(pos, Math.min(a, to));
    pos = Math.max(pos, z);
  }
  if (pos < to) addGap(pos, to);
  pieces.sort((a, b) => a.from - b.from);
  const out: Piece[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    if (last && p.from < last.to) return null; // overlapping blocks: no clean split
    if (last && (!p.block || !last.block) && doc.lineAt(last.to).number === doc.lineAt(p.from).number) {
      last.to = p.to;
      last.block ||= p.block;
    } else out.push({ ...p });
  }
  return out.length > 0 ? out : null;
}

/** What one segment of a selection across blocks offers (D-058(a)). */
interface SegmentPlan {
  /** The segment already has the command's formatting. */
  formatted: boolean;
  /** Candidates that remove it (used when every segment is formatted). */
  undo: Edit[];
  /** Candidates that apply it (used for unformatted segments). */
  apply: Edit[];
}

/**
 * D-058(a): splits a range across blocks into segments, plans each with the
 * single-block logic and combines them: all formatted → undo all, otherwise
 * apply to the unformatted ones. Null when the range isn't across blocks.
 */
function acrossBlocks(
  state: EditorState,
  ctx: Ctx,
  range: SelectionRange,
  snap: boolean,
  plan: (seg: SelectionRange, t: Target) => SegmentPlan,
): Outcome | null {
  const doc = state.doc;
  const segs = blockSegments(ctx, doc, range);
  if (!segs) return null;
  const plans: SegmentPlan[] = [];
  for (const s of segs) {
    const t = inlineTarget(ctx, doc, EditorSelection.range(s.from, s.to), false, snap);
    if (typeof t === "string") return { type: "refuse", reason: t };
    if (splitsGrapheme(doc, t)) return { type: "refuse", reason: "the selection splits a character" };
    plans.push(plan(EditorSelection.range(t.from, t.to), t));
  }
  const all = plans.every((p) => p.formatted);
  const edits: Edit[] = [];
  for (const p of plans) {
    const candidates = all ? p.undo : p.formatted ? [] : p.apply;
    if (candidates.length === 0) continue;
    const o = firstValid(state, candidates);
    if (o.type === "refuse") return o;
    if (o.type === "edit") edits.push(o.edit);
  }
  return edits.length === 0 ? { type: "none" } : { type: "multi", edits };
}

/** The innermost node whose content holds the target (or that a selection exactly covers). */
function innermost<T extends OwnNode>(nodes: T[], t: { from: number; to: number }, exact: boolean): T | null {
  let best: T | null = null;
  for (const n of nodes) {
    const inside = n.contentFrom <= t.from && t.to <= n.contentTo;
    const whole = exact && t.from < t.to && t.from === n.outerFrom && n.exactEnds.includes(t.to);
    if (!inside && !whole) continue;
    if (!best || n.outerTo - n.outerFrom < best.outerTo - best.outerFrom) best = n;
  }
  return best;
}

// ---------------------------------------------------------------- wrap commands

type Form =
  | { form: "markup"; node: MarkupKind; open: string; close: string }
  | { form: "function"; name: string; open: string; close: string };

interface WrapCommand {
  ownMarkup: MarkupKind | null;
  ownFunction: string | null;
  /** D-058(d): the maths function (`bold(x)`) this command uses inside an equation. */
  mathFunction?: string;
  forms: Form[];
  /** D-047(b): forms for an empty cursor outside a word (default: `forms`). */
  emptyForms?: Form[];
}

/** D-040 point 1: remove the wrapper of `node`; the content stays. */
function unwrapEdit(range: SelectionRange, node: OwnNode): Edit {
  const changes: Change[] = [
    { from: node.outerFrom, to: node.contentFrom, insert: "" },
    { from: node.contentTo, to: node.outerTo, insert: "" },
  ];
  return {
    changes,
    from: node.outerFrom,
    to: node.outerTo,
    expect: () => ({ type: "unwrap", contentFrom: node.contentFrom, contentTo: node.contentTo }),
    select: (cs) => mapRange(range, cs),
  };
}

/** D-040 point 2: wrap [from, to] with one form. */
function wrapEdit(range: SelectionRange, from: number, to: number, f: Form): Edit {
  const changes: Change[] =
    from === to
      ? [{ from, to, insert: f.open + f.close }]
      : [
          { from, to: from, insert: f.open },
          { from: to, to, insert: f.close },
        ];
  const closeCore = f.close.endsWith(";") ? f.close.slice(0, -1) : f.close;
  const positions = (span: EditSpan) => {
    const selFrom = span.afterFrom + f.open.length;
    const selTo = selFrom + (to - from);
    return { wrapFrom: span.afterFrom, selFrom, selTo, wrapTo: selTo + closeCore.length };
  };
  return {
    changes,
    from,
    to,
    expect: (span) => {
      const p = positions(span);
      return f.form === "markup"
        ? { type: "wrap", form: "markup", node: f.node, ...p }
        : { type: "wrap", form: "function", name: f.name, ...p };
    },
    select: (_cs, span) => {
      const p = positions(span);
      if (!range.empty) return dirRange(range, p.selFrom, p.selTo);
      return EditorSelection.cursor(p.selFrom + (range.from - from));
    },
  };
}

/** D-058(e): the wrapper of `forms[0]`-style `f` over [from, to], replacing the same-kind `nodes` it absorbs. */
function extendEdit(state: EditorState, nodes: OwnNode[], t: { from: number; to: number }, f: Form): Edit {
  const from = Math.min(t.from, ...nodes.map((n) => n.outerFrom));
  const to = Math.max(t.to, ...nodes.map((n) => n.outerTo));
  const changes: Change[] = [
    ...nodes.flatMap((n) => [
      { from: n.outerFrom, to: n.contentFrom, insert: "" },
      { from: n.contentTo, to: n.outerTo, insert: "" },
    ]),
    { from, to: from, insert: f.open },
    { from: to, to, insert: f.close },
  ];
  const closeCore = f.close.endsWith(";") ? f.close.slice(0, -1) : f.close;
  const removed = nodes.reduce((n, o) => n + (o.contentFrom - o.outerFrom) + (o.outerTo - o.contentTo), 0);
  return {
    changes,
    from,
    to,
    expect: () => ({ type: "replace" }),
    select: (_cs, span) => EditorSelection.range(span.afterFrom + f.open.length, span.afterTo - closeCore.length),
    // The new wrapper must be a plain wrap of the text left after the old delimiters go.
    extraCheck: () => {
      const text = state.doc.toString();
      let mid = text;
      for (const c of [...changes].filter((c) => c.insert === "").sort((a, b) => b.from - a.from)) {
        mid = mid.slice(0, c.from) + mid.slice(c.to);
      }
      const midTo = to - removed;
      const after = mid.slice(0, from) + f.open + mid.slice(from, midTo) + f.close + mid.slice(midTo);
      const selFrom = from + f.open.length;
      const selTo = selFrom + (midTo - from);
      const wrapTo = selTo + closeCore.length;
      const expect: Expectation =
        f.form === "markup"
          ? { type: "wrap", form: "markup", node: f.node, wrapFrom: from, wrapTo, selFrom, selTo }
          : { type: "wrap", form: "function", name: f.name, wrapFrom: from, wrapTo, selFrom, selTo };
      const span = { beforeFrom: from, beforeTo: midTo, afterFrom: from, afterTo: after.length - (mid.length - midTo) };
      const v = validateEdit(mid, after, { parts: [{ span, expect }] });
      return v.ok ? null : v.reason;
    },
  };
}

/** The inline equation whose content holds [from, to], or null. */
function equationAround(root: TNode, from: number, to: number): TNode | null {
  let best: TNode | null = null;
  walk(root, null, (n) => {
    if (n.kind !== "Equation" || n.children.length < 3) return;
    const first = n.children[0]!;
    const last = n.children[n.children.length - 1]!;
    if (first.kind !== "Dollar" || last.kind !== "Dollar" || first.to > from || to > last.from) return;
    if (!best || n.to - n.from < best.to - best.from) best = n;
  });
  return best;
}

/** `name(…)` calls in maths whose only argument is one expression (D-058(d)). */
function mathCallNodes(root: TNode, text: string, name: string): OwnNode[] {
  const out: OwnNode[] = [];
  walk(root, null, (n, parent) => {
    if (n.kind !== "FuncCall" || !parent || (parent.kind !== "Math" && parent.kind !== "Args")) return;
    const ident = n.children[0];
    const args = n.children[n.children.length - 1];
    if (!ident || ident.kind !== "MathIdent" || text.slice(ident.from, ident.to) !== name) return;
    if (!args || args.kind !== "Args" || n.children.length !== 2) return;
    const lp = args.children[0];
    const rp = args.children[args.children.length - 1];
    if (!lp || !rp || lp.kind !== "LeftParen" || rp.kind !== "RightParen" || lp === rp) return;
    if (args.children.some((c) => c.kind === "Comma" || c.kind === "Semicolon" || c.kind === "Named")) return;
    out.push({ outerFrom: n.from, outerTo: n.to, exactEnds: [n.to], contentFrom: lp.to, contentTo: rp.from });
  });
  return out;
}

/** Why [from, to] can't be the argument of a maths function, or null. */
function mathProblem(ctx: Ctx, from: number, to: number): string | null {
  let depth = 0;
  for (const l of ctx.leaves) {
    if (l.to <= from || l.from >= to) continue;
    if (l.kind === "LeftParen") depth++;
    else if (l.kind === "RightParen" && --depth < 0) return "the selection splits a maths call";
    else if (depth === 0 && (l.kind === "Comma" || l.kind === "Semicolon" || l.kind === "Hash")) return `the selection holds a ${l.kind} in maths`;
  }
  if (depth !== 0) return "the selection splits a maths call";
  return null;
}

/** D-058(d): wrap [from, to] in `name(…)` inside maths. */
function mathWrapEdit(state: EditorState, range: SelectionRange, from: number, to: number, name: string): Edit {
  const open = `${name}(`;
  const changes: Change[] =
    from === to
      ? [{ from, to, insert: open + ")" }]
      : [
          { from, to: from, insert: open },
          { from: to, to, insert: ")" },
        ];
  return {
    changes,
    from,
    to,
    expect: () => ({ type: "replace" }),
    select: (_cs, span) => {
      const selFrom = span.afterFrom + open.length;
      if (!range.empty) return dirRange(range, selFrom, selFrom + (to - from));
      return EditorSelection.cursor(selFrom + (range.from - from));
    },
    extraCheck: () => {
      const text = state.doc.toString();
      const after = text.slice(0, from) + open + text.slice(from, to) + ")" + text.slice(to);
      const end = to + open.length + 1;
      const hit = mathCallNodes(parseTypst(after), after, name).find(
        (n) => n.outerFrom === from && n.outerTo === end && n.contentFrom === from + open.length && n.contentTo === end - 1,
      );
      return hit ? null : "the maths call did not parse as one call";
    },
  };
}

function runWrap(state: EditorState, cmd: WrapCommand): FormatResult {
  const doc = state.doc;
  const ctx = context(doc);
  const { text, root } = ctx;
  const own: OwnNode[] = [
    ...(cmd.ownMarkup ? markupNodes(root, cmd.ownMarkup) : []),
    ...(cmd.ownFunction ? callNodes(root, text, cmd.ownFunction, true) : []),
  ];
  const snap = cmd.ownMarkup !== "Equation" && cmd.ownMarkup !== "Raw";
  const mathOwn = cmd.mathFunction ? mathCallNodes(root, text, cmd.mathFunction) : [];
  const outcomes = state.selection.ranges.map((range): Outcome => {
    const t = inlineTarget(ctx, doc, range, true, snap);
    if (typeof t === "string") {
      // D-058(a): maths across blocks stays refused.
      const split =
        cmd.ownMarkup === "Equation"
          ? null
          : acrossBlocks(state, ctx, range, snap, (seg, st) => {
              const n = innermost(own, st, true);
              return n
                ? { formatted: true, undo: [unwrapEdit(seg, n)], apply: [] }
                : { formatted: false, undo: [], apply: cmd.forms.map((f) => wrapEdit(seg, st.from, st.to, f)) };
            });
      return split ?? { type: "refuse", reason: t };
    }
    if (splitsGrapheme(doc, t)) return { type: "refuse", reason: "the selection splits a character" };
    // D-058(d): bold, italic and underline in maths are maths functions.
    if (cmd.mathFunction && equationAround(root, t.from, t.to)) {
      const call = innermost(mathOwn, t, true);
      if (call) return firstValid(state, [unwrapEdit(range, call)]);
      const why = mathProblem(ctx, t.from, t.to);
      if (why) return { type: "refuse", reason: why };
      if (text.charAt(t.to) === "(") return { type: "refuse", reason: "the selection is a maths function's name" };
      return firstValid(state, [mathWrapEdit(state, range, t.from, t.to, cmd.mathFunction)]);
    }
    const node = innermost(own, t, true);
    if (node) return firstValid(state, [unwrapEdit(range, node)]);
    const forms = t.from === t.to && cmd.emptyForms ? cmd.emptyForms : cmd.forms;
    // D-058(e): a selection partly inside wrappers of this kind (or around them) extends them to the union.
    const partial = own.filter((n) => n.outerFrom < t.to && t.from < n.outerTo);
    if (partial.length > 0) {
      const nodes = partial.filter((n) => !partial.some((o) => o !== n && o.outerFrom <= n.outerFrom && n.outerTo <= o.outerTo));
      const from = Math.min(t.from, ...nodes.map((n) => n.outerFrom));
      const to = Math.max(t.to, ...nodes.map((n) => n.outerTo));
      if (nodes.length === 1 && from === nodes[0]!.outerFrom && to === nodes[0]!.outerTo) return { type: "none" };
      return firstValid(
        state,
        forms.map((f) => extendEdit(state, nodes, t, f)),
      );
    }
    return firstValid(
      state,
      forms.map((f) => wrapEdit(range, t.from, t.to, f)),
    );
  });
  // D-058(e): two ranges may reach the same wrapper; their edits would overlap.
  const spans = outcomes.flatMap((o) => (o.type === "edit" ? [o.edit] : [])).sort((a, b) => a.from - b.from || a.to - b.to);
  if (spans.some((e, i) => i > 0 && e.from < spans[i - 1]!.to)) return refusal("two selections reach the same wrapper");
  return finish(state, outcomes);
}

const MARKUP_COMMANDS: Record<string, WrapCommand> = {
  "*": {
    ownMarkup: "Strong",
    ownFunction: "strong",
    mathFunction: "bold",
    forms: [
      { form: "markup", node: "Strong", open: "*", close: "*" },
      { form: "function", name: "strong", open: "#strong[", close: "];" },
    ],
    // D-047(b): `**` warns "no text within stars".
    emptyForms: [
      { form: "function", name: "strong", open: "#strong[", close: "]" },
      { form: "function", name: "strong", open: "#strong[", close: "];" },
    ],
  },
  _: {
    ownMarkup: "Emph",
    ownFunction: "emph",
    mathFunction: "italic",
    forms: [
      { form: "markup", node: "Emph", open: "_", close: "_" },
      { form: "function", name: "emph", open: "#emph[", close: "];" },
    ],
    // D-047(b): `__` warns "no text within underscores".
    emptyForms: [
      { form: "function", name: "emph", open: "#emph[", close: "]" },
      { form: "function", name: "emph", open: "#emph[", close: "];" },
    ],
  },
  $: { ownMarkup: "Equation", ownFunction: null, forms: [{ form: "markup", node: "Equation", open: "$", close: "$" }] },
  "`": { ownMarkup: "Raw", ownFunction: null, forms: [{ form: "markup", node: "Raw", open: "`", close: "`" }] },
};

/** Bold (`*`), italic (`_`), math (`$`) or inline raw (`` ` ``). */
export function toggleMarkup(state: EditorState, open: string, close: string): FormatResult {
  const cmd = open === close ? MARKUP_COMMANDS[open] : undefined;
  if (!cmd) return refusal(`unsupported marker ${open}`);
  return runWrap(state, cmd);
}

export function toggleFunction(state: EditorState, name: string): FormatResult {
  const open = `#${name}[`;
  return runWrap(state, {
    ownMarkup: null,
    ownFunction: name,
    mathFunction: name === "underline" ? "underline" : undefined,
    forms: [
      { form: "function", name, open, close: "]" },
      { form: "function", name, open, close: "];" },
    ],
  });
}

interface ColourNode extends OwnNode {
  identFrom: number;
  identTo: number;
  colour: string;
}

/** `#text(fill: C)[…]` calls with one of the bar's colours. */
function colourNodes(root: TNode, text: string): ColourNode[] {
  const out: ColourNode[] = [];
  for (const n of callNodes(root, text, "text", false)) {
    const args = n.call.children[n.call.children.length - 1]!;
    const kinds = args.children.map((c) => c.kind);
    if (kinds.join(",") !== "LeftParen,Named,RightParen,ContentBlock") continue;
    const named = args.children[1]!;
    const key = named.children[0];
    const value = named.children[named.children.length - 1];
    if (!key || !value || text.slice(key.from, key.to) !== "fill" || value.kind !== "Ident") continue;
    const colour = text.slice(value.from, value.to);
    if (!(TYPST_COLOURS as readonly string[]).includes(colour)) continue;
    out.push({ ...n, identFrom: value.from, identTo: value.to, colour });
  }
  return out;
}

export function setTextColour(state: EditorState, colour: TypstColour): FormatResult {
  const doc = state.doc;
  const ctx = context(doc);
  const wrappers = colourNodes(ctx.root, ctx.text);
  const open = `#text(fill: ${colour})[`;
  const forms: Form[] = [
    { form: "function", name: "text", open, close: "]" },
    { form: "function", name: "text", open, close: "];" },
  ];
  const recolour = (range: SelectionRange, node: ColourNode): Edit => ({
    changes: [{ from: node.identFrom, to: node.identTo, insert: colour }],
    from: node.identFrom,
    to: node.identTo,
    expect: () => ({ type: "replace" }),
    select: (cs) => mapRange(range, cs),
  });
  const outcomes = state.selection.ranges.map((range): Outcome => {
    const t = inlineTarget(ctx, doc, range, true, true);
    if (typeof t === "string") {
      // D-058(a): colour never unformats; each segment is recoloured or wrapped.
      const split = acrossBlocks(state, ctx, range, true, (seg, st) => {
        const n = innermost(wrappers, st, true);
        if (n && n.colour === colour) return { formatted: true, undo: [], apply: [] };
        if (n) return { formatted: false, undo: [], apply: [recolour(seg, n)] };
        return { formatted: false, undo: [], apply: forms.map((f) => wrapEdit(seg, st.from, st.to, f)) };
      });
      return split ?? { type: "refuse", reason: t };
    }
    if (splitsGrapheme(doc, t)) return { type: "refuse", reason: "the selection splits a character" };
    // D-040 point 2 / D-027: inside an existing colour wrapper, replace only the colour.
    const node = innermost(wrappers, t, false);
    if (node) {
      if (node.colour === colour) return { type: "none" };
      return firstValid(state, [recolour(range, node)]);
    }
    return firstValid(
      state,
      forms.map((f) => wrapEdit(range, t.from, t.to, f)),
    );
  });
  return finish(state, outcomes);
}

// ---------------------------------------------------------------- line commands

/** Touched line numbers (1-based), merged and ascending (D-004). */
function touchedLines(state: EditorState): number[] {
  const doc = state.doc;
  const set = new Set<number>();
  for (const r of state.selection.ranges) {
    const first = doc.lineAt(r.from);
    const last = doc.lineAt(r.to);
    for (let n = first.number; n <= last.number; n++) {
      const line = doc.line(n);
      if (n === last.number && r.to === line.from && r.to > r.from) continue;
      set.add(n);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/** A run of consecutive target lines, and its blank-line sides (D-058(b)). */
interface LineGroup {
  first: { from: number; to: number };
  last: { from: number; to: number };
  lines: number[];
  /** A blank line is inserted before the first line / after the last line. */
  before: boolean;
  after: boolean;
}

/**
 * D-040 point 3: one candidate. `targets` maps a changed line number to the
 * kind it must have afterwards; extra parts (fences) are validated with it.
 * D-058(b): when the edit makes a target line's text join a neighbouring
 * block, a blank line is inserted on the joining side (the fewest sides that
 * validate), and the edit is validated again.
 */
function lineCommand(
  state: EditorState,
  changes: Change[],
  targets: Map<number, LineKind>,
  extra: Array<{ from: number; to: number; expect: (cs: ChangeSet) => Expectation }> = [],
): FormatResult {
  if (changes.length === 0) return null;
  const doc = state.doc;
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to);
  const marks = state.changes(sorted);
  const nums = [...targets.keys()].sort((a, b) => a - b);
  const groups: LineGroup[] = [];
  let i = 0;
  while (i < nums.length) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j]! + 1) j++;
    groups.push({ first: doc.line(nums[i]!), last: doc.line(nums[j]!), lines: nums.slice(i, j + 1), before: false, after: false });
    i = j + 1;
  }
  const attempt = (gs: LineGroup[]): { cs: ChangeSet; v: ReturnType<typeof validateEdit>; map: (p: number, assoc: -1 | 1) => number } => {
    // Blank lines, in the coordinates after the marker changes.
    const ins: Change[] = [];
    const startsAt = new Set<number>();
    const endsAt = new Set<number>();
    for (const g of gs) {
      if (g.before) {
        const at = marks.mapPos(g.first.from, -1);
        ins.push({ from: at, to: at, insert: "\n" });
        startsAt.add(at);
      }
      if (g.after) {
        const at = marks.mapPos(g.last.to, 1);
        ins.push({ from: at, to: at, insert: "\n" });
        endsAt.add(at);
      }
    }
    const blanks = ChangeSet.of(ins, marks.newLength);
    const cs = marks.compose(blanks);
    // A position at a blank line's insertion point stays on the target line's side.
    const map = (p: number, assoc: -1 | 1): number => {
      const m = marks.mapPos(p, assoc);
      return blanks.mapPos(m, startsAt.has(m) ? 1 : endsAt.has(m) ? -1 : assoc);
    };
    const parts: EditPart[] = gs.map((g) => {
      const lines: TargetLine[] = g.lines.map((n) => {
        const l = doc.line(n);
        return { beforeFrom: l.from, beforeTo: l.to, afterFrom: map(l.from, -1), afterTo: map(l.to, 1), kind: targets.get(n)! };
      });
      // The span holds the blank lines, so text outside it keeps its offsets.
      const afterFrom = blanks.mapPos(marks.mapPos(g.first.from, -1), -1);
      const afterTo = blanks.mapPos(marks.mapPos(g.last.to, 1), 1);
      return { span: { beforeFrom: g.first.from, beforeTo: g.last.to, afterFrom, afterTo }, expect: { type: "lines", lines } };
    });
    for (const x of extra) {
      parts.push({
        span: { beforeFrom: x.from, beforeTo: x.to, afterFrom: cs.mapPos(x.from, -1), afterTo: cs.mapPos(x.to, 1) },
        expect: x.expect(cs),
      });
    }
    parts.sort((a, b) => a.span.beforeFrom - b.span.beforeFrom);
    return { cs, v: validateEdit(doc.toString(), cs.apply(doc).toString(), { parts }), map };
  };
  let result = attempt(groups);
  if (!result.v.ok && extra.length === 0 && /joins text of two blocks/.test(result.v.reason)) {
    const fixed = withBlankLines(doc, groups, attempt);
    if (fixed) result = fixed;
  }
  if (!result.v.ok) return refusal(result.v.reason);
  const { cs, map } = result;
  const ranges = state.selection.ranges.map((r) => {
    if (r.empty) return EditorSelection.cursor(map(r.from, 1));
    const lo = map(r.from, 1);
    return dirRange(r, lo, Math.max(lo, map(r.to, -1)));
  });
  return { changes: cs, selection: EditorSelection.create(ranges, state.selection.mainIndex), ...meta() };
}

/** Most blank-line sides tried one subset at a time; beyond it, all sides at once. */
const MAX_SIDES = 4;

/**
 * D-058(b): the first valid attempt with blank lines on the fewest sides. A
 * side is a candidate when the neighbouring line exists and isn't blank.
 */
function withBlankLines<R extends { v: { ok: boolean } }>(doc: Text, groups: LineGroup[], attempt: (gs: LineGroup[]) => R): R | null {
  const sides: Array<{ g: number; side: "before" | "after" }> = [];
  groups.forEach((g, k) => {
    const prev = g.first.from > 0 ? doc.lineAt(g.first.from - 1) : null;
    const next = g.last.to < doc.length ? doc.lineAt(g.last.to + 1) : null;
    if (prev && !/^\s*$/.test(prev.text)) sides.push({ g: k, side: "before" });
    if (next && !/^\s*$/.test(next.text)) sides.push({ g: k, side: "after" });
  });
  if (sides.length === 0) return null;
  const subsets: number[] = [];
  if (sides.length <= MAX_SIDES) {
    for (let m = 1; m < 1 << sides.length; m++) subsets.push(m);
    subsets.sort((a, b) => popcount(a) - popcount(b) || a - b);
  } else subsets.push(-1);
  for (const m of subsets) {
    const gs = groups.map((g) => ({ ...g, before: false, after: false }));
    sides.forEach((s, k) => {
      if (m === -1 || m & (1 << k)) gs[s.g]![s.side] = true;
    });
    const r = attempt(gs);
    if (r.v.ok) return r;
  }
  return null;
}

function popcount(m: number): number {
  let n = 0;
  for (; m; m &= m - 1) n++;
  return n;
}

const HEADING_LINE = /^(\s*)(=+)(?=\s|$)/;
const LIST_LINE = /^(\s*)(-|\+|\d+\.)(?=\s|$)/;
const TERM_LINE = /^\s*\/\s/;

/**
 * D-048(b), D-051(c): a line command never touches a code statement line, a
 * raw block, a figure or a display equation, and never moves a label (unless
 * a heading only changes level). Returns the reason, or null.
 */
function lineRefusal(
  ctx: Ctx,
  lines: Array<{ from: number; to: number }>,
  keepsLabels: (l: { from: number; to: number }) => boolean,
  wholeBlocks = false,
): string | null {
  for (const l of lines) {
    if (ctx.codeLines.some(([a, b]) => l.from <= b && a <= l.to)) return "the line holds a code statement";
    // D-058(h): a line wholly inside a paragraph, item or heading in the content of a figure, `#block[…]`
    // and the like is an ordinary line.
    const inner = (x: Block) =>
      ctx.blocks.some(
        (i) =>
          i.kind !== "x" &&
          x.from < i.from &&
          i.to <= x.to &&
          i.scope.startsWith(x.scope + "/") &&
          i.from <= l.to &&
          l.from <= i.to &&
          /^\s*$/.test(ctx.text.slice(l.from, Math.max(l.from, i.from))) &&
          /^\s*$/.test(ctx.text.slice(Math.min(l.to, i.to), l.to)),
      );
    // With wholeBlocks, a block that lies within the line is fine (D-058: `- $ x $` is an item holding it).
    const partOf = (b: Block) =>
      b.kind === "x" && b.from <= l.to && l.from <= b.to && !inner(b) && !(wholeBlocks && l.from <= b.from && b.to <= l.to);
    if (ctx.blocks.some(partOf)) return "the line is part of a raw block, figure or equation";
    if (ctx.brackets.some((p) => l.from <= p && p < l.to)) return "the line holds a content block's bracket";
    if (!keepsLabels(l) && ctx.labels.some((x) => l.from <= x.from && x.to <= l.to)) return "the line holds a label";
  }
  return null;
}

export function setHeading(state: EditorState, level: 0 | 1 | 2 | 3): FormatResult {
  const ctx = context(state.doc);
  const lines = touchedLines(state);
  const multi = lines.length > 1;
  const kind: LineKind = level > 0 ? { type: "heading", level } : { type: "plain" };
  const changes: Change[] = [];
  const targets = new Map<number, LineKind>();
  const changed: Array<{ from: number; to: number; heading: boolean }> = [];
  for (const n of lines) {
    const line = state.doc.line(n);
    if (multi && /^\s*$/.test(line.text)) continue;
    const m = HEADING_LINE.exec(line.text);
    if (!m && level === 0) continue;
    if (!m && (LIST_LINE.test(line.text) || TERM_LINE.test(line.text))) return refusal("the line is a list item");
    if (m) {
      // D-048(b): only the `=` run changes; level 0 also drops one following space.
      const at = line.from + m[1]!.length;
      const eq = m[2]!.length;
      if (eq === level) continue;
      if (level > 0) changes.push({ from: at, to: at + eq, insert: "=".repeat(level) });
      else changes.push({ from: at, to: at + eq + (/\s/.test(line.text.charAt(m[1]!.length + eq)) ? 1 : 0), insert: "" });
    } else {
      const at = line.from + /^\s*/.exec(line.text)![0].length;
      changes.push({ from: at, to: at, insert: "=".repeat(level) + " " });
    }
    targets.set(n, kind);
    changed.push({ from: line.from, to: line.to, heading: m !== null && level > 0 });
  }
  const why = lineRefusal(ctx, changed, (l) => changed.find((c) => c.from === l.from)!.heading);
  if (why) return refusal(why);
  return lineCommand(state, changes, targets);
}

export function toggleList(state: EditorState, marker: "-" | "+"): FormatResult {
  const ctx = context(state.doc);
  const lines = touchedLines(state).map((n) => state.doc.line(n));
  const targets = lines.filter((l) => !/^\s*$/.test(l.text));
  const insert = marker + " ";
  const listKind: LineKind = marker === "-" ? { type: "list" } : { type: "enum" };
  const changes: Change[] = [];
  const kinds = new Map<number, LineKind>();
  if (targets.length === 0) {
    for (const l of lines) {
      changes.push({ from: l.from, to: l.from, insert });
      kinds.set(l.number, listKind);
    }
  } else {
    // D-058(c): a list on a heading or term line prefixes the marker, as
    // typst.app does: `- = Title` is a list item holding the heading.
    const why = lineRefusal(ctx, targets, () => false, true);
    if (why) return refusal(why);
    const escaped = marker.replace(/[-+]/g, "\\$&");
    const removeRe = new RegExp(`^\\s*${escaped}(?:\\s|$)`);
    if (targets.every((l) => removeRe.test(l.text))) {
      for (const l of targets) {
        const indent = /^\s*/.exec(l.text)![0].length;
        const hasSpace = /\s/.test(l.text.charAt(indent + 1));
        const cut = indent + (hasSpace ? 2 : 1);
        changes.push({ from: l.from + indent, to: l.from + cut, insert: "" });
        // D-058(c) undone: `- = Title` off leaves the heading.
        const h = HEADING_LINE.exec(l.text.slice(cut));
        kinds.set(l.number, h ? { type: "heading", level: h[2]!.length } : { type: "plain" });
      }
    } else {
      for (const l of targets) {
        const m = LIST_LINE.exec(l.text);
        if (m) {
          // D-048(b): only the marker token changes; the space after it stays.
          const at = l.from + m[1]!.length;
          if (m[2] === marker) continue;
          changes.push({ from: at, to: at + m[2]!.length, insert: marker });
        } else {
          const indent = /^\s*/.exec(l.text)![0].length;
          changes.push({ from: l.from + indent, to: l.from + indent, insert });
        }
        kinds.set(l.number, listKind);
      }
    }
  }
  return lineCommand(state, changes, kinds);
}

/** A fenced raw block whose fences sit on their own lines. */
interface Fence {
  openFrom: number;
  openTo: number;
  closeFrom: number;
  closeTo: number;
  /** Lines strictly between the fences. */
  firstLine: number;
  lastLine: number;
}

function fences(doc: Text, root: TNode): Fence[] {
  const out: Fence[] = [];
  walk(root, null, (n) => {
    const first = n.children[0];
    const last = n.children[n.children.length - 1];
    if (n.kind !== "Raw" || !first || !last || first === last) return;
    if (first.kind !== "RawDelim" || first.to - first.from < 3 || last.kind !== "RawDelim") return;
    const open = doc.lineAt(n.from);
    const close = doc.lineAt(n.to);
    if (open.number >= close.number) return;
    if (!/^[ \t]*$/.test(doc.sliceString(open.from, n.from))) return;
    if (!/^`{3,}[^\s`]*[ \t]*$/.test(doc.sliceString(n.from, open.to))) return;
    if (!/^[ \t]*`{3,}$/.test(doc.sliceString(close.from, n.to)) || n.to !== close.to) return;
    out.push({
      openFrom: open.from,
      openTo: open.to,
      closeFrom: close.from,
      closeTo: close.to,
      firstLine: open.number + 1,
      lastLine: close.number - 1,
    });
  });
  return out;
}

export function toggleRaw(state: EditorState): FormatResult {
  const doc = state.doc;
  // Line spans (1-based, inclusive) of every non-empty multi-line range.
  const spans: Array<[number, number]> = [];
  for (const r of state.selection.ranges) {
    if (r.empty) continue;
    const first = doc.lineAt(r.from);
    const last = doc.lineAt(r.to);
    if (first.number === last.number) continue;
    const lastN = r.to === last.from ? last.number - 1 : last.number;
    spans.push([first.number, lastN]);
  }
  if (spans.length === 0) return toggleMarkup(state, "`", "`");
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const s of spans) {
    const top = merged[merged.length - 1];
    if (top && s[0] <= top[1]) top[1] = Math.max(top[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  const ctx = context(doc);
  const root = ctx.root;
  const blocks = fences(doc, root);
  const changes: Change[] = [];
  const extra: Array<{ from: number; to: number; expect: (cs: ChangeSet) => Expectation }> = [];
  for (const [a, b] of merged) {
    const first = doc.line(a);
    const last = doc.line(b);
    // D-040 point 3: unfence only when the lines lie in one fenced Raw node.
    const fence = blocks.find((f) => f.firstLine <= a && b <= f.lastLine);
    if (fence) {
      changes.push({ from: fence.openFrom, to: fence.openTo + 1, insert: "" });
      changes.push({ from: fence.closeFrom - 1, to: fence.closeTo, insert: "" });
      extra.push({ from: fence.openFrom, to: fence.closeTo, expect: () => ({ type: "unfence" }) });
      continue;
    }
    const inRaw = pathKinds(root, first.from, last.to).includes("Raw");
    if (inRaw) return refusal("the lines are inside raw text");
    // A fence would hide code statements, labels and block elements in raw text.
    const why = lineRefusal(ctx, [{ from: first.from, to: last.to }], () => false);
    if (why) return refusal(why);
    changes.push({ from: first.from, to: first.from, insert: "```\n" });
    changes.push({ from: last.to, to: last.to, insert: "\n```" });
    extra.push({
      from: first.from,
      to: last.to,
      expect: (cs) => ({ type: "fence", rawFrom: cs.mapPos(first.from, -1), rawTo: cs.mapPos(last.to, 1) }),
    });
  }
  return lineCommand(state, changes, new Map(), extra);
}

/** Kinds of every node that contains [from, to]. */
function pathKinds(root: TNode, from: number, to: number): string[] {
  const out: string[] = [];
  let cur: TNode | undefined = root;
  while (cur) {
    out.push(cur.kind);
    cur = cur.children.find((c) => c.from <= from && to <= c.to && !(c.from === from && c.to === from));
  }
  return out;
}

// ---------------------------------------------------------------- references

/** "maths", "raw text" or "a code string" when [from, to] lies in or partly overlaps one (not when it covers it whole). */
function insideMathsOrRaw(root: TNode, from: number, to: number): string | null {
  let found: string | null = null;
  walk(root, null, (n) => {
    if (found || (n.kind !== "Equation" && n.kind !== "Raw" && n.kind !== "Str")) return;
    const overlaps = from === to ? n.from < from && from < n.to : n.from < to && from < n.to;
    if (overlaps && !(from <= n.from && n.to <= to)) found = n.kind === "Equation" ? "maths" : n.kind === "Raw" ? "raw text" : "a code string";
  });
  return found;
}

export function insertReference(state: EditorState, label: string | null): FormatResult {
  const doc = state.doc;
  const ctx = context(doc);
  const outcomes = state.selection.ranges.map((range): Outcome => {
    const t = inlineTarget(ctx, doc, range, false);
    if (typeof t === "string") return { type: "refuse", reason: t };
    if (splitsGrapheme(doc, t)) return { type: "refuse", reason: "the selection splits a character" };
    const inside = insideMathsOrRaw(ctx.root, t.from, t.to);
    if (inside) return { type: "refuse", reason: `a reference can't go inside ${inside}` };
    const afterAt = charBefore(doc, t.from) === "@";
    if (afterAt && label === null) return { type: "none" }; // nothing to insert
    const base = afterAt ? label! : "@" + (label ?? "");
    const pre = !afterAt && wordBefore(doc, t.from) ? " " : "";
    const post = wordAfter(doc, t.to) ? " " : "";
    return firstValid(state, [
      {
        changes: [{ from: t.from, to: t.to, insert: pre + base + post }],
        // After a typed @, the @ becomes part of the reference: it is in the edit's span.
        from: afterAt ? t.from - 1 : t.from,
        to: t.to,
        expect: () => ({ type: "insert" }),
        select: (_cs, span) =>
          EditorSelection.cursor(span.afterFrom + (afterAt ? 1 : 0) + pre.length + base.length),
      },
    ]);
  });
  return finish(state, outcomes);
}

/** D-030(f): blank out comments and raw text so labels inside them are ignored. */
function blankNonMarkup(text: string): string {
  return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ");
}

export function findLabels(text: string): string[] {
  const seen = new Set<string>();
  for (const m of blankNonMarkup(text).matchAll(/<([\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_\-.:]*)>/gu)) {
    seen.add(m[1]!);
    if (seen.size >= 50) break;
  }
  return [...seen];
}

export const bold: FormatFn = (s) => toggleMarkup(s, "*", "*");
export const italic: FormatFn = (s) => toggleMarkup(s, "_", "_");
export const underline: FormatFn = (s) => toggleFunction(s, "underline");
export const strike: FormatFn = (s) => toggleFunction(s, "strike");
export const highlight: FormatFn = (s) => toggleFunction(s, "highlight");
export const superscript: FormatFn = (s) => toggleFunction(s, "super");
export const subscript: FormatFn = (s) => toggleFunction(s, "sub");
export const smallCaps: FormatFn = (s) => toggleFunction(s, "smallcaps");
export const math: FormatFn = (s) => toggleMarkup(s, "$", "$");
