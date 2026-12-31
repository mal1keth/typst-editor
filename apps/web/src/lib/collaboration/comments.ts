import * as Y from "yjs";
import type { CommentAnchor, CommentThread, CommentWords } from "@/lib/api";

/** The longest passage a comment stands on; a longer selection is cut. */
export const MAX_WORDS = 2000;
/** How much is kept of the text on each side. */
const CONTEXT = 64;

export interface Range {
  from: number;
  to: number;
}

/** The anchor of a passage that is not empty: the ids of its first and last character. */
export function anchorAt(ytext: Y.Text, lineage: string, { from, to }: Range): CommentAnchor {
  const id = (index: number): [number, number] => {
    const { client, clock } = Y.createRelativePositionFromTypeIndex(ytext, index).item!;
    return [client, clock];
  };
  return { lineage, start: id(from), end: id(to - 1) };
}

export function wordsAt(text: string, { from, to }: Range): CommentWords {
  return [text.slice(Math.max(0, from - CONTEXT), from), text.slice(from, to), text.slice(to, to + CONTEXT)];
}

/** The passage between the anchor's characters, wherever they are now; null when nothing of it is left. */
function anchored(ytext: Y.Text, anchor: CommentAnchor, followUndo: boolean): Range | null {
  // To the right of the last character, so that what is typed after it stays outside.
  const at = ([client, clock]: [number, number], assoc: number) => {
    const position = Y.createRelativePositionFromJSON({ item: { client, clock }, assoc });
    const found = Y.createAbsolutePositionFromRelativePosition(position, ytext.doc!, followUndo);
    return found?.type === ytext ? found.index : null;
  };
  const [from, to] = [at(anchor.start, 0), at(anchor.end, -1)];
  return from !== null && to !== null && from < to ? { from, to } : null;
}

/** Where the words stand with what was around them: only if that is certain, so once, and not by a few characters. */
function findWords(text: string, [before, words, after]: CommentWords): Range | null {
  const passage = before + words + after;
  const at = text.indexOf(passage);
  if (at < 0 || text.indexOf(passage, at + 1) >= 0) return null;
  if (before.length + after.length < CONTEXT && passage !== text) return null;
  const from = at + before.length;
  return { from, to: from + words.length };
}

/**
 * Where a thread stands in the text now, or null. `anchor`: its new anchor, when the stored one doesn't lead there
 * for everybody: it is from an earlier lineage, or Yjs has given text brought back by an undo new ids, which only
 * the tab that undid it can follow (D-541).
 */
export function locate(
  ytext: Y.Text,
  lineage: string,
  text: string,
  { anchor, words }: Pick<CommentThread, "anchor" | "words">,
): (Range & { anchor?: CommentAnchor }) | null {
  const range = anchor.lineage === lineage ? anchored(ytext, anchor, true) : null;
  // A change from outside can replace the last character with a whole chapter.
  if (range && range.to - range.from <= words[1].length + MAX_WORDS) {
    const stored = anchored(ytext, anchor, false);
    if (stored?.from === range.from && stored.to === range.to) return range;
    return { ...range, anchor: anchorAt(ytext, lineage, range) };
  }
  const found = findWords(text, words);
  return found && { ...found, anchor: anchorAt(ytext, lineage, found) };
}
