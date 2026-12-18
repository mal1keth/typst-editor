// Generates history-vectors.json (HD-1, D-057, D-063): known answers for
// history/diff.rs's bounded diff.
// - `equal` rows: Phase C's history-patch.test.ts inputs (wholeFilePatch cases and
//   filePatch pairs), whose expected output is jsdiff 8.0.3 createPatch (D-028).
// - `large` rows: built from segment recipes ([text, repeat] pairs, concatenated) or
//   the `replace-all` generator (Phase C's replaceAllTexts, ported in diff.rs's tests),
//   pinned by the sha256 and byte length of the expected output (too large to store).
//   `over` rows have a middle over 256 KiB (UTF-16 code units) and expect Phase C's
//   filePatch (its single whole-middle hunk); the others expect createPatch.
// filePatch / wholeFilePatch below are copied verbatim from perf/phase-c
// the Node server's src/lib/history.ts lines 6-163 (exports dropped).
// Run: node rust-server/tests/fixtures/gen-history-vectors.mts (Node >= 23.6 strips the types)
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(join(here, "../../../tests/parity/package.json"));
const diffLib = await import(pathToFileURL(req.resolve("diff")).href);
const { createPatch, formatPatch } = diffLib;
// Counts filePatch's calls into jsdiff: zero calls means the middle was over the limit.
let structuredCalls = 0;
const structuredPatch = (...args: unknown[]) => {
  structuredCalls++;
  return diffLib.structuredPatch(...args);
};

// ---- verbatim from perf/phase-c, the Node server's src/lib/history.ts:6-163 ----
const GROUP_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
/** A diff gives up after this long; the entry then holds the whole file (see wholeFilePatch). */
const DIFF_TIMEOUT_MS = 100;

/** A middle (what is left after the common lines are trimmed) over this many characters is not diffed. */
const MAX_DIFFED_MIDDLE = 256 * 1024;
/** Lines of context on each side of a change. */
const CONTEXT_LINES = 3;

const NO_NEWLINE = "\\ No newline at end of file";

function splitLines(text: string): string[] {
  if (text === "") return [];
  const list = text.split("\n");
  if (text.endsWith("\n")) list.pop();
  return list;
}

/**
 * A unified diff of `oldStr` to `newStr`, in jsdiff's createPatch format
 * (context 3). The lines the texts share at the start and the end are
 * trimmed first (by string comparison, at line boundaries), so the cost of a
 * small edit does not grow with the size of the document. What is left is
 * diffed by jsdiff, which gives up after DIFF_TIMEOUT_MS; a middle that is
 * too large to diff, or a diff that gave up, becomes one hunk that removes
 * every old line and adds every new line.
 */
function filePatch(path: string, oldStr: string, newStr: string): string {
  const headers = { oldFileName: path, newFileName: path, oldHeader: "", newHeader: "" };
  if (oldStr === newStr) return formatPatch({ ...headers, hunks: [] });

  const oldLen = oldStr.length;
  const newLen = newStr.length;
  const minLen = Math.min(oldLen, newLen);

  // Common prefix, counting its newlines on the way.
  let p = 0;
  let prefixNewlines = 0;
  while (p < minLen) {
    const ch = oldStr.charCodeAt(p);
    if (ch !== newStr.charCodeAt(p)) break;
    if (ch === 10) prefixNewlines++;
    p++;
  }
  // Back up to the start of the line the texts first differ in (the newlines
  // before it are all inside the prefix, so the count stays right).
  const prefixEnd = p === 0 ? 0 : oldStr.lastIndexOf("\n", p - 1) + 1;

  // Common suffix, not overlapping the prefix.
  let s = 0;
  const maxSuffix = minLen - p;
  while (s < maxSuffix && oldStr.charCodeAt(oldLen - 1 - s) === newStr.charCodeAt(newLen - 1 - s)) s++;
  // Advance to the start of a line in both texts.
  let suffixLen = s;
  if (s > 0) {
    const atBoundary = oldStr.charCodeAt(oldLen - s - 1) === 10 && newStr.charCodeAt(newLen - s - 1) === 10;
    if (!atBoundary) {
      const idx = oldStr.indexOf("\n", oldLen - s);
      suffixLen = idx < 0 ? 0 : oldLen - (idx + 1);
    }
  }
  const oldMidEnd = oldLen - suffixLen;
  const newMidEnd = newLen - suffixLen;

  // Up to CONTEXT_LINES lines of the prefix and of the suffix join the
  // middles, so jsdiff writes the context lines (and the no-newline marker)
  // itself.
  let ctxStart = prefixEnd;
  let ctxBefore = 0;
  while (ctxBefore < CONTEXT_LINES && ctxStart > 0) {
    ctxStart = ctxStart - 2 < 0 ? 0 : oldStr.lastIndexOf("\n", ctxStart - 2) + 1;
    ctxBefore++;
  }
  let ctxEndOffset = 0; // chars of the suffix taken as context
  for (let i = 0; i < CONTEXT_LINES && ctxEndOffset < suffixLen; i++) {
    const idx = oldStr.indexOf("\n", oldMidEnd + ctxEndOffset);
    ctxEndOffset = idx < 0 ? suffixLen : idx + 1 - oldMidEnd;
  }
  const oldExt = oldStr.slice(ctxStart, oldMidEnd + ctxEndOffset);
  const newExt = newStr.slice(ctxStart, newMidEnd + ctxEndOffset);
  const lineShift = prefixNewlines - ctxBefore;

  const oldMid = oldStr.slice(prefixEnd, oldMidEnd);
  const newMid = newStr.slice(prefixEnd, newMidEnd);

  if (oldMid.length <= MAX_DIFFED_MIDDLE && newMid.length <= MAX_DIFFED_MIDDLE) {
    const patch = structuredPatch(path, path, oldExt, newExt, "", "", {
      context: CONTEXT_LINES,
      timeout: DIFF_TIMEOUT_MS,
    });
    if (patch) {
      for (const h of patch.hunks) {
        h.oldStart += lineShift;
        h.newStart += lineShift;
      }
      return formatPatch(patch);
    }
  }

  // One hunk: the context, every old middle line removed, every new one added.
  const ctxLines = (text: string, from: number, to: number) => splitLines(text.slice(from, to));
  const before = ctxLines(oldStr, ctxStart, prefixEnd);
  const after = ctxLines(oldStr, oldMidEnd, oldMidEnd + ctxEndOffset);
  const oldLines = splitLines(oldMid);
  const newLines = splitLines(newMid);
  const lines: string[] = [];
  for (const l of before) lines.push(" " + l);
  const side = (sign: string, list: string[], text: string) => {
    for (const l of list) lines.push(sign + l);
    // Only the end of the file can lack a newline: the middle ends there when no suffix is left.
    if (list.length > 0 && suffixLen === 0 && !text.endsWith("\n")) lines.push(NO_NEWLINE);
  };
  side("-", oldLines, oldMid);
  side("+", newLines, newMid);
  for (const l of after) lines.push(" " + l);
  if (after.length > 0 && ctxEndOffset === suffixLen && !oldStr.endsWith("\n")) lines.push(NO_NEWLINE);
  return formatPatch({
    ...headers,
    hunks: [
      {
        oldStart: lineShift + 1,
        oldLines: before.length + oldLines.length + after.length,
        newStart: lineShift + 1,
        newLines: before.length + newLines.length + after.length,
        lines,
      },
    ],
  });
}

/**
 * The whole-file patch, built without diffing: one hunk that removes every
 * old line and adds every new line, in createPatch's format (the same
 * headers, hunk ranges and "No newline at end of file" markers), so the
 * History view and jsdiff's applyPatch read it like any other entry.
 */
function wholeFilePatch(path: string, oldStr: string, newStr: string): string {
  const out = [`Index: ${path}`, "=".repeat(67), `--- ${path}\t`, `+++ ${path}\t`];
  if (oldStr !== newStr) {
    const lines = (text: string) => {
      if (text === "") return [];
      const list = text.split("\n");
      if (text.endsWith("\n")) list.pop();
      return list;
    };
    const oldLines = lines(oldStr);
    const newLines = lines(newStr);
    const range = (n: number) => `${n === 0 ? 0 : 1},${n}`;
    out.push(`@@ -${range(oldLines.length)} +${range(newLines.length)} @@`);
    const side = (sign: string, list: string[], text: string) => {
      for (const line of list) out.push(sign + line);
      if (list.length > 0 && !text.endsWith("\n")) out.push("\\ No newline at end of file");
    };
    side("-", oldLines, oldStr);
    side("+", newLines, newStr);
  }
  return out.join("\n") + "\n";
}
// ---- end of the verbatim copy ----

const FILE = "main.typ";

// ---- equal rows: Phase C history-patch.test.ts inputs, expected = createPatch ----
const equal: { name: string; file: string; old: string; new: string; patch: string }[] = [];
const addEqual = (name: string, a: string, b: string) =>
  equal.push({ name, file: FILE, old: a, new: b, patch: createPatch(FILE, a, b, "", "", { context: 3 }) });

// describe("wholeFilePatch"): texts with no line in common.
const wholeCases: [string, string][] = [
  ["", "x\ny\n"],
  ["x\ny\n", ""],
  ["a\nb", ""],
  ["", "a\nb"],
  ["a\nb\n", "c\nd"],
  ["a\nb", "c\nd\n"],
  ["a", "b"],
  ["a\n", "b\n"],
  ["a\nb\nc\n", "x\ny"],
  ["same\n", "same\n"],
];
wholeCases.forEach(([a, b], i) => addEqual(`whole ${i}`, a, b));
// "applies both ways, on any texts" adds these two.
addEqual("whole one line changed", "a\nb\nc\n", "a\nX\nc\n");
addEqual("whole append without newline", "keep\n", "keep\nmore");

// describe("filePatch, trimming the lines the texts share").
const nums = (n: number, f: (i: number) => string = (i) => `line ${i}`) =>
  Array.from({ length: n }, (_, i) => f(i)).join("\n") + "\n";
const base = nums(50);
const lines = base.split("\n");
const edit = (idx: number, to: string) => {
  const l = [...lines];
  l[idx] = to;
  return l.join("\n");
};
const pairs: [string, string, string][] = [
  ["edit at start", base, edit(0, "changed")],
  ["edit in the middle", base, edit(25, "changed")],
  ["edit at the end", base, edit(49, "changed")],
  ["multi-hunk", base, edit(3, "a").split("\n").map((l, i) => (i === 20 || i === 40 ? "z" + l : l)).join("\n")],
  ["two close hunks", base, edit(10, "a").replace("line 13", "b")],
  ["insert a line", base, base.replace("line 7\n", "line 7\nnew\n")],
  ["delete a line", base, base.replace("line 7\n", "")],
  ["empty to text", "", base],
  ["text to empty", base, ""],
  ["empty to empty", "", ""],
  ["identical", base, base],
  ["no trailing newline, both", base.trimEnd(), edit(49, "changed").trimEnd()],
  ["no trailing newline, added", base, base.trimEnd()],
  ["no trailing newline, removed", base.trimEnd(), base],
  ["no trailing newline, edit before", base.trimEnd(), edit(2, "x").trimEnd()],
  ["append to a last line", "a\nb", "a\nbc"],
  ["append lines", "a\nb\n", "a\nb\nc\nd\n"],
  ["prefix of the other", "a\nb", "a\nb\n"],
  ["CRLF", base.replaceAll("\n", "\r\n"), edit(30, "changed").replaceAll("\n", "\r\n")],
  ["CRLF to LF", base.replaceAll("\n", "\r\n"), base],
  ["blank lines", "\n\n\na\n\n\n", "\n\n\nb\n\n\n"],
  ["single chars", "a", "b"],
];
for (const [name, a, b] of pairs) addEqual(name, a, b);
// describe("filePatch") "keeps a real diff when it is quick".
addEqual("keeps a real diff when it is quick", "one\ntwo\nthree\n", "one\n2\nthree\n");

// ---- large rows ----
type Recipe = [string, number][];
const build = (r: Recipe) => r.map(([t, n]) => t.repeat(n)).join("");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

// Phase C's replaceAllTexts (rng and prose from the Node server's scripts/measure-apply-cost.ts).
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const WORDS = "the of and a to in is you that it he was for on are as with his they at be this have from".split(" ");
function prose(r: () => number, chars: number): string {
  const parts: string[] = [];
  let n = 0;
  while (n < chars) {
    const w = r() < 0.08 ? "\n" : WORDS[Math.floor(r() * WORDS.length)] + " ";
    parts.push(w);
    n += w.length;
  }
  return parts.join("").slice(0, chars);
}
function replaceAllTexts(): [string, string] {
  const r = rng(8);
  const parts: string[] = [];
  for (let i = 0; i < 10_000; i++) parts.push(prose(r, 96) + " foo");
  const before = parts.join("");
  return [before, before.replaceAll("foo", "barbaz")];
}

const large: Record<string, unknown>[] = [];
function addLarge(name: string, over: boolean, a: string, b: string, recipe: Record<string, unknown>) {
  structuredCalls = 0;
  const phaseC = filePatch(FILE, a, b);
  const isOver = structuredCalls === 0 && a !== b;
  if (isOver !== over) throw new Error(`${name}: over is ${isOver}, declared ${over}`);
  const patch = over ? phaseC : createPatch(FILE, a, b, "", "", { context: 3 });
  large.push({ name, over, ...recipe, sha256: sha(patch), bytes: Buffer.byteLength(patch, "utf8") });
}
function addRecipe(name: string, over: boolean, oldR: Recipe, newR: Recipe) {
  addLarge(name, over, build(oldR), build(newR), { old: oldR, new: newR });
}

{
  const [a, b] = replaceAllTexts();
  addLarge("replace-all 1 MB", true, a, b, { gen: "replace-all" });
}
{
  // Phase C: "8 MiB of one-line-per-byte text with one big middle line change".
  const n = Math.ceil((8 * 1024 * 1024) / 3);
  addRecipe("400 KB middle line in 8 MiB", true, [["ab\n", n]], [["ab\n", 1_000_000], ["Z", 400_000], ["\n", 1], ["ab\n", n - 1_000_001]]);
}
const head: [string, number] = ["head\n", 5];
const tail: Recipe = [["tail\n", 2], ["end", 1]];
// 131071 surrogate pairs + "x\n" = 262144 UTF-16 code units (but 524290 UTF-8 bytes): not over.
addRecipe("emoji middle at the limit", false, [head, ["😀", 131_071], ["x\n", 1], ...tail], [head, ["😁", 131_071], ["x\n", 1], ...tail]);
addRecipe("emoji middle one over", true, [head, ["😀", 131_071], ["xx\n", 1], ...tail], [head, ["😁", 131_071], ["xx\n", 1], ...tail]);
addRecipe("ascii middle at the limit", false, [head, ["a", 262_143], ["\n", 1], ...tail], [head, ["b", 262_143], ["\n", 1], ...tail]);
addRecipe("ascii middle one over, new side only", true, [head, ["a\n", 1], ...tail], [head, ["b", 262_144], ["\n", 1], ...tail]);
addRecipe("over, no suffix, no trailing newline", true, [["a\n", 3], ["q", 300_000]], [["a\n", 3], ["r", 300_000]]);
addRecipe("over, create from empty", true, [], [["new line\n", 40_000]]);
addRecipe("over, delete to empty", true, [["old line\n", 40_000]], []);
addRecipe("over, to empty with no newline", true, [["old line\n", 40_000], ["last", 1]], []);
addRecipe("over, CRLF", true, [["keep\r\n", 4], ["one\r\n", 100_000], ["keep\r\n", 4]], [["keep\r\n", 4], ["two\r\n", 100_000], ["keep\r\n", 4]]);
addRecipe("over, one-char lines", true, [["a\n", 200_000]], [["b\n", 200_000]]);
addRecipe("over, suffix reaches into a changed char", true, [["x\n", 1], ["é\n", 1]], [["x\n", 1], ["ê\n", 1], ["Q", 300_000], ["\n", 1], ["é\n", 1]]);
addRecipe("over, prefix ends inside a surrogate pair", true, [["a\n", 1], ["😀\n", 1]], [["a\n", 1], ["😁\n", 1], ["Q", 300_000], ["\n😀\n", 1]]);
addRecipe("over, suffix starts inside a surrogate pair", true, [["a\n", 1], ["Q", 300_000], ["\nz😀", 1]], [["a\n", 1], ["R", 300_000], ["\nz\u{1FA00}", 1]]);
addRecipe("over, context lines without newline at the end", true, [["c\n", 6], ["m", 300_000], ["\nt\nu", 1]], [["c\n", 6], ["n", 300_000], ["\nt\nu", 1]]);
addRecipe("over, blank context lines", true, [["\n", 5], ["m", 300_000], ["\n\n\n\n\n", 1]], [["\n", 5], ["n", 300_000], ["\n\n\n\n\n", 1]]);

writeFileSync(join(here, "history-vectors.json"), JSON.stringify({ equal, large }, null, 1) + "\n");
console.log(`wrote ${equal.length} equal and ${large.length} large vectors`);
