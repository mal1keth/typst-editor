import { isolateHistory } from "@codemirror/commands";
import { ChangeSet, EditorSelection } from "@codemirror/state";
import type { EditorState, SelectionRange, Text, TransactionSpec } from "@codemirror/state";
import type { FormatRefusal, FormatResult } from "./formatResult";
import { CODE_STATEMENTS, collectBlocks, containerBlocks, leafAt, parseBefore, validateEdit } from "./formatValidate";
import type { Block, EditPart, EditSpan, Expectation, LineKind, TargetLine, Validation } from "./formatValidate";
import { isDisplayEquation, leaves, parseTypst, pathTo, trailingContent, walk } from "./typstSyntax";
import type { Leaf, TNode } from "./typstSyntax";

/**
 * Format commands (D-040): every command builds candidate edits, validates
 * each against the real Typst syntax tree (D-041, formatValidate.ts),
 * dispatches the first valid one, and otherwise returns a refusal (D-039).
 */

export type FormatFn = (state: EditorState) => FormatResult;
export type HeadingLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type TypstColour = "red" | "orange" | "green" | "blue" | "purple" | "gray";

export const TYPST_COLOURS: readonly TypstColour[] = ["red", "orange", "green", "blue", "purple", "gray"];

const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;

/** D-002 metadata, shared by every non-null spec. */
const META: Pick<TransactionSpec, "userEvent" | "annotations" | "scrollIntoView"> = {
  userEvent: "input.format",
  annotations: isolateHistory.of("full"),
  scrollIntoView: true,
};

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

interface PositionMap {
  mapPos(pos: number, assoc: -1 | 1): number;
}

/** Maps a range through cs: lower edge forward, upper edge backward, direction kept. */
function mapRange(range: SelectionRange, cs: PositionMap): SelectionRange {
  const lo = cs.mapPos(range.from, 1);
  if (range.empty) return EditorSelection.cursor(lo);
  return dirRange(range, lo, Math.max(lo, cs.mapPos(range.to, -1)));
}

function isBlank(text: string): boolean {
  return text.trim() === "";
}

/** [from, to] without the whitespace at its ends (empty when it holds nothing else). */
function trimmed(text: string, from: number, to: number): { from: number; to: number } {
  while (from < to && isBlank(text.charAt(from))) from++;
  while (to > from && isBlank(text.charAt(to - 1))) to--;
  return { from, to };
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
  extraCheck?: () => string | null;
}

type Outcome =
  | { type: "none" }
  | { type: "refuse"; reason: string }
  | { type: "edit"; edit: Edit }
  /** D-058(a): one edit per block of a selection across blocks; the range is mapped. */
  | { type: "multi"; edits: Edit[] };

function refuse(reason: string): Outcome {
  return { type: "refuse", reason };
}

/** [from, to] and where it is after cs, with the text inserted at its ends. */
function spanIn(cs: ChangeSet, from: number, to: number): EditSpan {
  return { beforeFrom: from, beforeTo: to, afterFrom: cs.mapPos(from, -1), afterTo: cs.mapPos(to, 1) };
}

function changeSetOf(state: EditorState, edits: Edit[]): ChangeSet {
  const all = edits.flatMap((e) => e.changes).sort((a, b) => a.from - b.from || a.to - b.to);
  return state.changes(all);
}

/** D-041 on a set of edits applied together. */
function check(state: EditorState, edits: Edit[]): Validation {
  const cs = changeSetOf(state, edits);
  const before = state.doc.toString();
  const after = cs.apply(state.doc).toString();
  const parts = edits
    .map((e) => {
      const span = spanIn(cs, e.from, e.to);
      return { span, expect: e.expect(span) };
    })
    .sort((a, b) => a.span.beforeFrom - b.span.beforeFrom);
  return validateEdit(before, after, { parts });
}

/** D-040: the first valid candidate, or a refusal. */
function firstValid(state: EditorState, candidates: Edit[]): Outcome {
  let reason = "no candidate";
  for (const c of candidates) {
    const v = check(state, [c]);
    const why = v.ok ? (c.extraCheck?.() ?? null) : v.reason;
    if (why === null) return { type: "edit", edit: c };
    reason = why;
  }
  return refuse(reason);
}

/** D-040 point 5: combine every range's edit, validate once, build the spec. */
function finish(state: EditorState, outcomes: Outcome[]): FormatResult {
  const refused = outcomes.find((o) => o.type === "refuse");
  if (refused?.type === "refuse") return refusal(refused.reason);
  const edits = outcomes.flatMap((o) => (o.type === "edit" ? [o.edit] : o.type === "multi" ? o.edits : []));
  if (edits.length === 0) return null;
  if (edits.length > 1) {
    const v = check(state, edits);
    if (!v.ok) return refusal(v.reason);
  }
  const cs = changeSetOf(state, edits);
  const ranges = state.selection.ranges.map((r, i) => {
    const o = outcomes[i]!;
    return o.type === "edit" ? o.edit.select(cs, spanIn(cs, o.edit.from, o.edit.to)) : mapRange(r, cs);
  });
  return {
    changes: cs,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    ...META,
  };
}

// ---------------------------------------------------------------- tree helpers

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

const DELIMITER: Record<MarkupKind, string> = { Strong: "Star", Emph: "Underscore", Equation: "Dollar", Raw: "RawDelim" };

function markupNodes(root: TNode, kind: MarkupKind): OwnNode[] {
  const out: OwnNode[] = [];
  walk(root, (n) => {
    if (n.kind !== kind || n.children.length < 2) return;
    const first = n.children[0]!;
    const last = n.children.at(-1)!;
    if (first.kind !== DELIMITER[kind] || last.kind !== DELIMITER[kind]) return;
    if (isDisplayEquation(n) || (kind === "Raw" && first.to - first.from !== 1)) return;
    out.push({ outerFrom: n.from, outerTo: n.to, exactEnds: [n.to], contentFrom: first.to, contentTo: last.from });
  });
  return out;
}

interface CallNode extends OwnNode {
  call: TNode;
}

/** `#name[…]` calls in markup that end with a content block (with `plain`, their only argument). */
function callNodes(root: TNode, text: string, name: string, plain: boolean): CallNode[] {
  const out: CallNode[] = [];
  walk(root, (n) => {
    if (n.kind !== "Markup") return;
    n.children.forEach((hash, i) => {
      if (hash.kind !== "Hash") return;
      const call = n.children[i + 1];
      if (call?.kind !== "FuncCall" || call.from !== hash.to) return;
      const ident = call.children[0];
      if (ident?.kind !== "Ident" || text.slice(ident.from, ident.to) !== name) return;
      const content = trailingContent(call);
      if (!content || (plain && call.children.at(-1)!.children.length !== 1)) return;
      const semi = n.children[i + 2];
      const end = semi?.kind === "Semicolon" && semi.from === call.to ? semi.to : call.to;
      out.push({
        call,
        outerFrom: hash.from,
        outerTo: end,
        exactEnds: [call.to, end],
        contentFrom: content.from,
        contentTo: content.to,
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
  const root = parseBefore(text);
  const labels: TNode[] = [];
  const codeLines: Array<[number, number]> = [];
  const showStrings: string[] = [];
  const atoms: Array<{ from: number; to: number }> = [];
  walk(root, (n, parent) => {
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
      const value = selector?.kind === "Str" ? text.slice(selector.from + 1, selector.to - 1) : "";
      if (value !== "") showStrings.push(value);
    }
  });
  const all = leaves(root).filter((l) => l.from < l.to);
  const brackets = containerBlocks(root, text).flatMap((cb) => [cb.from, cb.to - 1]);
  return { text, root, leaves: all, blocks: collectBlocks(root, text), labels, codeLines, showStrings, brackets, atoms };
}

interface Target {
  from: number;
  to: number;
}

/**
 * D-048(a): the range an inline command acts on, or the reason it refuses.
 * The selection is trimmed, shrunk off labels, and must lie within the content
 * of one paragraph, list or enum item, or heading, away from code statements.
 */
function inlineTarget(ctx: Ctx, doc: Text, range: SelectionRange, expandWord: boolean, snap: boolean): Target | string {
  const text = ctx.text;
  let { from, to } = range;
  if (range.empty) {
    if (isBlank(doc.lineAt(range.from).text)) return "the cursor is on a blank line";
    const w = expandWord ? wordAround(doc, range.from) : null;
    if (w) ({ from, to } = w);
    // D-058(g): a cursor outside a word keeps from === to: the command inserts an empty wrapper.
  } else {
    ({ from, to } = trimmed(text, from, to));
    if (from === to) return "the selection holds only whitespace";
    // D-052(a): a start at or inside a line's block marker moves past the marker and its space.
    const line = doc.lineAt(from);
    const m = /^[ \t]*(?:=+|-|\+|\d+\.)(?:[ \t]|$)/.exec(line.text);
    if (m && from < line.from + m[0].length) {
      ({ from, to } = trimmed(text, line.from + m[0].length, to));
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
    ({ from, to } = l.from <= from ? trimmed(text, l.to, to) : trimmed(text, from, l.from));
    if (from >= to) return "the selection is a label";
  }
  // A label right after the target would attach to the new wrapper.
  for (const l of ctx.labels) {
    if (l.from < to || !/^[ \t]*$/.test(text.slice(to, l.from)) || from === to) continue;
    const markup = pathTo(ctx.root, l.from, l.to).at(-2);
    const child = markup?.children.find((c) => c.from <= to - 1 && to - 1 < c.to);
    // Inside a heading or item, the label stays on that block; elsewhere it would move to the wrapper.
    const block = child && ["Heading", "ListItem", "EnumItem", "TermItem"].includes(child.kind);
    if (child && !block && (child.children.length === 0 || child.to === to)) return "a label follows the selection";
  }
  if (ctx.codeLines.some(([a, b]) => from <= b && a <= to)) return "the selection touches a code statement";
  // An edge inside an identifier, escape, reference or raw text cuts it in two.
  for (const pos of from === to ? [] : [from, to]) {
    const l = leafAt(ctx.leaves, pos);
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
  return { from, to };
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
  const { from, to } = trimmed(text, range.from, range.to);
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
      const { from: f, to: t } = trimmed(text, Math.max(a, line.from), Math.min(z, line.to));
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
    const last = out.at(-1);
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
    if (typeof t === "string") return refuse(t);
    if (splitsGrapheme(doc, t)) return refuse("the selection splits a character");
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

/**
 * One outcome per selected range: `single` plans a target inside one block,
 * `segment` (when the command has it) each block of a selection across blocks.
 */
function inlineOutcomes(
  state: EditorState,
  ctx: Ctx,
  opts: { expandWord: boolean; snap: boolean; segment?: (seg: SelectionRange, t: Target) => SegmentPlan },
  single: (range: SelectionRange, t: Target) => Outcome,
): Outcome[] {
  return state.selection.ranges.map((range) => {
    const t = inlineTarget(ctx, state.doc, range, opts.expandWord, opts.snap);
    if (typeof t === "string") {
      const split = opts.segment ? acrossBlocks(state, ctx, range, opts.snap, opts.segment) : null;
      return split ?? refuse(t);
    }
    if (splitsGrapheme(state.doc, t)) return refuse("the selection splits a character");
    return single(range, t);
  });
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

/** The changes that take the wrapper of `node` away. */
function dropWrapper(node: OwnNode): Change[] {
  return [
    { from: node.outerFrom, to: node.contentFrom, insert: "" },
    { from: node.contentTo, to: node.outerTo, insert: "" },
  ];
}

function insertAround(from: number, to: number, open: string, close: string): Change[] {
  return [
    { from, to: from, insert: open },
    { from: to, to, insert: close },
  ];
}

/** The selection after [from, to] was wrapped and its text now starts at `selFrom`. */
function selectWrapped(range: SelectionRange, from: number, to: number, selFrom: number): SelectionRange {
  if (!range.empty) return dirRange(range, selFrom, selFrom + (to - from));
  return EditorSelection.cursor(selFrom + (range.from - from));
}

/** D-040 point 1: remove the wrapper of `node`; the content stays. */
function unwrapEdit(range: SelectionRange, node: OwnNode): Edit {
  return {
    changes: dropWrapper(node),
    from: node.outerFrom,
    to: node.outerTo,
    expect: () => ({ type: "unwrap", contentFrom: node.contentFrom, contentTo: node.contentTo }),
    select: (cs) => mapRange(range, cs),
  };
}

/** The length of a form's closing marker without the `;` that may follow a call. */
function closeLength(f: Form): number {
  return f.close.replace(/;$/, "").length;
}

/** What the text must hold once `length` characters at `wrapFrom` are wrapped with `f`. */
function wrapped(f: Form, wrapFrom: number, length: number): Expectation {
  const selFrom = wrapFrom + f.open.length;
  const selTo = selFrom + length;
  return { type: "wrap", ...f, wrapFrom, wrapTo: selTo + closeLength(f), selFrom, selTo };
}

/** D-040 point 2: wrap [from, to] with one form. */
function wrapEdit(range: SelectionRange, from: number, to: number, f: Form): Edit {
  return {
    changes: insertAround(from, to, f.open, f.close),
    from,
    to,
    expect: (span) => wrapped(f, span.afterFrom, to - from),
    select: (_cs, span) => selectWrapped(range, from, to, span.afterFrom + f.open.length),
  };
}

/** The smallest range that holds `t` and the wrappers `nodes`. */
function union(nodes: OwnNode[], t: { from: number; to: number }): { from: number; to: number } {
  return {
    from: Math.min(t.from, ...nodes.map((n) => n.outerFrom)),
    to: Math.max(t.to, ...nodes.map((n) => n.outerTo)),
  };
}

/** D-058(e): the wrapper `f` over `t` and the same-kind `nodes` it absorbs, whose own delimiters go. */
function extendEdit(state: EditorState, nodes: OwnNode[], t: { from: number; to: number }, f: Form): Edit {
  const { from, to } = union(nodes, t);
  const drops = nodes.flatMap(dropWrapper);
  return {
    changes: [...drops, ...insertAround(from, to, f.open, f.close)],
    from,
    to,
    expect: () => ({ type: "replace" }),
    select: (_cs, span) => EditorSelection.range(span.afterFrom + f.open.length, span.afterTo - closeLength(f)),
    // The new wrapper must be a plain wrap of the text left after the old delimiters go.
    extraCheck: () => {
      const text = state.doc.toString();
      let mid = text;
      for (const c of [...drops].sort((a, b) => b.from - a.from)) mid = mid.slice(0, c.from) + mid.slice(c.to);
      const midTo = to - (text.length - mid.length);
      const after = mid.slice(0, from) + f.open + mid.slice(from, midTo) + f.close + mid.slice(midTo);
      const span = { beforeFrom: from, beforeTo: midTo, afterFrom: from, afterTo: after.length - (mid.length - midTo) };
      const v = validateEdit(mid, after, { parts: [{ span, expect: wrapped(f, from, midTo - from) }] });
      return v.ok ? null : v.reason;
    },
  };
}

/** The inline equation whose content holds [from, to], or null. */
function equationAround(root: TNode, from: number, to: number): TNode | null {
  let best: TNode | null = null;
  walk(root, (n) => {
    if (n.kind !== "Equation" || n.children.length < 3) return;
    const first = n.children[0]!;
    const last = n.children.at(-1)!;
    if (first.kind !== "Dollar" || last.kind !== "Dollar" || first.to > from || to > last.from) return;
    if (!best || n.to - n.from < best.to - best.from) best = n;
  });
  return best;
}

/** `name(…)` calls in maths whose only argument is one expression (D-058(d)). */
function mathCallNodes(root: TNode, text: string, name: string): OwnNode[] {
  const out: OwnNode[] = [];
  walk(root, (n, parent) => {
    if (n.kind !== "FuncCall" || !parent || (parent.kind !== "Math" && parent.kind !== "Args")) return;
    const ident = n.children[0];
    const args = n.children[1];
    if (ident?.kind !== "MathIdent" || text.slice(ident.from, ident.to) !== name) return;
    if (args?.kind !== "Args" || n.children.length !== 2) return;
    const lp = args.children[0];
    const rp = args.children.at(-1);
    if (lp?.kind !== "LeftParen" || rp?.kind !== "RightParen") return;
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
  return depth === 0 ? null : "the selection splits a maths call";
}

/** D-058(d): wrap [from, to] in `name(…)` inside maths. */
function mathWrapEdit(state: EditorState, range: SelectionRange, from: number, to: number, name: string): Edit {
  const open = `${name}(`;
  return {
    changes: insertAround(from, to, open, ")"),
    from,
    to,
    expect: () => ({ type: "replace" }),
    select: (_cs, span) => selectWrapped(range, from, to, span.afterFrom + open.length),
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
  const ctx = context(state.doc);
  const { text, root } = ctx;
  const own: OwnNode[] = [
    ...(cmd.ownMarkup ? markupNodes(root, cmd.ownMarkup) : []),
    ...(cmd.ownFunction ? callNodes(root, text, cmd.ownFunction, true) : []),
  ];
  const snap = cmd.ownMarkup !== "Equation" && cmd.ownMarkup !== "Raw";
  const mathOwn = cmd.mathFunction ? mathCallNodes(root, text, cmd.mathFunction) : [];
  const segment = (seg: SelectionRange, t: Target): SegmentPlan => {
    const n = innermost(own, t, true);
    return n
      ? { formatted: true, undo: [unwrapEdit(seg, n)], apply: [] }
      : { formatted: false, undo: [], apply: cmd.forms.map((f) => wrapEdit(seg, t.from, t.to, f)) };
  };
  // D-058(a): maths across blocks stays refused.
  const opts = { expandWord: true, snap, segment: cmd.ownMarkup === "Equation" ? undefined : segment };
  const outcomes = inlineOutcomes(state, ctx, opts, (range, t) => {
    // D-058(d): bold, italic and underline in maths are maths functions.
    if (cmd.mathFunction && equationAround(root, t.from, t.to)) {
      const call = innermost(mathOwn, t, true);
      if (call) return firstValid(state, [unwrapEdit(range, call)]);
      // `bold()` doesn't compile until something is typed into it.
      if (t.from === t.to) return refuse("only whitespace at the cursor in maths");
      const why = mathProblem(ctx, t.from, t.to);
      if (why) return refuse(why);
      if (text.charAt(t.to) === "(") return refuse("the selection is a maths function's name");
      return firstValid(state, [mathWrapEdit(state, range, t.from, t.to, cmd.mathFunction)]);
    }
    const node = innermost(own, t, true);
    if (node) return firstValid(state, [unwrapEdit(range, node)]);
    const forms = t.from === t.to && cmd.emptyForms ? cmd.emptyForms : cmd.forms;
    // D-058(e): a selection partly inside wrappers of this kind (or around them) extends them to the union.
    const partial = own.filter((n) => n.outerFrom < t.to && t.from < n.outerTo);
    if (partial.length > 0) {
      const nodes = partial.filter((n) => !partial.some((o) => o !== n && o.outerFrom <= n.outerFrom && n.outerTo <= o.outerTo));
      const { from, to } = union(nodes, t);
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

/** `#name[…]` closed with `]`, or with `];` when the text after it would otherwise join the call. */
function callForms(name: string, open = `#${name}[`): [Form, Form] {
  return [
    { form: "function", name, open, close: "]" },
    { form: "function", name, open, close: "];" },
  ];
}

const MARKUP_COMMANDS: Record<string, WrapCommand> = {
  "*": {
    ownMarkup: "Strong",
    ownFunction: "strong",
    mathFunction: "bold",
    forms: [{ form: "markup", node: "Strong", open: "*", close: "*" }, callForms("strong")[1]],
    // D-047(b): `**` warns "no text within stars".
    emptyForms: callForms("strong"),
  },
  _: {
    ownMarkup: "Emph",
    ownFunction: "emph",
    mathFunction: "italic",
    forms: [{ form: "markup", node: "Emph", open: "_", close: "_" }, callForms("emph")[1]],
    // D-047(b): `__` warns "no text within underscores".
    emptyForms: callForms("emph"),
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
  return runWrap(state, {
    ownMarkup: null,
    ownFunction: name,
    mathFunction: name === "underline" ? "underline" : undefined,
    forms: callForms(name),
  });
}

interface TextArgNode extends OwnNode {
  valueFrom: number;
  valueTo: number;
  value: string;
}

/** `#text(key: value)[…]` calls whose value the bar could have written. */
function textArgNodes(root: TNode, text: string, key: string, ours: (value: TNode, source: string) => boolean): TextArgNode[] {
  const out: TextArgNode[] = [];
  for (const n of callNodes(root, text, "text", false)) {
    const args = n.call.children.at(-1)!.children;
    if (args.map((c) => c.kind).join(",") !== "LeftParen,Named,RightParen,ContentBlock") continue;
    const name = args[1]!.children[0];
    const value = args[1]!.children.at(-1);
    if (!name || !value || text.slice(name.from, name.to) !== key) continue;
    const source = text.slice(value.from, value.to);
    if (ours(value, source)) out.push({ ...n, valueFrom: value.from, valueTo: value.to, value: source });
  }
  return out;
}

function setTextArg(state: EditorState, ctx: Ctx, wrappers: TextArgNode[], key: string, value: string): FormatResult {
  const wrap = (range: SelectionRange, t: Target) =>
    callForms("text", `#text(${key}: ${value})[`).map((f) => wrapEdit(range, t.from, t.to, f));
  const rewrite = (range: SelectionRange, node: TextArgNode): Edit => ({
    changes: [{ from: node.valueFrom, to: node.valueTo, insert: value }],
    from: node.valueFrom,
    to: node.valueTo,
    expect: () => ({ type: "replace" }),
    select: (cs) => mapRange(range, cs),
  });
  // D-058(a): this never unformats; each segment gets the new value or is wrapped.
  const segment = (seg: SelectionRange, t: Target): SegmentPlan => {
    const n = innermost(wrappers, t, true);
    if (n?.value === value) return { formatted: true, undo: [], apply: [] };
    return { formatted: false, undo: [], apply: n ? [rewrite(seg, n)] : wrap(seg, t) };
  };
  const outcomes = inlineOutcomes(state, ctx, { expandWord: true, snap: true, segment }, (range, t) => {
    // D-040 point 2 / D-027: inside an existing wrapper, replace only the value.
    const node = innermost(wrappers, t, false);
    if (node?.value === value) return { type: "none" };
    return firstValid(state, node ? [rewrite(range, node)] : wrap(range, t));
  });
  return finish(state, outcomes);
}

export function setTextColour(state: EditorState, colour: TypstColour): FormatResult {
  const ctx = context(state.doc);
  const ours = (value: TNode, source: string) => value.kind === "Ident" && (TYPST_COLOURS as readonly string[]).includes(source);
  return setTextArg(state, ctx, textArgNodes(ctx.root, ctx.text, "fill", ours), "fill", colour);
}

/** The last `#set text(font: …)` before `pos` that reaches it, and its font. */
function fontRule(ctx: Ctx, pos: number): { rule: TNode; font: TNode } | null {
  const source = (n: TNode | undefined) => n && ctx.text.slice(n.from, n.to);
  let found: { rule: TNode; font: TNode } | null = null;
  walk(ctx.root, (rule, parent) => {
    if (rule.kind !== "SetRule" || parent?.kind !== "Markup" || rule.from > pos || parent.to < pos) return;
    if (source(rule.children.find((c) => c.kind === "Ident")) !== "text") return;
    const args = rule.children.find((c) => c.kind === "Args")?.children ?? [];
    const font = args.find((c) => c.kind === "Named" && source(c.children[0]) === "font")?.children.at(-1);
    if (font) found = { rule, font };
  });
  return found;
}

/** The line starts where a rule could go to reach the text at `pos`: its own block's, then those further up. */
function rulePlaces(state: EditorState, ctx: Ctx, pos: number): number[] {
  const line = state.doc.lineAt(pos);
  // A cursor after the text, or in a comment there, still belongs to it.
  const at = line.from + line.text.slice(0, pos - line.from).replace(/(^|\s)\/\/.*$|\s+$/, "").length;
  const own = ctx.blocks.findLast((b) => b.from <= at && at <= b.to);
  const starts = [own?.from ?? pos, ...ctx.blocks.map((b) => b.from)];
  const outside: TNode[] = [];
  walk(ctx.root, (n) => {
    if (n.kind !== "Markup") return;
    if (n.from <= pos && pos <= n.to) starts.push(...n.children.filter((c) => c.from <= pos && pos <= c.to).map((c) => c.from));
    else outside.push(n);
  });
  const places = new Set(starts.map((p) => state.doc.lineAt(p).from).sort((a, b) => b - a));
  const first = state.doc.lineAt(starts[0]!).from;
  return [...places].filter((p) => p <= first && !outside.some((n) => n.from <= p && p <= n.to)).slice(0, 10);
}

/** Sets a selection in a font; without one, the text from the cursor's paragraph on, with a `#set` rule. */
export function setFont(state: EditorState, font: string): FormatResult {
  const ctx = context(state.doc);
  const value = `"${font.replace(/["\\]/g, "\\$&")}"`;
  if (state.selection.ranges.some((r) => !r.empty)) {
    return setTextArg(state, ctx, textArgNodes(ctx.root, ctx.text, "font", (v) => v.kind === "Str"), "font", value);
  }
  const range = state.selection.main;
  const found = fontRule(ctx, range.head);
  if (found && ctx.text.slice(found.font.from, found.font.to) === value) return null;
  const edit = (change: Change, from: number, to: number): Edit => ({
    changes: [change],
    from,
    to,
    expect: () => ({ type: "setRule" }),
    select: (cs) => mapRange(range, cs),
  });
  const edits = found
    ? [edit({ from: found.font.from, to: found.font.to, insert: value }, found.rule.from, found.rule.to)]
    : rulePlaces(state, ctx, range.head).map((at) => edit({ from: at, to: at, insert: `#set text(font: ${value})\n` }, at, at));
  return finish(state, [firstValid(state, edits)]);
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

/** A part of a line command's edit that isn't target lines: a fence added or removed. */
interface FencePart {
  from: number;
  to: number;
  expect: (cs: ChangeSet) => Expectation;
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
  extra: FencePart[] = [],
): FormatResult {
  if (changes.length === 0) return null;
  const doc = state.doc;
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to);
  const marks = state.changes(sorted);
  const nums = [...targets.keys()].sort((a, b) => a - b);
  const groups: LineGroup[] = [];
  for (const n of nums) {
    const line = doc.line(n);
    const group = groups.at(-1);
    if (group?.lines.at(-1) === n - 1) {
      group.lines.push(n);
      group.last = line;
    } else groups.push({ first: line, last: line, lines: [n], before: false, after: false });
  }
  const attempt = (gs: LineGroup[]): { cs: ChangeSet; v: Validation } & PositionMap => {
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
    const mapPos = (p: number, assoc: -1 | 1): number => {
      const m = marks.mapPos(p, assoc);
      return blanks.mapPos(m, startsAt.has(m) ? 1 : endsAt.has(m) ? -1 : assoc);
    };
    const parts: EditPart[] = gs.map((g) => {
      const lines: TargetLine[] = g.lines.map((n) => {
        const l = doc.line(n);
        return { beforeFrom: l.from, beforeTo: l.to, afterFrom: mapPos(l.from, -1), afterTo: mapPos(l.to, 1), kind: targets.get(n)! };
      });
      // The span holds the blank lines, so text outside it keeps its offsets.
      return { span: spanIn(cs, g.first.from, g.last.to), expect: { type: "lines", lines } };
    });
    for (const x of extra) parts.push({ span: spanIn(cs, x.from, x.to), expect: x.expect(cs) });
    parts.sort((a, b) => a.span.beforeFrom - b.span.beforeFrom);
    return { cs, v: validateEdit(doc.toString(), cs.apply(doc).toString(), { parts }), mapPos };
  };
  let result = attempt(groups);
  if (!result.v.ok && extra.length === 0 && /joins text of two blocks/.test(result.v.reason)) {
    result = withBlankLines(doc, groups, attempt) ?? result;
  }
  if (!result.v.ok) return refusal(result.v.reason);
  const { cs, mapPos } = result;
  const ranges = state.selection.ranges.map((r) => mapRange(r, { mapPos }));
  return { changes: cs, selection: EditorSelection.create(ranges, state.selection.mainIndex), ...META };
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
    if (prev && !isBlank(prev.text)) sides.push({ g: k, side: "before" });
    if (next && !isBlank(next.text)) sides.push({ g: k, side: "after" });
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

function indentOf(text: string): number {
  return text.length - text.trimStart().length;
}

/**
 * D-048(b), D-051(c): a line command never touches a code statement line, a
 * raw block, a figure or a display equation, and never moves a label (unless
 * the line `keepsLabel`: a heading that only changes level). Returns the
 * reason, or null.
 */
function lineRefusal(
  ctx: Ctx,
  lines: Array<{ from: number; to: number; keepsLabel?: boolean }>,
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
          isBlank(ctx.text.slice(l.from, Math.max(l.from, i.from))) &&
          isBlank(ctx.text.slice(Math.min(l.to, i.to), l.to)),
      );
    // With wholeBlocks, a block that lies within the line is fine (D-058: `- $ x $` is an item holding it).
    const partOf = (b: Block) =>
      b.kind === "x" && b.from <= l.to && l.from <= b.to && !inner(b) && !(wholeBlocks && l.from <= b.from && b.to <= l.to);
    if (ctx.blocks.some(partOf)) return "the line is part of a raw block, figure or equation";
    if (ctx.brackets.some((p) => l.from <= p && p < l.to)) return "the line holds a content block's bracket";
    if (!l.keepsLabel && ctx.labels.some((x) => l.from <= x.from && x.to <= l.to)) return "the line holds a label";
  }
  return null;
}

export function setHeading(state: EditorState, level: HeadingLevel): FormatResult {
  const ctx = context(state.doc);
  const lines = touchedLines(state);
  const multi = lines.length > 1;
  const kind: LineKind = level > 0 ? { type: "heading", level } : { type: "plain" };
  const changes: Change[] = [];
  const targets = new Map<number, LineKind>();
  const changed: Array<{ from: number; to: number; keepsLabel: boolean }> = [];
  for (const n of lines) {
    const line = state.doc.line(n);
    if (multi && isBlank(line.text)) continue;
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
      const at = line.from + indentOf(line.text);
      changes.push({ from: at, to: at, insert: "=".repeat(level) + " " });
    }
    targets.set(n, kind);
    changed.push({ from: line.from, to: line.to, keepsLabel: m !== null && level > 0 });
  }
  const why = lineRefusal(ctx, changed);
  if (why) return refusal(why);
  return lineCommand(state, changes, targets);
}

export function toggleList(state: EditorState, marker: "-" | "+"): FormatResult {
  const ctx = context(state.doc);
  const lines = touchedLines(state).map((n) => state.doc.line(n));
  const targets = lines.filter((l) => !isBlank(l.text));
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
    const why = lineRefusal(ctx, targets, true);
    if (why) return refusal(why);
    if (targets.every((l) => LIST_LINE.exec(l.text)?.[2] === marker)) {
      for (const l of targets) {
        const indent = indentOf(l.text);
        // The marker and the space after it, if the line holds more than the marker.
        const cut = Math.min(indent + 2, l.text.length);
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
          const at = l.from + indentOf(l.text);
          changes.push({ from: at, to: at, insert });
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
  walk(root, (n) => {
    const first = n.children[0];
    const last = n.children.at(-1);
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
  // Line spans (1-based, inclusive) of every multi-line range; ranges on a shared line merge.
  const spans: Array<[number, number]> = [];
  for (const r of state.selection.ranges) {
    const first = doc.lineAt(r.from).number;
    const last = doc.lineAt(r.to);
    if (first === last.number) continue;
    const lastN = r.to === last.from ? last.number - 1 : last.number;
    const top = spans.at(-1);
    if (top && first <= top[1]) top[1] = Math.max(top[1], lastN);
    else spans.push([first, lastN]);
  }
  if (spans.length === 0) return toggleMarkup(state, "`", "`");
  const ctx = context(doc);
  const blocks = fences(doc, ctx.root);
  const changes: Change[] = [];
  const extra: FencePart[] = [];
  for (const [a, b] of spans) {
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
    if (pathTo(ctx.root, first.from, last.to).some((n) => n.kind === "Raw")) return refusal("the lines are inside raw text");
    // A fence would hide code statements, labels and block elements in raw text.
    const why = lineRefusal(ctx, [{ from: first.from, to: last.to }]);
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

// ---------------------------------------------------------------- references

/** "maths", "raw text" or "a code string" when [from, to] lies in or partly overlaps one (not when it covers it whole). */
function insideMathsOrRaw(root: TNode, from: number, to: number): string | null {
  let found: string | null = null;
  walk(root, (n) => {
    if (found || (n.kind !== "Equation" && n.kind !== "Raw" && n.kind !== "Str")) return;
    const overlaps = from === to ? n.from < from && from < n.to : n.from < to && from < n.to;
    if (overlaps && !(from <= n.from && n.to <= to)) found = n.kind === "Equation" ? "maths" : n.kind === "Raw" ? "raw text" : "a code string";
  });
  return found;
}

export function insertReference(state: EditorState, label: string | null): FormatResult {
  const doc = state.doc;
  const ctx = context(doc);
  const outcomes = inlineOutcomes(state, ctx, { expandWord: false, snap: false }, (_range, t) => {
    const inside = insideMathsOrRaw(ctx.root, t.from, t.to);
    if (inside) return refuse(`a reference can't go inside ${inside}`);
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

export const bold: FormatFn = (s) => toggleMarkup(s, "*", "*");
export const italic: FormatFn = (s) => toggleMarkup(s, "_", "_");
export const underline: FormatFn = (s) => toggleFunction(s, "underline");
export const strike: FormatFn = (s) => toggleFunction(s, "strike");
export const highlight: FormatFn = (s) => toggleFunction(s, "highlight");
export const superscript: FormatFn = (s) => toggleFunction(s, "super");
export const subscript: FormatFn = (s) => toggleFunction(s, "sub");
export const smallCaps: FormatFn = (s) => toggleFunction(s, "smallcaps");
export const math: FormatFn = (s) => toggleMarkup(s, "$", "$");
