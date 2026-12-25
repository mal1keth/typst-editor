import { useEffect, useMemo, useRef, useState } from "react";
import { SearchQuery } from "@codemirror/search";
import { Text } from "@codemirror/state";
import { useProjectTexts, type LiveSource } from "@/hooks/useProjectTexts";
import type { FileEntry } from "@/lib/api";
import { normalizeLineEndings } from "@/lib/lineEndings";

export const NO_SEARCH = { search: "", caseSensitive: false, wholeWord: false, regexp: false };

interface Props {
  /** What to look for; the owner keeps it while the panel is closed. */
  terms: typeof NO_SEARCH;
  onTerms: (terms: typeof NO_SEARCH) => void;
  filesUrl: string;
  files: readonly FileEntry[];
  activeFilePath: string | null;
  live: LiveSource;
  onJump: (path: string, offset: number, text: string) => void;
}

interface Match {
  from: number;
  /** The text of its line around the match: before, the match, after. */
  parts: [string, string, string];
  line: number;
}
interface FileMatches {
  path: string;
  text: string;
  matches: Match[];
}

const MAX_MATCHES = 500;

/** Matches by file, at most MAX_MATCHES in all, with the same rules as find in one file. */
export function searchTexts(texts: ReadonlyMap<string, string>, query: SearchQuery): FileMatches[] {
  const out: FileMatches[] = [];
  let left = MAX_MATCHES;
  for (const [path, raw] of texts) {
    const text = normalizeLineEndings(raw);
    const doc = Text.of(text.split("\n"));
    const matches: Match[] = [];
    const cursor = query.getCursor(doc);
    for (let m = cursor.next(); !m.done && left > 0; m = cursor.next(), left--) {
      const { from, to } = m.value;
      const line = doc.lineAt(from);
      const end = Math.min(to, line.to);
      matches.push({
        from,
        line: line.number,
        parts: [line.text.slice(Math.max(0, from - line.from - 24), from - line.from).trimStart(), doc.sliceString(from, end), doc.sliceString(end, Math.min(line.to, end + 100))],
      });
    }
    if (matches.length) out.push({ path, text, matches });
  }
  return out;
}

const OPTIONS = [
  ["caseSensitive", "Case"],
  ["wholeWord", "Word"],
  ["regexp", "Regex"],
] as const;

/** Finds text in all of the project's files; a click on a match opens it. */
export function SearchPanel({ terms, onTerms, filesUrl, files, activeFilePath, live, onJump }: Props) {
  const read = useProjectTexts(filesUrl, files, activeFilePath, live);
  const [found, setFound] = useState<FileMatches[] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const query = useMemo(() => new SearchQuery({ literal: true, ...terms }), [terms]);

  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => {
    // Not on every keystroke: a large project takes a moment.
    const timer = setTimeout(() => setFound(query.valid ? searchTexts(read(), query) : null), 250);
    return () => clearTimeout(timer);
  }, [query, read]);

  const count = found?.reduce((n, f) => n + f.matches.length, 0) ?? 0;
  const status = terms.search && !query.valid
    ? "This isn't a valid regular expression."
    : !found
      ? ""
      : count === 0
        ? "No matches."
        : `${count === MAX_MATCHES ? `First ${count}` : count} ${count === 1 ? "match" : "matches"} in ${found.length} ${found.length === 1 ? "file" : "files"}`;

  return (
    <search className="flex h-full flex-col text-[13px]">
      <div className="p-2 pb-1">
        <input
          ref={inputRef}
          type="search"
          aria-label="Search all files"
          placeholder="Search all files"
          value={terms.search}
          onChange={(e) => onTerms({ ...terms, search: e.target.value })}
          className="h-8 w-full rounded-control border border-control bg-surface px-2 text-ink placeholder:text-subtle pointer-coarse:h-11 pointer-coarse:text-base"
        />
        <div className="flex flex-wrap gap-x-3 text-muted">
          {OPTIONS.map(([key, label]) => (
            <label key={key} className="flex min-h-8 cursor-pointer items-center gap-1 pointer-coarse:min-h-11">
              <input
                type="checkbox"
                checked={terms[key]}
                onChange={(e) => onTerms({ ...terms, [key]: e.target.checked })}
                className="accent-accent"
              />
              {label}
            </label>
          ))}
        </div>
        <p role="status" className="text-subtle">{status}</p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-1">
        {found?.map((file) => (
          <section key={file.path} aria-label={file.path}>
            <h3 className="truncate px-2 pt-2 pb-0.5 font-medium text-ink" title={file.path}>{file.path}</h3>
            {file.matches.map(({ from, line, parts: [before, match, after] }) => (
              <button
                key={from}
                type="button"
                title={`Line ${line}`}
                onClick={() => onJump(file.path, from, file.text)}
                className="block w-full truncate rounded-control px-2 text-left font-mono text-[12px] leading-7 text-muted hover:bg-ink/[.06] pointer-coarse:leading-11"
              >
                {before}
                <mark className="bg-selection text-ink">{match}</mark>
                {after}
              </button>
            ))}
          </section>
        ))}
      </div>
    </search>
  );
}
