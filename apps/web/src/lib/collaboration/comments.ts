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

type Id = [client: number, clock: number];

/** The anchors of passages that are not empty: the ids of their first and last characters. One walk for all. */
export function anchorsAt(ytext: Y.Text, lineage: string, ranges: Range[]): CommentAnchor[] {
  const ids = new Map<number, Id>();
  const wanted = [...new Set(ranges.flatMap(({ from, to }) => [from, to - 1]))].sort((a, b) => a - b);
  let index = 0;
  for (let item = ytext._start, i = 0; item && i < wanted.length; item = item.right) {
    if (item.deleted || !item.countable) continue;
    for (; wanted[i] < index + item.length; i++) ids.set(wanted[i], [item.id.client, item.id.clock + wanted[i] - index]);
    index += item.length;
  }
  return ranges.map(({ from, to }) => ({ lineage, start: ids.get(from)!, end: ids.get(to - 1)! }));
}

/** `i`, or the place after it, if it is inside of a character of two units: half of one can't be sent. */
export const wholeCharacter = (text: string, i: number) => (/^[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(i - 1, i + 1)) ? i + 1 : i);

export function wordsAt(text: string, { from, to }: Range): CommentWords {
  const start = wholeCharacter(text, Math.max(0, from - CONTEXT));
  return [text.slice(start, from), text.slice(from, to), text.slice(to, wholeCharacter(text, to + CONTEXT - 1))];
}

interface Character {
  item: Y.Item;
  offset: number;
  /** An undo brought it back under this id, which only this tab knows. */
  moved: boolean;
}

function character({ store }: Y.Doc, [client, clock]: Id): Character | null {
  for (let moved = false; ; moved = true) {
    const item = clock < Y.getState(store, client) ? Y.getItem(store, Y.createID(client, clock)) : null;
    if (!(item instanceof Y.Item)) return null;
    const offset = clock - item.id.clock;
    if (!item.redone) return { item, offset, moved };
    [client, clock] = [item.redone.client, item.redone.clock + offset];
  }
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

export interface Located extends Range {
  /** Its new anchor, when the stored one doesn't lead there for everybody. */
  anchor?: CommentAnchor;
  /** The first and the last character of the anchor are still there. */
  whole: boolean;
}

/** Where the threads stand in the text now, by their ids; those that are not to be found are left out (D-541). */
export function locate(
  ytext: Y.Text,
  lineage: string,
  text: string,
  threads: Pick<CommentThread, "id" | "anchor" | "words">[],
): Map<number, Located> {
  const ends = new Map<number, [Character, Character]>();
  const indexes = new Map<Y.Item, number>();
  for (const { id, anchor } of threads) {
    if (anchor.lineage !== lineage) continue;
    const [first, last] = [character(ytext.doc!, anchor.start), character(ytext.doc!, anchor.end)];
    if (!first || !last) continue;
    ends.set(id, [first, last]);
    for (const { item } of [first, last]) indexes.set(item, -1);
  }
  let index = 0;
  for (let item = indexes.size > 0 ? ytext._start : null; item; item = item.right) {
    if (indexes.has(item)) indexes.set(item, index);
    if (!item.deleted && item.countable) index += item.length;
  }

  const anchored = ([first, last]: [Character, Character], passage: string): (Range & { moved: boolean; whole: boolean }) | null => {
    const [start, end] = [indexes.get(first.item)!, indexes.get(last.item)!];
    if (start < 0 || end < 0) return null;
    let from = start + (first.item.deleted ? 0 : first.offset);
    const to = end + (last.item.deleted ? 0 : last.offset + 1);
    if (first.item.deleted) {
      // What was put in its place comes before the rest of the passage, and is not told apart by ids.
      let own = 0;
      while (own < to - from && passage.includes(text.slice(to - own - 1, to))) own++;
      const rest = text.slice(to - own, to);
      // Not from the middle of a word, whose letters may be the same by chance.
      const words = /[\p{L}\p{N}]/u.test(text.charAt(to - own - 1)) ? rest.replace(/^[\p{L}\p{N}]+/u, "") : rest;
      from = to - (words.trimStart() || rest).length;
    }
    // A change from outside can put a whole chapter between two characters.
    if (from >= to || to - from > passage.length + MAX_WORDS) return null;
    return { from, to, moved: first.moved || last.moved, whole: !first.item.deleted && !last.item.deleted };
  };

  const found = new Map<number, Located>();
  const anew: Located[] = [];
  for (const { id, words } of threads) {
    const at = ends.has(id) ? anchored(ends.get(id)!, words[1]) : null;
    const range = at ?? findWords(text, words);
    if (!range) continue;
    const located = { from: range.from, to: range.to, whole: at?.whole ?? true };
    found.set(id, located);
    if (!at || at.moved) anew.push(located);
  }
  anchorsAt(ytext, lineage, anew).forEach((anchor, i) => (anew[i].anchor = anchor));
  return found;
}
