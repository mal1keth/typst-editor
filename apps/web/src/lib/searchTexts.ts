import { SearchQuery } from "@codemirror/search";
import { Text } from "@codemirror/state";

export interface SearchTerms {
  search: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}

interface Match {
  from: number;
  line: number;
  /** The text of its line around the match: before, the match, after. */
  parts: [string, string, string];
}

export interface FileMatches {
  path: string;
  text: string;
  matches: Match[];
}

export const MAX_MATCHES = 500;
const CHARS_BEFORE = 8;
const CHARS_AFTER = 100;

/** Matches by file, at most MAX_MATCHES in all. */
export function searchTexts(texts: ReadonlyMap<string, string>, terms: SearchTerms): FileMatches[] {
  const query = new SearchQuery({ literal: true, ...terms });
  const out: FileMatches[] = [];
  let left = MAX_MATCHES;
  for (const [path, raw] of texts) {
    if (!left) break;
    const doc = Text.of(raw.split(/\r\n?|\n/));
    const matches: Match[] = [];
    const cursor = query.getCursor(doc);
    for (let m = cursor.next(); !m.done; m = cursor.next()) {
      const { to } = m.value;
      // Shown and opened at its first visible line; a match of nothing else is left out.
      const from = m.value.from + /^\n*/.exec(doc.sliceString(m.value.from, to))![0].length;
      if (from === to) continue;
      const line = doc.lineAt(from);
      const start = Math.max(line.from, from - CHARS_BEFORE);
      const end = Math.min(to, line.to);
      matches.push({
        from,
        line: line.number,
        parts: [
          (start > line.from ? "…" : "") + doc.sliceString(start, from).trimStart(),
          doc.sliceString(from, end),
          doc.sliceString(end, Math.min(line.to, end + CHARS_AFTER)),
        ],
      });
      if (!--left) break;
    }
    if (matches.length) out.push({ path, text: doc.toString(), matches });
  }
  return out;
}
