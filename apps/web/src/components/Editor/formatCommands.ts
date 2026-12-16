import { isolateHistory } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import type { ChangeSpec, EditorState, SelectionRange, Text, TransactionSpec } from "@codemirror/state";

export type FormatFn = (state: EditorState) => TransactionSpec | null;
export type TypstColour = "red" | "orange" | "green" | "blue" | "purple" | "gray";

export const TYPST_COLOURS: readonly TypstColour[] = ["red", "orange", "green", "blue", "purple", "gray"];

const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const LETTER = /\p{L}/u;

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

function isWord(ch: string): boolean {
  return ch !== "" && WORD_CHAR.test(ch);
}

function isLetter(ch: string): boolean {
  return ch !== "" && LETTER.test(ch);
}

function isApostrophe(ch: string): boolean {
  return ch === "'" || ch === "\u2019";
}

/** D-030(a): is the char just before pos a word char? */
function wordBefore(doc: Text, pos: number): boolean {
  const ch = charBefore(doc, pos);
  if (isApostrophe(ch)) return isLetter(charBefore(doc, pos - ch.length)) && isLetter(charAfter(doc, pos));
  return isWord(ch);
}

/** D-030(a): is the char at pos a word char? */
function wordAfter(doc: Text, pos: number): boolean {
  const ch = charAfter(doc, pos);
  if (isApostrophe(ch)) return isLetter(charBefore(doc, pos)) && isLetter(charAfter(doc, pos + ch.length));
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

/** D-003 rule 1(a) with D-030(b) conditions; returns the outer markers' extent or false. */
function canUnwrapOutside(doc: Text, from: number, to: number, open: string, close: string): boolean {
  if (doc.sliceString(Math.max(0, from - open.length), from) !== open) return false;
  if (doc.sliceString(to, to + close.length) !== close) return false;
  if (!innerOk(open, close, doc.sliceString(from, to))) return false;
  if (open === close) {
    if (wordBefore(doc, from - open.length)) return false;
    if (wordAfter(doc, to + close.length)) return false;
  }
  return true;
}

function wrapRanges(state: EditorState, open: string, close: string): TransactionSpec {
  const doc = state.doc;
  const spec = state.changeByRange((range) => {
    const { from, to } = range;
    if (!range.empty) {
      if (canUnwrapOutside(doc, from, to, open, close)) {
        return {
          changes: [
            { from: from - open.length, to: from },
            { from: to, to: to + close.length },
          ],
          range: dirRange(range, from - open.length, to - open.length),
        };
      }
      const text = doc.sliceString(from, to);
      if (
        text.length >= open.length + close.length &&
        text.startsWith(open) &&
        text.endsWith(close) &&
        innerOk(open, close, text.slice(open.length, text.length - close.length))
      ) {
        return {
          changes: [
            { from, to: from + open.length },
            { from: to - close.length, to },
          ],
          range: dirRange(range, from, to - open.length - close.length),
        };
      }
      return {
        changes: [
          { from, insert: open },
          { from: to, insert: close },
        ],
        range: dirRange(range, from + open.length, to + open.length),
      };
    }
    const pos = from;
    // D-030(c): an empty pair toggles off.
    if (
      pos >= open.length &&
      doc.sliceString(pos - open.length, pos) === open &&
      doc.sliceString(pos, pos + close.length) === close
    ) {
      return {
        changes: { from: pos - open.length, to: pos + close.length },
        range: EditorSelection.cursor(pos - open.length),
      };
    }
    const word = wordAround(doc, pos);
    if (word) {
      if (canUnwrapOutside(doc, word.from, word.to, open, close)) {
        return {
          changes: [
            { from: word.from - open.length, to: word.from },
            { from: word.to, to: word.to + close.length },
          ],
          range: EditorSelection.cursor(pos - open.length),
        };
      }
      return {
        changes: [
          { from: word.from, insert: open },
          { from: word.to, insert: close },
        ],
        range: EditorSelection.cursor(pos + open.length),
      };
    }
    return {
      changes: { from: pos, insert: open + close },
      range: EditorSelection.cursor(pos + open.length),
    };
  });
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
    changed = true;
    return wrapRange(state, range, open, "]");
  });
  if (!changed) return null;
  return { ...spec, ...meta() };
}

/** Rule 1(c), 2 (wrap only) and 3 for a single range. */
function wrapRange(state: EditorState, range: SelectionRange, open: string, close: string) {
  const doc = state.doc;
  const { from, to } = range;
  if (!range.empty) {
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
  const base = "@" + (label ?? "");
  const doc = state.doc;
  const spec = state.changeByRange((range) => {
    const pre = wordBefore(doc, range.from) ? " " : "";
    const post = wordAfter(doc, range.to) ? " " : "";
    return {
      changes: { from: range.from, to: range.to, insert: pre + base + post },
      range: EditorSelection.cursor(range.from + pre.length + base.length),
    };
  });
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
