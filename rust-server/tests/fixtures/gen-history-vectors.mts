// Generates history-vectors.json (HD-1, D-057): known answers for history/diff.rs's
// bounded diff. `equal` rows are jsdiff 8.0.3 createPatch output (Phase C's
// history-patch.test.ts inputs, which Phase C asserts filePatch equals);
// `large` rows are built from segment recipes ([text, repeat] pairs, concatenated)
// and pinned by the sha256 of Phase C's filePatch output (too large to store).
// filePatch / wholeFilePatch below are copied verbatim from perf/phase-c
// apps/server/src/lib/history.ts lines 6-163 (exports dropped).
// Run: node rust-server/tests/fixtures/gen-history-vectors.mts (Node >= 23.6 strips the types)
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(join(here, "../../../apps/server/package.json"));
const { createPatch, formatPatch, structuredPatch } = await import(pathToFileURL(req.resolve("diff")).href);

// ---- verbatim from perf/phase-c apps/server/src/lib/history.ts:6-163 ----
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

const vec = JSON.parse(readFileSync(join(here, "jsdiff-vectors.json"), "utf8"));
let bad = 0;
for (const v of vec) if (filePatch(v.file, v.old, v.new) !== v.patch) { bad++; console.log("MISMATCH", v.name); console.log(filePatch(v.file, v.old, v.new)); }
console.log("checked", vec.length, "bad", bad);
