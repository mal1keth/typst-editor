import { collectComments, collectErrors, isDisplayEquation, leaves, parseTypst, trailingContent, walk } from "./typstSyntax";
import type { Leaf, TNode } from "./typstSyntax";

/**
 * D-041: the validator. A candidate edit is valid only when the real Typst
 * syntax tree (D-038) of the text after it shows no new errors or comments,
 * produces the expected wrapper or line kinds, and leaves every character
 * outside the edit in a leaf of the same kind and path (D-044).
 */

/** An edit's span in `before` and the same span in `after`. */
export interface EditSpan {
  beforeFrom: number;
  beforeTo: number;
  afterFrom: number;
  afterTo: number;
}

/** The kind a line command must produce on a target line (D-041(e)). */
export type LineKind =
  | { type: "heading"; level: number }
  | { type: "list" }
  | { type: "enum" }
  | { type: "plain" };

export interface TargetLine {
  /** The line's range (without its newline) in `before`. */
  beforeFrom: number;
  beforeTo: number;
  /** The same line in `after`. */
  afterFrom: number;
  afterTo: number;
  kind: LineKind;
}

/** Positions are offsets in `after`. */
export type Expectation =
  | {
      type: "wrap";
      form: "markup";
      node: "Strong" | "Emph" | "Equation" | "Raw";
      /** Start of the opening marker. */
      wrapFrom: number;
      /** End of the closing marker. */
      wrapTo: number;
      /** The selected text, now between the markers. */
      selFrom: number;
      selTo: number;
    }
  | {
      type: "wrap";
      form: "function";
      /** The function's name, as in `#name[` (or `#text(fill: c)[`). */
      name: string;
      /** Position of the `#`. */
      wrapFrom: number;
      /** End of the `]` (not counting a `;` after it). */
      wrapTo: number;
      selFrom: number;
      selTo: number;
    }
  /** The wrapper's content [contentFrom, contentTo) in `before`, when known: it keeps its blocks. */
  | { type: "unwrap"; contentFrom?: number; contentTo?: number }
  /** A fenced raw block's fence lines removed (D-040 point 3): a line command. */
  | { type: "unfence" }
  | { type: "lines"; lines: TargetLine[] }
  | { type: "fence"; rawFrom: number; rawTo: number }
  | { type: "replace" }
  | { type: "insert" }
  /** The span is a `#set` rule in markup, added or changed. */
  | { type: "setRule" };

export interface EditPart {
  span: EditSpan;
  expect: Expectation;
}

/** One or more disjoint parts, in document order. */
export interface EditInfo {
  parts: EditPart[];
}

export type Validation = { ok: true } | { ok: false; reason: string };

const MARKER_KINDS = new Set(["HeadingMarker", "ListMarker", "EnumMarker", "TermMarker"]);
const LINE_ITEM_KINDS = new Set(["Heading", "ListItem", "EnumItem", "TermItem"]);

function fail(reason: string): Validation {
  return { ok: false, reason };
}

function overlaps(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  if (aFrom === aTo) return bFrom <= aFrom && aFrom <= bTo;
  if (bFrom === bTo) return aFrom <= bFrom && bFrom <= aTo;
  return aFrom < bTo && bFrom < aTo;
}

/** Maps a position outside every span of `before` into `after`. */
function mapOutside(pos: number, parts: EditPart[]): number {
  let delta = 0;
  for (const p of parts) {
    const s = p.span;
    if (s.beforeTo <= pos) {
      delta += s.afterTo - s.afterFrom - (s.beforeTo - s.beforeFrom);
    }
  }
  return pos + delta;
}

/** Index of the first leaf whose `to` is >= pos (leaves are in document order). */
function lowerBound(list: Leaf[], pos: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.to < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The non-empty leaf that contains the character at pos. */
export function leafAt(list: Leaf[], pos: number): Leaf | null {
  for (let i = lowerBound(list, pos + 1); i < list.length; i++) {
    const l = list[i]!;
    if (l.from > pos) return null;
    if (l.from < l.to) return l;
  }
  return null;
}

/** Typst merges plain text and the spaces in it into one Text leaf. */
function sameKind(a: string, b: string): boolean {
  const norm = (k: string) => (k === "Space" ? "Text" : k);
  return norm(a) === norm(b);
}

/** (d): is there a leaf of `after` that contains [from, to] with this kind? */
function hasLeaf(list: Leaf[], from: number, to: number, kind: string): boolean {
  for (let i = lowerBound(list, from); i < list.length; i++) {
    const l = list[i]!;
    if (l.from > from) break;
    if (to <= l.to && sameKind(l.kind, kind)) return true;
  }
  return false;
}

/** The leaves' text inside [from, to], markers dropped, whitespace collapsed. */
function lineText(text: string, list: Leaf[], from: number, to: number): string {
  let out = "";
  for (let i = lowerBound(list, from); i < list.length; i++) {
    const l = list[i]!;
    if (l.from > to) break;
    if (MARKER_KINDS.has(l.kind)) continue;
    const a = Math.max(l.from, from);
    const b = Math.min(l.to, to);
    if (b > a) out += text.slice(a, b);
  }
  return out.replace(/\s+/g, " ").trim();
}

/** The first node (parents first) that `test` accepts, and its parent. */
function findNode(root: TNode, test: (n: TNode) => boolean): { node: TNode; parent: TNode | null } | null {
  let found: { node: TNode; parent: TNode | null } | null = null;
  walk(root, (node, parent) => {
    if (!found && test(node)) found = { node, parent };
  });
  return found;
}

function checkWrap(after: string, root: TNode, e: Extract<Expectation, { type: "wrap" }>): string | null {
  if (e.form === "markup") {
    const hit = findNode(root, (n) => n.kind === e.node && n.from === e.wrapFrom && n.to === e.wrapTo);
    if (!hit) return "no wrapper node";
    if (hit.parent?.kind !== "Markup") return "wrapper is not in markup";
    const first = hit.node.children[0];
    const last = hit.node.children.at(-1);
    if (!first || !last || first === last) return "wrapper has no delimiters";
    if (e.node === "Raw" && (first.kind !== "RawDelim" || first.to - first.from !== 1 || last.kind !== "RawDelim")) return "not inline raw";
    if (isDisplayEquation(hit.node)) return "not an inline equation";
    if (first.to !== e.selFrom || last.from !== e.selTo) return "wrapper content does not cover the selection";
    return null;
  }
  // Function form: a Hash at wrapFrom, then a FuncCall ending at the `]`.
  const hit = findNode(root, (n) => n.kind === "Hash" && n.from === e.wrapFrom);
  if (!hit) return "no wrapper node";
  if (hit.parent?.kind !== "Markup") return "function call is not in markup";
  const call = hit.parent.children[hit.parent.children.indexOf(hit.node) + 1];
  if (call?.kind !== "FuncCall" || call.to !== e.wrapTo) return "the call does not end at its closing bracket";
  const ident = call.children[0];
  if (ident?.kind !== "Ident" || after.slice(ident.from, ident.to) !== e.name) return "wrong function";
  const content = trailingContent(call);
  if (content?.from !== e.selFrom || content.to !== e.selTo) return "content block does not cover the selection";
  return null;
}

const lineItemCache = new WeakMap<TNode, Map<number, TNode>>();

/**
 * D-059(e): the first line item (in tree order) starting at each position,
 * built once per tree rather than walked once per target line.
 */
function lineItemsOf(root: TNode): Map<number, TNode> {
  const cached = lineItemCache.get(root);
  if (cached) return cached;
  const items = new Map<number, TNode>();
  walk(root, (n) => {
    if (LINE_ITEM_KINDS.has(n.kind) && !items.has(n.from)) items.set(n.from, n);
  });
  lineItemCache.set(root, items);
  return items;
}

/** The number of `=` in a heading's marker (0: no marker). */
function headingLevel(heading: TNode): number {
  const marker = heading.children[0];
  return marker?.kind === "HeadingMarker" ? marker.to - marker.from : 0;
}

function lineStartsWith(after: string, root: TNode, line: TargetLine): string | null {
  let start = line.afterFrom;
  while (start < line.afterTo && /[ \t]/.test(after.charAt(start))) start++;
  const found = lineItemsOf(root).get(start);
  const k = line.kind;
  if (k.type === "plain") return found ? `line became a ${found.kind}` : null;
  const want = k.type === "heading" ? "Heading" : k.type === "list" ? "ListItem" : "EnumItem";
  if (found?.kind !== want) return `line is not a ${want}`;
  return k.type === "heading" && headingLevel(found) !== k.level ? "wrong heading level" : null;
}

/** D-044(a) per-character check for the given parts; null when fine. */
function outsideProblem(
  before: string,
  after: string,
  leavesBefore: Leaf[],
  leavesAfter: Leaf[],
  parts: EditPart[],
  base = 0,
): string | null {
  const inside = (c: number) => parts.some((p) => p.span.beforeFrom <= c && c < p.span.beforeTo);
  for (const l of leavesBefore) {
    if (l.from === l.to) continue; // an empty node carries no text
    for (let c = l.from; c < l.to; c++) {
      if (inside(c)) continue;
      const m = mapOutside(c, parts);
      // D-047(a): whitespace only needs to be the same character.
      if (/\s/.test(before.charAt(c))) {
        if (after.charAt(m) !== before.charAt(c)) return `text outside the edit changed at ${c + base}`;
        continue;
      }
      const a = leafAt(leavesAfter, m);
      if (!a || !sameKind(l.kind, a.kind) || l.path !== a.path) {
        return `text outside the edit changed meaning at ${c + base}`;
      }
    }
  }
  return null;
}

// ------------------------------------------------------------ blocks (D-048(c))

/** Code statements: they render nothing and scope over the rest of their markup. */
export const CODE_STATEMENTS = new Set(["SetRule", "ShowRule", "LetBinding", "ModuleImport", "ModuleInclude"]);

/**
 * D-057(a): calls in markup that render as their own block (and close the
 * paragraph). Every other call (user functions, method chains, names the
 * validator can't resolve) renders inline and extends the paragraph.
 * Pinned against the compiler by formatValidate.blockfuncs.test.ts.
 * `path` is not on the list: in Typst 0.15 it is the file-path type, not a
 * shape, and `A #path("…") B` renders inline in one paragraph.
 */
export const BLOCK_FUNCS = new Set([
  "figure",
  "table",
  "grid",
  "block",
  "align",
  "place",
  "v",
  "pagebreak",
  "colbreak",
  "columns",
  "image",
  "outline",
  "bibliography",
  "heading",
  "par",
  "parbreak",
  "list",
  "enum",
  "terms",
  "stack",
  "pad",
  "rect",
  "square",
  "circle",
  "ellipse",
  "line",
  "polygon",
  "curve",
  // D-059(d)
  "rotate",
  "scale",
  "move",
  "skew",
  "repeat",
  "title",
  "layout",
  "place.flush",
  "polygon.regular",
]);

/** D-057(a): calls that are blocks only with a literal `block: true` argument. */
export const BLOCK_WHEN_BLOCK_TRUE = new Set(["raw", "math.equation", "quote"]);

/** D-057(b): inline calls whose content arguments are each their own scope. */
const OWN_SCOPE_FUNCS = new Set(["box", "footnote"]);

/**
 * A block of the rendered document (D-048(c)): a paragraph, a list, enum or
 * term item with its depth, a heading with its level, or "x" for any other
 * block-level element (a raw block, a display equation, a figure).
 */
export interface Block {
  /** "p", "ListItem:<depth>", "EnumItem:<depth>", "TermItem:<depth>", "Heading:<level>" or "x". */
  kind: string;
  /**
   * D-053(a): the content-block nesting path of the block ("" at the top
   * level; "/2" in the third block-holding content block of the top level).
   * Depth and level are measured inside that content block.
   */
  scope: string;
  from: number;
  /** End of the block's own content (an item's nested items are their own blocks). */
  to: number;
  /** Where the block's content starts: after an item's or heading's marker. */
  contentFrom: number;
}

function isBlockRaw(n: TNode, text: string): boolean {
  return n.kind === "Raw" && text.slice(n.from, n.to).includes("\n");
}

/** A dotted name (`math.equation`) of identifiers, or null for anything else (a method chain, a call). */
function dottedName(n: TNode, text: string): string | null {
  if (n.kind === "Ident") return text.slice(n.from, n.to);
  if (n.kind !== "FieldAccess" || n.children.length !== 3) return null;
  const head = dottedName(n.children[0]!, text);
  const field = n.children[2]!;
  return head !== null && field.kind === "Ident" ? `${head}.${text.slice(field.from, field.to)}` : null;
}

/**
 * The built-in a FuncCall names: its full dotted callee (`place.flush`), with
 * a leading `std.` dropped (D-059(c): `#std.box[…]` is `#box[…]`), or null
 * when the callee isn't a dotted name of identifiers.
 */
function calleeName(call: TNode, text: string): string | null {
  if (call.kind !== "FuncCall" || !call.children[0]) return null;
  const name = dottedName(call.children[0], text);
  return name !== null && name.startsWith("std.") ? name.slice(4) : name;
}

/** D-057(a): is this node (after a `#` in markup) a call that renders as its own block? */
function isBlockCall(next: TNode, text: string): boolean {
  const name = calleeName(next, text);
  if (name === null) return false;
  if (BLOCK_FUNCS.has(name)) return true;
  if (!BLOCK_WHEN_BLOCK_TRUE.has(name)) return false;
  const args = next.children.at(-1);
  if (args?.kind !== "Args") return false;
  return args.children.some((a) => {
    if (a.kind !== "Named") return false;
    const ident = a.children[0];
    const value = a.children.at(-1);
    return (
      ident?.kind === "Ident" &&
      text.slice(ident.from, ident.to) === "block" &&
      value?.kind === "Bool" &&
      text.slice(value.from, value.to) === "true"
    );
  });
}

const BLOCK_CHILDREN = new Set(["Parbreak", "ListItem", "EnumItem", "TermItem", "Heading"]);

/**
 * The content blocks a `#` in markup introduces: `#[…]`, or the `[…]`
 * arguments of a call; with `named`, also `caption: […]` (D-058(h)).
 */
function contentArgs(next: TNode, named = false): TNode[] {
  if (next.kind === "ContentBlock") return [next];
  const args = next.kind === "FuncCall" ? next.children.at(-1) : undefined;
  if (args?.kind !== "Args") return [];
  return args.children
    .map((arg) => (named && arg.kind === "Named" ? (arg.children.at(-1) ?? arg) : arg))
    .filter((arg) => arg.kind === "ContentBlock");
}

function markupOf(block: TNode): TNode | null {
  return block.children.find((c) => c.kind === "Markup") ?? null;
}

/** D-053(a): does this content block hold block-level content (directly, or in a content block inside it)? */
function holdsBlocks(block: TNode, text: string): boolean {
  const kids = markupOf(block)?.children ?? [];
  return kids.some((n, i) => {
    if (BLOCK_CHILDREN.has(n.kind) || isBlockRaw(n, text) || isDisplayEquation(n)) return true;
    const next = kids[i + 1];
    if (n.kind !== "Hash" || !next) return false;
    return isBlockCall(next, text) || contentArgs(next).some((cb) => holdsBlocks(cb, text));
  });
}

/** D-053: every content block that holds block-level content (a block container). */
export function containerBlocks(root: TNode, text: string): TNode[] {
  const out: TNode[] = [];
  walk(root, (n) => {
    if (n.kind === "ContentBlock" && holdsBlocks(n, text)) out.push(n);
  });
  return out;
}

/** An item's or heading's block before its content is added: up to the marker, with the content after its space. */
function markerEnds(n: TNode): { to: number; contentFrom: number } {
  const to = n.children[0]?.to ?? n.from;
  const space = n.children[1];
  return { to, contentFrom: space?.kind === "Space" ? space.to : to };
}

/** Blocks in document order (by start). */
export function collectBlocks(root: TNode, text: string): Block[] {
  const out: Block[] = [];
  // Typst flattens content blocks: a paragraph runs on into, and out of, a
  // content block until a parbreak or a block element ends it. So the open
  // paragraph is shared across content-block boundaries.
  const state: { para: Block | null } = { para: null };
  const visit = (markup: TNode, owner: Block | null, depth: number, scope: string): void => {
    const extend = (from: number, to: number): void => {
      if (owner) {
        owner.to = Math.max(owner.to, to);
        return;
      }
      if (!state.para) {
        state.para = { kind: "p", scope, from, to, contentFrom: from };
        out.push(state.para);
      } else state.para.to = to;
    };
    const kids = markup.children;
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i]!;
      switch (n.kind) {
        case "Parbreak":
          state.para = null;
          break;
        case "Space":
        case "Label":
        case "LineComment":
        case "BlockComment":
          break;
        case "ListItem":
        case "EnumItem":
        case "TermItem": {
          state.para = null;
          const b: Block = { kind: `${n.kind}:${depth + 1}`, scope, from: n.from, ...markerEnds(n) };
          out.push(b);
          for (const c of n.children) if (c.kind === "Markup") visit(c, b, depth + 1, scope);
          break;
        }
        case "Heading":
          state.para = null;
          out.push({ kind: `Heading:${headingLevel(n)}`, scope, from: n.from, to: n.to, contentFrom: markerEnds(n).contentFrom });
          break;
        case "Hash": {
          const next = kids[i + 1];
          if (!next) {
            extend(n.from, n.to);
            break;
          }
          const semi = kids[i + 2];
          const end = semi?.kind === "Semicolon" && semi.from === next.to ? semi.to : next.to;
          i += end === next.to ? 1 : 2;
          if (CODE_STATEMENTS.has(next.kind)) break; // renders nothing
          if (isBlockCall(next, text)) {
            state.para = null;
            out.push({ kind: "x", scope, from: n.from, to: end, contentFrom: n.from });
            // D-058(h): each content argument is its own scope of paragraphs
            // (its text never joins text outside the call).
            for (const cb of contentArgs(next, true)) {
              const m = markupOf(cb);
              if (m) visit(m, null, 0, `${scope}/${cb.from}`);
              state.para = null;
            }
            break;
          }
          // D-057(b): `#box[…]` and `#footnote[…]` extend the outer paragraph
          // over the whole call; each content argument holding blocks is its
          // own scope with a fresh paragraph state, and the outer paragraph
          // stays open across the call.
          if (next.kind === "FuncCall" && OWN_SCOPE_FUNCS.has(calleeName(next, text) ?? "")) {
            extend(n.from, end);
            const open = state.para;
            for (const cb of contentArgs(next)) {
              if (!holdsBlocks(cb, text)) continue;
              state.para = null;
              visit(markupOf(cb)!, null, 0, `${scope}/${cb.from}`);
            }
            state.para = open;
            break;
          }
          // D-053(a), D-057(c): any other content block holding blocks is a
          // flattening block container.
          if (contentArgs(next).some((cb) => holdsBlocks(cb, text))) {
            for (const cb of contentArgs(next)) {
              const m = markupOf(cb);
              if (m) visit(m, owner, 0, `${scope}/${cb.from}`);
            }
            break;
          }
          extend(n.from, end);
          break;
        }
        default:
          if (isBlockRaw(n, text) || isDisplayEquation(n)) {
            state.para = null;
            out.push({ kind: "x", scope, from: n.from, to: n.to, contentFrom: n.from });
          } else extend(n.from, n.to);
      }
    }
  };
  visit(root, null, 0, "");
  return out.sort((a, b) => a.from - b.from);
}

/**
 * A content block's scope is named by the offset of its `[` (D-058(h)), so an
 * edit that changes whether an earlier content block holds blocks (bullet off
 * on its only item) doesn't renumber the scopes after it. For `after`, each
 * offset is mapped back to the same `[` in `before`; a `[` the edit made or
 * moved into its own text gets a name no `before` scope has.
 */
function scopeInBefore(scope: string, before: string, after: string, parts: EditPart[]): string {
  if (scope === "") return scope;
  return scope
    .split("/")
    .slice(1)
    .map((seg) => {
      const a = Number(seg);
      let c: number | null = null;
      let delta = 0;
      let inside = false;
      for (const p of parts) {
        const sp = p.span;
        if (sp.afterTo <= a) delta += sp.beforeTo - sp.beforeFrom - (sp.afterTo - sp.afterFrom);
        else if (sp.afterFrom <= a) {
          inside = true;
          // The same `[` in the span, counted from its start or from its end.
          for (const cand of [sp.beforeFrom + (a - sp.afterFrom), sp.beforeTo - (sp.afterTo - a)]) {
            if (cand >= sp.beforeFrom && cand < sp.beforeTo && before.charAt(cand) === "[" && after.charAt(a) === "[") c = cand;
          }
        }
      }
      return `/${inside ? (c ?? `new${a}`) : a + delta}`;
    })
    .join("");
}

/** A block's kind within its content-block scope (D-053(a)). */
function key(b: Block): string {
  return b.scope === "" ? b.kind : `${b.scope}|${b.kind}`;
}

function isLinePart(p: EditPart): boolean {
  return p.expect.type === "lines" || p.expect.type === "fence" || p.expect.type === "unfence";
}

/** Does [from, to) overlap the span [sf, st) (an empty span counts when it touches)? */
function touches(from: number, to: number, sf: number, st: number): boolean {
  if (sf === st) return from <= sf && sf <= to;
  return from < st && sf < to;
}

/** For each position, the index of the innermost block whose range holds it (-1: none). */
function blockIndex(blocks: Block[], length: number): Int32Array {
  const at = new Int32Array(length).fill(-1);
  blocks.forEach((b, i) => at.fill(i, b.from, Math.min(b.to, length)));
  return at;
}

/**
 * D-048(c): block structure outside the edit. Every kept non-space character
 * (outside the edit, or selected text a wrap or unwrap keeps) stays in a
 * block of the same kind, depth or level; the characters of one block stay
 * together; and no block of `after` mixes characters of two blocks, or of a
 * block and a line command's target lines. Blocks that overlap target lines
 * may change (a line command's own lines); nothing may merge into them.
 */
function blockProblem(
  before: string,
  after: string,
  beforeRoot: TNode,
  afterRoot: TNode,
  parts: EditPart[],
  base = 0,
): string | null {
  const bb = collectBlocks(beforeRoot, before);
  const ba = collectBlocks(afterRoot, after);
  for (const b of ba) b.scope = scopeInBefore(b.scope, before, after, parts);
  const inB = blockIndex(bb, before.length);
  const inA = blockIndex(ba, after.length);
  const lineParts = parts.filter(isLinePart);
  // D-057(b): a block that only encloses the target lines (the paragraph
  // around a `#box[…]` whose own scope holds them) is not a target itself.
  // D-059(e): the blocks owning a position of each span are collected once per
  // span (linear), not rescanned per block.
  const target = bb.map(() => false);
  for (const p of lineParts) {
    const sf = p.span.beforeFrom;
    const st = p.span.beforeTo;
    if (sf === st) {
      bb.forEach((b, i) => {
        if (touches(b.from, b.to, sf, st)) target[i] = true;
      });
      continue;
    }
    const owned = new Set<number>();
    for (let c = sf; c < st && c < inB.length; c++) if (inB[c]! >= 0) owned.add(inB[c]!);
    for (const i of owned) if (touches(bb[i]!.from, bb[i]!.to, sf, st)) target[i] = true;
  }
  const TARGET = -2;
  /** after block -> its source (a before block index, or TARGET). */
  const source = new Map<number, number>();
  const image = new Map<number, number>();
  const note = (a: number, src: number): string | null => {
    if (a < 0) return null;
    const prev = source.get(a);
    if (prev !== undefined && prev !== src) return `a ${ba[a]!.kind} block now joins text of two blocks`;
    source.set(a, src);
    return null;
  };
  const pending: Array<[number, number]> = [];
  const keep = (c: number, m: number): string | null => {
    if (/\s/.test(before.charAt(c))) return null;
    const b = inB[c]!;
    const a = m >= 0 && m < after.length ? inA[m]! : -1;
    if (b >= 0 && target[b]) return note(a, TARGET);
    // D-058(h): the call around a content block that held only the target
    // (`#text(fill: red)[\n- a\n]`) sits in no block; once the target is
    // plain text, the call joins the target's own paragraph (checked below).
    if (b < 0 && a >= 0) {
      pending.push([a, c]);
      return null;
    }
    if (b < 0 || a < 0) return b === a ? null : `text at ${c + base} moved ${b < 0 ? "into" : "out of"} a block`;
    if (key(bb[b]!) !== key(ba[a]!)) return `a ${key(bb[b]!)} block became ${key(ba[a]!)}`;
    const img = image.get(b);
    if (img !== undefined && img !== a) return `a ${bb[b]!.kind} block was split`;
    image.set(b, a);
    return note(a, b);
  };
  for (let c = 0; c < before.length; c++) {
    let m: number | null = null;
    let inside = false;
    for (const p of parts) {
      const s = p.span;
      if (c < s.beforeFrom || c >= s.beforeTo) continue;
      inside = true;
      const e = p.expect;
      if (e.type === "wrap") m = e.selFrom + (c - s.beforeFrom);
      else if (e.type === "unwrap" && e.contentFrom !== undefined && e.contentTo !== undefined) {
        if (c >= e.contentFrom && c < e.contentTo) m = s.afterFrom + (c - e.contentFrom);
      }
    }
    if (!inside) m = mapOutside(c, parts);
    if (m === null) continue;
    const problem = keep(c, m);
    if (problem) return problem;
  }
  // Text of a line command's target lines.
  for (const p of lineParts) {
    for (let m = p.span.afterFrom; m < p.span.afterTo; m++) {
      if (/\s/.test(after.charAt(m))) continue;
      const problem = note(inA[m]!, TARGET);
      if (problem) return problem;
    }
  }
  for (const [a, c] of pending) {
    if (source.get(a) !== TARGET) return `text at ${c + base} moved into a block`;
  }
  // Blocks with no kept text: only an edit's own blocks, which must match.
  const lost = bb.filter((_, i) => !target[i] && !image.has(i));
  const born = ba.filter((_, i) => !source.has(i));
  const lostKinds = lost.map(key).join(" ");
  const bornKinds = born.map(key).join(" ");
  if (lostKinds === bornKinds) return null;
  // A wrapper that held a whole block may vanish with nothing left in its place.
  const vanish =
    born.length === 0 &&
    lost.every((b) =>
      parts.some(
        (p) =>
          !isLinePart(p) &&
          p.span.beforeFrom <= b.from &&
          b.to <= p.span.beforeTo &&
          after.slice(p.span.afterFrom, p.span.afterTo).trim() === "",
      ),
    );
  if (vanish) return null;
  return `block structure changed: [${lostKinds}] -> [${bornKinds}]`;
}

/** Is `n` a `#set` rule in markup within [from, to]? */
function isSetRuleIn(n: TNode, parent: TNode | null, from: number, to: number): boolean {
  return n.kind === "SetRule" && parent?.kind === "Markup" && from <= n.from && n.to <= to;
}

/** Code statements and labels, by kind and text, but for `#set` rules in `own`: an edit must not add, drop or change any. */
function scopeSignature(root: TNode, text: string, own: Array<[number, number]>): string {
  const out: string[] = [];
  walk(root, (n, parent) => {
    if (own.some(([from, to]) => isSetRuleIn(n, parent, from, to))) return;
    if (CODE_STATEMENTS.has(n.kind) || n.kind === "Label") out.push(`${n.kind}:${text.slice(n.from, n.to)}`);
  });
  return out.join("\n");
}

/** The span between the longest common prefix and suffix of before and after. */
function minimalSpan(before: string, after: string): EditSpan {
  const max = Math.min(before.length, after.length);
  let p = 0;
  while (p < max && before.charCodeAt(p) === after.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && before.charCodeAt(before.length - 1 - s) === after.charCodeAt(after.length - 1 - s)) s++;
  return { beforeFrom: p, beforeTo: before.length - s, afterFrom: p, afterTo: after.length - s };
}

function sameSpan(a: EditSpan, b: EditSpan): boolean {
  return a.beforeFrom === b.beforeFrom && a.beforeTo === b.beforeTo && a.afterFrom === b.afterFrom && a.afterTo === b.afterTo;
}

/** D-053(b): the start of the first content block that holds a syntax error, or null. */
function brokenContentBlockStart(root: TNode, errors: { from: number; to: number }[]): number | null {
  if (errors.length === 0) return null;
  let first: number | null = null;
  walk(root, (n) => {
    if (n.kind !== "ContentBlock" || (first !== null && first <= n.from)) return;
    if (errors.some((e) => n.from <= e.from && e.to <= n.to)) first = n.from;
  });
  return first;
}

/** Two parsed texts and the edit between them: the whole document, or the region of it an edit affects. */
interface ParsedEdit {
  before: string;
  after: string;
  beforeRoot: TNode;
  afterRoot: TNode;
  info: EditInfo;
  /** Where the region starts in the document; only offsets positions in reasons. */
  base: number;
}

/** The checks of D-041, D-044, D-048(c) and D-053. */
function validateParsed({ before, after, beforeRoot, afterRoot, info, base }: ParsedEdit): Validation {
  // (a) No new errors, and none inside an edit span.
  const errsBefore = collectErrors(beforeRoot);
  const errsAfter = collectErrors(afterRoot);
  if (errsAfter.length > errsBefore.length) return fail(`new syntax error: ${errsAfter[0]?.message ?? ""}`);
  for (const p of info.parts) {
    const hit = errsAfter.find((e) => overlaps(e.from, e.to, p.span.afterFrom, p.span.afterTo));
    if (hit) return fail(`syntax error in the edit: ${hit.message}`);
  }

  // D-053(b): nothing inside, or after the start of, a content block with a syntax error (an unclosed `[`).
  const broken = brokenContentBlockStart(beforeRoot, errsBefore);
  if (broken !== null && info.parts.some((p) => p.span.beforeTo > broken || p.span.beforeFrom >= broken)) {
    return fail("the edit is after an unclosed content block");
  }

  // (b) No new comments.
  const cb = collectComments(beforeRoot);
  const ca = collectComments(afterRoot);
  const len = (cs: { from: number; to: number }[]) => cs.reduce((n, c) => n + c.to - c.from, 0);
  if (cb.length !== ca.length || len(cb) !== len(ca)) return fail("the edit changes comments");

  // (c) and (e) per part.
  const leavesBefore = leaves(beforeRoot);
  const leavesAfter = leaves(afterRoot);
  for (const p of info.parts) {
    const e = p.expect;
    if (e.type === "wrap") {
      const problem = checkWrap(after, afterRoot, e);
      if (problem) return fail(problem);
      // D-044(c): multi-letter identifiers are variables, unknown at compile time.
      if (e.form === "markup" && e.node === "Equation") {
        const long = leavesAfter.find(
          (l) => l.kind === "MathIdent" && l.from >= e.wrapFrom && l.to <= e.wrapTo && [...after.slice(l.from, l.to)].length !== 1,
        );
        if (long) return fail(`maths identifier "${after.slice(long.from, long.to)}" is not one character`);
      }
      // Markup that stays markup (strong, emph, function content) keeps its
      // structure: list, heading and other markers inside the selection must
      // not turn into text (M-3). Math and raw change it by design.
      if (e.form === "function" || e.node === "Strong" || e.node === "Emph") {
        for (const l of leavesBefore) {
          if (l.from === l.to || l.from < p.span.beforeFrom || l.to > p.span.beforeTo) continue;
          const from = e.selFrom + (l.from - p.span.beforeFrom);
          if (!hasLeaf(leavesAfter, from, from + (l.to - l.from), l.kind)) {
            return fail(`the selection's ${l.kind} changed meaning`);
          }
        }
      }
    } else if (e.type === "lines") {
      for (const line of e.lines) {
        const problem = lineStartsWith(after, afterRoot, line);
        if (problem) return fail(problem);
        const tb = lineText(before, leavesBefore, line.beforeFrom, line.beforeTo);
        const ta = lineText(after, leavesAfter, line.afterFrom, line.afterTo);
        if (tb !== ta) return fail("line text changed");
      }
    } else if (e.type === "fence") {
      const hit = findNode(afterRoot, (n) => n.kind === "Raw" && n.from === e.rawFrom && n.to === e.rawTo);
      const first = hit?.node.children[0];
      if (hit?.parent?.kind !== "Markup" || first?.kind !== "RawDelim" || first.to - first.from < 3) {
        return fail("the fence is not one raw block");
      }
    } else if (e.type === "setRule") {
      const rule = findNode(afterRoot, (n) => n.kind === "SetRule" && p.span.afterFrom <= n.from && n.to <= p.span.afterTo);
      if (rule?.parent?.kind !== "Markup") return fail("a rule can't go here");
      // A label belongs to what comes before it.
      const next = rule.parent.children.slice(rule.parent.children.indexOf(rule.node) + 1).find((n) => n.kind !== "Space");
      if (next?.kind === "Label") return fail("a rule can't go before a label");
    }
  }

  // Code statements and labels are never added, removed or changed.
  const rules = info.parts.filter((p) => p.expect.type === "setRule").map((p) => p.span);
  const signatureBefore = scopeSignature(beforeRoot, before, rules.map((s) => [s.beforeFrom, s.beforeTo]));
  if (signatureBefore !== scopeSignature(afterRoot, after, rules.map((s) => [s.afterFrom, s.afterTo]))) {
    return fail("the edit changes a code statement or a label");
  }

  // D-048(c): block structure outside the edit.
  const blocks = blockProblem(before, after, beforeRoot, afterRoot, info.parts, base);
  if (blocks) return fail(blocks);

  // D-044(a): every character outside the edit keeps its leaf kind and path
  // (D-047(a): whitespace only keeps its character).
  const problem = outsideProblem(before, after, leavesBefore, leavesAfter, info.parts, base);
  if (problem) return fail(problem);
  // For wraps, unwraps and replaces, the same check on the minimal diff span
  // (longest common prefix and suffix). When the inserted text ends like the
  // selection (`]` after `[0]`, `;` after `;`), the minimal diff reads the
  // selection's last character as outside the edit; it must keep its meaning
  // under that reading too. (Line commands and inserts change the kind of
  // their own lines or text by design.)
  const minimal = minimalSpan(before, after);
  const inline = info.parts.every((p) => p.expect.type === "wrap" || p.expect.type === "unwrap" || p.expect.type === "replace");
  const own = info.parts.length === 1 && sameSpan(info.parts[0]!.span, minimal);
  if (inline && !own) {
    const p2 = outsideProblem(before, after, leavesBefore, leavesAfter, [{ span: minimal, expect: { type: "replace" } }], base);
    if (p2) return fail(`${p2} (minimal diff)`);
  }
  return { ok: true };
}

/** The whole-document validator: parses all of `before` and `after`. */
export function validateEditFull(before: string, after: string, info: EditInfo): Validation {
  return validateParsed({ before, after, beforeRoot: parseTypst(before), afterRoot: parseTypst(after), info, base: 0 });
}

// ------------------------------------------------------------ slicing (D-055)

/**
 * The parsed `before` of the last edit. The command context parses it first
 * (parseBefore) and every candidate of one click shares it, so one parse
 * serves the click.
 */
interface WholeBefore {
  text: string;
  root: TNode;
  /** Whether the text has a syntax error (undefined: not looked yet). */
  hasErrors?: boolean;
  /** Valid cut points: Parbreaks directly in the root Markup, ending at a line start. */
  cuts?: TNode[];
}
let lastBefore: WholeBefore | null = null;

function wholeBefore(text: string): WholeBefore {
  if (lastBefore?.text !== text) lastBefore = { text, root: parseTypst(text) };
  return lastBefore;
}

/** The tree of a text that edits are about to be validated against. */
export function parseBefore(text: string): TNode {
  return wholeBefore(text).root;
}

function cutsOf(w: WholeBefore): TNode[] {
  if (!w.cuts) {
    // A cut must leave the next block at column 0, so that indentation can't
    // join it to an item before the cut (and nothing after it is whitespace).
    // Nor may a comment follow: an indented block after it joins the item before it.
    w.cuts = w.root.children.filter(
      (n, i, all) =>
        n.kind === "Parbreak" && n.from > 0 && n.to < w.text.length && w.text.charAt(n.to - 1) === "\n" && !/Comment$/.test(all[i + 1]!.kind),
    );
  }
  return w.cuts;
}

/** The part with `before` applied to its positions in the old text and `after` to those in the new one. */
function mapPart({ span, expect: e }: EditPart, before: (pos: number) => number, after: (pos: number) => number): EditPart {
  const mapSpan = (s: EditSpan): EditSpan => ({
    beforeFrom: before(s.beforeFrom),
    beforeTo: before(s.beforeTo),
    afterFrom: after(s.afterFrom),
    afterTo: after(s.afterTo),
  });
  const mapExpect = (): Expectation => {
    switch (e.type) {
      case "wrap":
        return { ...e, wrapFrom: after(e.wrapFrom), wrapTo: after(e.wrapTo), selFrom: after(e.selFrom), selTo: after(e.selTo) };
      case "unwrap":
        return {
          ...e,
          contentFrom: e.contentFrom === undefined ? undefined : before(e.contentFrom),
          contentTo: e.contentTo === undefined ? undefined : before(e.contentTo),
        };
      case "lines":
        return { ...e, lines: e.lines.map((l) => ({ ...l, ...mapSpan(l) })) };
      case "fence":
        return { ...e, rawFrom: after(e.rawFrom), rawTo: after(e.rawTo) };
      default:
        return e;
    }
  };
  return { span: mapSpan(span), expect: mapExpect() };
}

/** Every position the info names, in `before` and in `after`: those mapPart maps. */
function positions(info: EditInfo): { before: number[]; after: number[] } {
  const out = { before: [] as number[], after: [] as number[] };
  const collect = (list: number[]) => (pos: number) => {
    list.push(pos);
    return pos;
  };
  for (const p of info.parts) mapPart(p, collect(out.before), collect(out.after));
  return out;
}

/** Same kinds and extents (shifted by d) of the root's top-level children. */
function sameTop(whole: TNode[], slice: TNode[], d: number): boolean {
  return (
    whole.length === slice.length &&
    whole.every((w, i) => {
      const s = slice[i]!;
      return w.kind === s.kind && w.from - d === s.from && w.to - d === s.to;
    })
  );
}

/** Whether a `[` or `]` directly in the root Markup has no partner there. Typst pairs them across paragraphs. */
function unpaired(root: TNode, text: string): boolean {
  let open = 0;
  for (const n of root.children) {
    const c = text.slice(n.from, n.to);
    if (c === "[") open++;
    if (c === "]" && --open < 0) return true;
  }
  return open > 0;
}

/**
 * D-055: the region to parse, or null for the whole document. The region is
 * the top-level blocks the edit touches plus one on each side, cut at
 * Parbreaks directly in the root Markup of `before`. The cut Parbreaks are
 * part of the region, and the region of `after` must start and end with them
 * as root Parbreaks too; otherwise the edit reaches across a cut. A document
 * with a syntax error is parsed whole, and so is one whose region has an unpaired
 * bracket: a `[` pairs with a `]` any number of blocks after it.
 */
function planSlice(before: string, after: string, info: EditInfo, w: WholeBefore): ParsedEdit | null {
  if (info.parts.length === 0 || (w.hasErrors ??= collectErrors(w.root).length > 0)) return null;
  const pos = positions(info);
  const lo = Math.min(...pos.before);
  const hi = Math.max(...pos.before);
  const cuts = cutsOf(w);
  const l = cuts.filter((c) => c.to <= lo).at(-2);
  const r = cuts.filter((c) => c.from >= hi)[1];
  if (!l && !r) return null;
  const from = l ? l.from : 0;
  const to = r ? r.to : before.length;
  const afterTo = to + after.length - before.length;
  if (afterTo < from) return null;
  // Text outside the region must be unchanged, and the info must lie inside it.
  if (pos.after.some((p) => p < from || p > afterTo)) return null;
  if (after.slice(0, from) !== before.slice(0, from) || after.slice(afterTo) !== before.slice(to)) return null;
  const bText = before.slice(from, to);
  const aText = after.slice(from, afterTo);
  const beforeRoot = parseTypst(bText);
  const top = w.root.children.filter((n) => n.from >= from && n.to <= to);
  if (!sameTop(top, beforeRoot.children, from)) return null;
  const afterRoot = parseTypst(aText);
  if (unpaired(beforeRoot, bText) || unpaired(afterRoot, aText)) return null;
  const first = afterRoot.children[0];
  const last = afterRoot.children.at(-1);
  if (l && !(first?.kind === "Parbreak" && first.from === 0 && first.to === l.to - l.from)) return null;
  if (r && !(last?.kind === "Parbreak" && last.from === aText.length - (r.to - r.from))) return null;
  const shift = (pos: number) => pos - from;
  return {
    before: bText,
    after: aText,
    beforeRoot,
    afterRoot,
    info: { parts: info.parts.map((p) => mapPart(p, shift, shift)) },
    base: from,
  };
}

/** D-055: the region of `before` the default validator parses for this edit, or null for the whole document. */
export function sliceRegion(before: string, after: string, info: EditInfo): { from: number; to: number } | null {
  const s = planSlice(before, after, info, wholeBefore(before));
  return s && { from: s.base, to: s.base + s.before.length };
}

/** The validator (D-041, D-055): parses only the affected region when it can be cut out safely. */
export function validateEdit(before: string, after: string, info: EditInfo): Validation {
  const w = wholeBefore(before);
  const slice = planSlice(before, after, info, w);
  return validateParsed(
    slice ?? { before, after, beforeRoot: w.root, afterRoot: parseTypst(after), info, base: 0 },
  );
}
