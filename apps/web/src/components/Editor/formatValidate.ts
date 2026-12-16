import { collectComments, collectErrors, leaves, parseTypst } from "./typstSyntax";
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
  | { type: "unwrap" }
  | { type: "lines"; lines: TargetLine[] }
  | { type: "fence"; rawFrom: number; rawTo: number }
  | { type: "replace" }
  | { type: "insert" };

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

function walk(node: TNode, parent: TNode | null, fn: (n: TNode, parent: TNode | null) => void): void {
  fn(node, parent);
  for (const c of node.children) walk(c, node, fn);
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
function leafAt(list: Leaf[], pos: number): Leaf | null {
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

/** (d): is there a leaf of `after` that contains [from, to] with this kind and path (null: any path)? */
function hasLeaf(list: Leaf[], from: number, to: number, kind: string, path: string | null): boolean {
  for (let i = lowerBound(list, from); i < list.length; i++) {
    const l = list[i]!;
    if (l.from > from) break;
    if (l.from <= from && to <= l.to && sameKind(l.kind, kind) && (path === null || l.path === path)) return true;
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

function checkWrap(after: string, root: TNode, e: Extract<Expectation, { type: "wrap" }>): string | null {
  let found = false;
  let problem = "no wrapper node";
  walk(root, null, (n, parent) => {
    if (found) return;
    if (e.form === "markup") {
      if (n.kind !== e.node || n.from !== e.wrapFrom || n.to !== e.wrapTo) return;
      if (!parent || parent.kind !== "Markup") {
        problem = "wrapper is not in markup";
        return;
      }
      const first = n.children[0];
      const last = n.children[n.children.length - 1];
      if (!first || !last || first === last) {
        problem = "wrapper has no delimiters";
        return;
      }
      if (e.node === "Raw" && (first.kind !== "RawDelim" || first.to - first.from !== 1 || last.kind !== "RawDelim")) {
        problem = "not inline raw";
        return;
      }
      if (e.node === "Equation" && (n.children[1]?.kind === "Space" || n.children[n.children.length - 2]?.kind === "Space")) {
        problem = "not an inline equation";
        return;
      }
      if (first.to !== e.selFrom || last.from !== e.selTo) {
        problem = "wrapper content does not cover the selection";
        return;
      }
      found = true;
      return;
    }
    // Function form: a Hash at wrapFrom, then a FuncCall ending at the `]`.
    if (n.kind !== "Hash" || n.from !== e.wrapFrom) return;
    if (!parent || parent.kind !== "Markup") {
      problem = "function call is not in markup";
      return;
    }
    const idx = parent.children.indexOf(n);
    const call = parent.children[idx + 1];
    if (!call || call.kind !== "FuncCall" || call.to !== e.wrapTo) {
      problem = "the call does not end at its closing bracket";
      return;
    }
    const ident = call.children[0];
    if (!ident || ident.kind !== "Ident" || after.slice(ident.from, ident.to) !== e.name) {
      problem = "wrong function";
      return;
    }
    const args = call.children[call.children.length - 1];
    const block = args?.children[args.children.length - 1];
    const lb = block?.children[0];
    const rb = block?.children[block.children.length - 1];
    if (
      !args ||
      args.kind !== "Args" ||
      !block ||
      block.kind !== "ContentBlock" ||
      !lb ||
      !rb ||
      lb.kind !== "LeftBracket" ||
      rb.kind !== "RightBracket" ||
      lb.to !== e.selFrom ||
      rb.from !== e.selTo
    ) {
      problem = "content block does not cover the selection";
      return;
    }
    found = true;
  });
  return found ? null : problem;
}

function lineStartsWith(after: string, root: TNode, line: TargetLine): string | null {
  let start = line.afterFrom;
  while (start < line.afterTo && /[ \t]/.test(after.charAt(start))) start++;
  let item: TNode | null = null;
  walk(root, null, (n) => {
    if (!item && n.from === start && LINE_ITEM_KINDS.has(n.kind)) item = n;
  });
  const found = item as TNode | null;
  const k = line.kind;
  if (k.type === "plain") return found ? `line became a ${found.kind}` : null;
  const want = k.type === "heading" ? "Heading" : k.type === "list" ? "ListItem" : "EnumItem";
  if (!found || found.kind !== want) return `line is not a ${want}`;
  if (k.type === "heading") {
    const marker = found.children[0];
    if (!marker || marker.kind !== "HeadingMarker" || marker.to - marker.from !== k.level) {
      return "wrong heading level";
    }
  }
  return null;
}

/** D-044(a) per-character check for the given parts; null when fine. */
function outsideProblem(before: string, after: string, leavesBefore: Leaf[], leavesAfter: Leaf[], parts: EditPart[]): string | null {
  const inside = (c: number) => parts.some((p) => p.span.beforeFrom <= c && c < p.span.beforeTo);
  for (const l of leavesBefore) {
    if (l.from === l.to) continue; // an empty node carries no text
    for (let c = l.from; c < l.to; c++) {
      if (inside(c)) continue;
      const m = mapOutside(c, parts);
      // D-047(a): whitespace only needs to be the same character.
      if (/\s/.test(before.charAt(c))) {
        if (after.charAt(m) !== before.charAt(c)) return `text outside the edit changed at ${c}`;
        continue;
      }
      const a = leafAt(leavesAfter, m);
      if (!a || !sameKind(l.kind, a.kind) || l.path !== a.path) {
        return `text outside the edit changed meaning at ${c}`;
      }
    }
  }
  return null;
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

export function validateEdit(before: string, after: string, info: EditInfo): Validation {
  const beforeRoot = parseTypst(before);
  const afterRoot = parseTypst(after);

  // (a) No new errors, and none inside an edit span.
  const errsBefore = collectErrors(beforeRoot);
  const errsAfter = collectErrors(afterRoot);
  if (errsAfter.length > errsBefore.length) return fail(`new syntax error: ${errsAfter[0]?.message ?? ""}`);
  for (const p of info.parts) {
    const hit = errsAfter.find((e) => overlaps(e.from, e.to, p.span.afterFrom, p.span.afterTo));
    if (hit) return fail(`syntax error in the edit: ${hit.message}`);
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
          if (!hasLeaf(leavesAfter, from, from + (l.to - l.from), l.kind, null)) {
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
      let ok = false;
      walk(afterRoot, null, (n, parent) => {
        if (n.kind !== "Raw" || n.from !== e.rawFrom || n.to !== e.rawTo) return;
        const first = n.children[0];
        if (parent?.kind === "Markup" && first?.kind === "RawDelim" && first.to - first.from >= 3) ok = true;
      });
      if (!ok) return fail("the fence is not one raw block");
    }
  }

  // D-044(a): every character outside the edit keeps its leaf kind and path
  // (D-047(a): whitespace only keeps its character).
  const problem = outsideProblem(before, after, leavesBefore, leavesAfter, info.parts);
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
    const p2 = outsideProblem(before, after, leavesBefore, leavesAfter, [{ span: minimal, expect: { type: "replace" } }]);
    if (p2) return fail(`${p2} (minimal diff)`);
  }
  return { ok: true };
}
