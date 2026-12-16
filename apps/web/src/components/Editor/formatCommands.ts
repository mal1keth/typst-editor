import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import type { ChangeSpec, EditorState, SelectionRange, Text, TransactionSpec } from "@codemirror/state";

export type FormatFn = (state: EditorState) => TransactionSpec | null;
export type TypstColour = "red" | "orange" | "green" | "blue" | "purple" | "gray";

export const TYPST_COLOURS: readonly TypstColour[] = ["red", "orange", "green", "blue", "purple", "gray"];

const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const MARKERS = ["*", "_", "$", "`"];

/** D-002 metadata, shared by every non-null spec. */
function meta(): Pick<TransactionSpec, "userEvent" | "annotations" | "scrollIntoView"> {
  return { userEvent: "input.format", annotations: isolateHistory.of("full"), scrollIntoView: true };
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
  return ch === "'" || ch === "\u2019" || ch === "_";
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

/** The maximal run of word chars touching pos, or null. */
function wordAround(doc: Text, pos: number): { from: number; to: number } | null {
  if (!wordBefore(doc, pos) && !wordAfter(doc, pos)) return null;
  let from = pos;
  while (wordBefore(doc, from)) from -= charBefore(doc, from).length;
  let to = pos;
  while (wordAfter(doc, to)) to += charAfter(doc, to).length;
  return { from, to };
}

/** A range from a to b (a <= b) with the direction of `like` (D-030(d)). */
function dirRange(like: SelectionRange, a: number, b: number): SelectionRange {
  return like.anchor > like.head ? EditorSelection.range(b, a) : EditorSelection.range(a, b);
}

function bracketsBalance(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/** D-030(b): may the markers around/inside `inner` be unwrapped? */
function innerOk(open: string, close: string, inner: string): boolean {
  return open === close ? !inner.includes(open) : bracketsBalance(inner);
}

const BEFORE_OK = new Set(["(", "[", "{", '"', "'", "\u201c", "\u2018"]);
const AFTER_OK = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", '"', "'", "\u201d", "\u2019"]);

/** D-003 rule 1(a) with D-030(b) and D-033(e) conditions. */
function canUnwrapOutside(doc: Text, from: number, to: number, open: string, close: string): boolean {
  if (doc.sliceString(Math.max(0, from - open.length), from) !== open) return false;
  if (doc.sliceString(to, to + close.length) !== close) return false;
  if (!innerOk(open, close, doc.sliceString(from, to))) return false;
  if (open === close) {
    const b = charBefore(doc, from - open.length);
    const a = charAfter(doc, to + close.length);
    if (b !== "" && !/\s/.test(b) && !BEFORE_OK.has(b)) return false;
    if (a !== "" && !/\s/.test(a) && !AFTER_OK.has(a)) return false;
  }
  return true;
}

function countOf(text: string, ch: string): number {
  return text.split(ch).length - 1;
}

/** Number of `ch` not between two base word chars. */
function freeCount(text: string, ch: string): number {
  const chars = Array.from(text);
  let n = 0;
  chars.forEach((c, i) => {
    if (c !== ch) return;
    if (!(isWord(chars[i - 1] ?? "") && isWord(chars[i + 1] ?? ""))) n += 1;
  });
  return n;
}

/** D-037: odd count of free `*`, free `_`, `$` or `` ` ``. */
function oddMarkers(text: string): boolean {
  return (
    freeCount(text, "*") % 2 === 1 ||
    freeCount(text, "_") % 2 === 1 ||
    countOf(text, "$") % 2 === 1 ||
    countOf(text, "`") % 2 === 1
  );
}

/** D-033(b): must wrapping doc[from, to) be refused? */
function refuseWrap(doc: Text, from: number, to: number, open: string, close: string): boolean {
  const text = doc.sliceString(from, to);
  const sym = open === close;
  if (oddMarkers(text)) return true;
  if (!bracketsBalance(text)) return true;
  const b = charBefore(doc, from);
  const a = charAfter(doc, to);
  if (MARKERS.includes(b) && isWord(charBefore(doc, from - b.length))) return true;
  if (MARKERS.includes(a) && isWord(charAfter(doc, to + a.length))) return true;
  if (sym) {
    if (b === open || a === close) return true;
    if ((open === "$" || open === "`") && (text.includes(open) || /\n[ \t]*\n/.test(text))) return true;
  }
  return false;
}

/** D-033(c): the markers to wrap doc[from, to) with. */
function wrapMarkers(doc: Text, from: number, to: number, open: string, close: string): [string, string] {
  if (open !== "*" && open !== "_") return [open, close];
  const text = doc.sliceString(from, to);
  const own = open === "*" ? text.includes("*") : freeCount(text, "_") > 0;
  if (own || /\n[ \t]*\n/.test(text) || isWord(charBefore(doc, from)) || isWord(charAfter(doc, to))) {
    return open === "*" ? ["#strong[", "]"] : ["#emph[", "]"];
  }
  return [open, close];
}

function wrapRanges(state: EditorState, open: string, close: string): TransactionSpec | null {
  const doc = state.doc;
  let changed = false;
  const spec = state.changeByRange((range) => {
    const { from, to } = range;
    const done = <T,>(r: T): T => {
      changed = true;
      return r;
    };
    if (!range.empty) {
      if (canUnwrapOutside(doc, from, to, open, close)) {
        return done({
          changes: [
            { from: from - open.length, to: from },
            { from: to, to: to + close.length },
          ],
          range: dirRange(range, from - open.length, to - open.length),
        });
      }
      const text = doc.sliceString(from, to);
      if (
        text.length >= open.length + close.length &&
        text.startsWith(open) &&
        text.endsWith(close) &&
        innerOk(open, close, text.slice(open.length, text.length - close.length))
      ) {
        return done({
          changes: [
            { from, to: from + open.length },
            { from: to - close.length, to },
          ],
          range: dirRange(range, from, to - open.length - close.length),
        });
      }
      if (refuseWrap(doc, from, to, open, close)) return { range };
      const [o, c] = wrapMarkers(doc, from, to, open, close);
      return done({
        changes: [
          { from, insert: o },
          { from: to, insert: c },
        ],
        range: dirRange(range, from + o.length, to + o.length),
      });
    }
    const pos = from;
    // D-030(c) / D-033(d): an empty pair toggles off, unless glued to a word.
    if (
      pos >= open.length &&
      doc.sliceString(pos - open.length, pos) === open &&
      doc.sliceString(pos, pos + close.length) === close &&
      !isWord(charBefore(doc, pos - open.length)) &&
      !isWord(charAfter(doc, pos + close.length))
    ) {
      return done({
        changes: { from: pos - open.length, to: pos + close.length },
        range: EditorSelection.cursor(pos - open.length),
      });
    }
    const word = wordAround(doc, pos);
    if (word) {
      if (canUnwrapOutside(doc, word.from, word.to, open, close)) {
        return done({
          changes: [
            { from: word.from - open.length, to: word.from },
            { from: word.to, to: word.to + close.length },
          ],
          range: EditorSelection.cursor(pos - open.length),
        });
      }
      if (refuseWrap(doc, word.from, word.to, open, close)) return { range };
      const [o, c] = wrapMarkers(doc, word.from, word.to, open, close);
      return done({
        changes: [
          { from: word.from, insert: o },
          { from: word.to, insert: c },
        ],
        range: EditorSelection.cursor(pos + o.length),
      });
    }
    if (MARKERS.includes(charBefore(doc, pos)) || MARKERS.includes(charAfter(doc, pos))) return { range };
    return done({
      changes: { from: pos, insert: open + close },
      range: EditorSelection.cursor(pos + open.length),
    });
  });
  if (!changed) return null;
  return { ...spec, ...meta() };
}

export function toggleMarkup(state: EditorState, open: string, close: string): TransactionSpec | null {
  return wrapRanges(state, open, close);
}

export function toggleFunction(state: EditorState, name: string): TransactionSpec | null {
  return wrapRanges(state, `#${name}[`, "]");
}

const COLOUR_OPEN = /#text\(fill: (red|orange|green|blue|purple|gray)\)\[$/;

export function setTextColour(state: EditorState, colour: TypstColour): TransactionSpec | null {
  const doc = state.doc;
  const open = `#text(fill: ${colour})[`;
  let changed = false;
  const spec = state.changeByRange((range) => {
    const { from, to } = range;
    // D-027: a cursor inside a word checks the word's range.
    const word = range.empty ? wordAround(doc, from) : null;
    const checkFrom = word ? word.from : from;
    const checkTo = word ? word.to : to;
    const before = doc.sliceString(Math.max(0, checkFrom - 40), checkFrom);
    const m = COLOUR_OPEN.exec(before);
    if (m && doc.sliceString(checkTo, checkTo + 1) === "]") {
      const old = m[1]!;
      const diff = colour.length - old.length;
      const wordFrom = checkFrom - 2 - old.length;
      if (diff === 0 && old === colour) return { range };
      changed = true;
      return {
        changes: { from: wordFrom, to: wordFrom + old.length, insert: colour },
        range: EditorSelection.range(range.anchor + diff, range.head + diff), // direction kept
      };
    }
    const wrapped = wrapRange(state, range, open, "]");
    if (!wrapped) return { range };
    changed = true;
    return wrapped;
  });
  if (!changed) return null;
  return { ...spec, ...meta() };
}

/** Rule 1(c), 2 (wrap only) and 3 for a single range. */
function wrapRange(state: EditorState, range: SelectionRange, open: string, close: string) {
  const doc = state.doc;
  const { from, to } = range;
  if (!range.empty) {
    if (oddMarkers(doc.sliceString(from, to))) return null;
    return {
      changes: [
        { from, insert: open },
        { from: to, insert: close },
      ],
      range: dirRange(range, from + open.length, to + open.length),
    };
  }
  const word = wordAround(doc, from);
  if (word) {
    if (oddMarkers(doc.sliceString(word.from, word.to))) return null;
    return {
      changes: [
        { from: word.from, insert: open },
        { from: word.to, insert: close },
      ],
      range: EditorSelection.cursor(from + open.length),
    };
  }
  return {
    changes: { from, insert: open + close },
    range: EditorSelection.cursor(from + open.length),
  };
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

/** Builds the spec for a list of changes, mapping selections per D-026. */
function lineSpec(state: EditorState, changes: ChangeSpec[]): TransactionSpec {
  const cs = state.changes(changes);
  const ranges = state.selection.ranges.map((r) => {
    if (r.empty) return EditorSelection.cursor(cs.mapPos(r.from, 1));
    const lo = cs.mapPos(r.from, 1);
    const hi = cs.mapPos(r.to, -1);
    return r.anchor > r.head ? EditorSelection.range(hi, lo) : EditorSelection.range(lo, hi);
  });
  return {
    changes: cs,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    ...meta(),
  };
}

export function setHeading(state: EditorState, level: 0 | 1 | 2 | 3): TransactionSpec | null {
  const lines = touchedLines(state);
  const multi = lines.length > 1;
  const prefix = level > 0 ? "=".repeat(level) + " " : "";
  const changes: ChangeSpec[] = [];
  for (const n of lines) {
    const line = state.doc.line(n);
    if (multi && /^\s*$/.test(line.text)) continue;
    const m = /^(\s*)(=+)(?:\s+|$)/.exec(line.text);
    if (!m && level === 0) continue;
    const indent = m ? m[1]!.length : /^\s*/.exec(line.text)![0].length;
    const oldLen = m ? m[0].length - indent : 0;
    if (m && line.text.slice(indent, indent + oldLen) === prefix) continue;
    changes.push({ from: line.from + indent, to: line.from + indent + oldLen, insert: prefix });
  }
  if (changes.length === 0) return null;
  return lineSpec(state, changes);
}

export function toggleList(state: EditorState, marker: "-" | "+"): TransactionSpec | null {
  const lines = touchedLines(state).map((n) => state.doc.line(n));
  const targets = lines.filter((l) => !/^\s*$/.test(l.text));
  const insert = marker + " ";
  const changes: ChangeSpec[] = [];
  if (targets.length === 0) {
    for (const l of lines) changes.push({ from: l.from, insert });
  } else {
    const escaped = marker.replace(/[-+]/g, "\\$&");
    const removeRe = new RegExp(`^\\s*${escaped}(?:\\s|$)`);
    if (targets.every((l) => removeRe.test(l.text))) {
      for (const l of targets) {
        const indent = /^\s*/.exec(l.text)![0].length;
        const hasSpace = /\s/.test(l.text.charAt(indent + 1));
        changes.push({ from: l.from + indent, to: l.from + indent + (hasSpace ? 2 : 1) });
      }
    } else {
      for (const l of targets) {
        const m = /^(\s*)(-|\+|\d+\.)(?:\s+|$)/.exec(l.text);
        if (m) {
          const indent = m[1]!.length;
          if (l.text.slice(indent, m[0].length) === insert) continue;
          changes.push({ from: l.from + indent, to: l.from + m[0].length, insert });
        } else {
          const indent = /^\s*/.exec(l.text)![0].length;
          changes.push({ from: l.from + indent, insert });
        }
      }
    }
  }
  if (changes.length === 0) return null;
  return lineSpec(state, changes);
}

export function toggleRaw(state: EditorState): TransactionSpec | null {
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
  const changes: ChangeSpec[] = [];
  for (const [a, b] of merged) {
    const first = doc.line(a);
    const last = doc.line(b);
    const prev = a > 1 ? doc.line(a - 1) : null;
    const next = b < doc.lines ? doc.line(b + 1) : null;
    if (prev && next && /^```[^\s`]*$/.test(prev.text) && next.text === "```") {
      changes.push({ from: prev.from, to: first.from });
      changes.push({ from: last.to, to: next.to });
    } else {
      changes.push({ from: first.from, insert: "```\n" });
      changes.push({ from: last.to, insert: "\n```" });
    }
  }
  return lineSpec(state, changes);
}

export function insertReference(state: EditorState, label: string | null): TransactionSpec | null {
  const doc = state.doc;
  let changed = false;
  const spec = state.changeByRange((range) => {
    const afterAt = charBefore(doc, range.from) === "@";
    if (afterAt && label === null) return { range }; // D-037: nothing to insert
    changed = true;
    const base = afterAt ? label! : "@" + (label ?? "");
    const pre = !afterAt && wordBefore(doc, range.from) ? " " : "";
    const post = wordAfter(doc, range.to) ? " " : "";
    return {
      changes: { from: range.from, to: range.to, insert: pre + base + post },
      range: EditorSelection.cursor(range.from + pre.length + base.length),
    };
  });
  if (!changed) return null;
  return { ...spec, ...meta() };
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
