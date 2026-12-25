import { useEffect, useMemo, useState } from "react";
import { SearchQuery } from "@codemirror/search";
import { useProjectTexts, type LiveSource } from "@/hooks/useProjectTexts";
import type { FileEntry } from "@/lib/api";
import { MAX_MATCHES, type FileMatches, type SearchTerms } from "@/lib/searchTexts";

export const NO_SEARCH: SearchTerms = { search: "", caseSensitive: false, wholeWord: false, regexp: false };

interface Props {
  /** What to look for; the owner keeps it while the panel is closed. */
  terms: SearchTerms;
  onTerms: (terms: SearchTerms) => void;
  filesUrl: string;
  files: readonly FileEntry[];
  activeFilePath: string | null;
  live: LiveSource;
  onJump: (path: string, offset: number, text: string) => void;
}

const TIME_LIMIT_MS = 5000;

const OPTIONS = [
  ["caseSensitive", "Case"],
  ["wholeWord", "Word"],
  ["regexp", "Regex"],
] as const;

/** Finds text in all of the project's files; a click on a match opens it. */
export function SearchPanel({ terms, onTerms, filesUrl, files, activeFilePath, live, onJump }: Props) {
  const [read, missing] = useProjectTexts(filesUrl, files, activeFilePath, live);
  // The open file's text when typing last paused: the matches are looked for again then.
  const [text, setText] = useState(() => live().text);
  const [found, setFound] = useState<FileMatches[] | "too slow" | null>(null);
  const valid = useMemo(() => new SearchQuery(terms).valid, [terms]);

  useEffect(() => {
    let last: string | null;
    const timer = setInterval(() => {
      const now = live().text;
      if (now === last) setText(now);
      last = now;
    }, 400);
    return () => clearInterval(timer);
  }, [live]);

  useEffect(() => {
    let worker: Worker | undefined;
    let timer = setTimeout(() => {
      if (!valid) return setFound(null);
      // A worker for each search, because a regular expression that takes forever can only be stopped with its worker.
      worker = new Worker(new URL("../../workers/search.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent<FileMatches[]>) => {
        clearTimeout(timer);
        setFound(e.data);
      };
      worker.postMessage([read(), terms]);
      timer = setTimeout(() => {
        worker?.terminate();
        setFound("too slow");
      }, TIME_LIMIT_MS);
    }, 250);
    return () => {
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [terms, valid, read, text]);

  const results = Array.isArray(found) ? found : [];
  const count = results.reduce((n, f) => n + f.matches.length, 0);
  let status = "";
  if (terms.search && !valid) status = "This isn't a valid regular expression.";
  else if (found === "too slow") status = "This search takes too long. Try a simpler one.";
  else if (found && missing) status = missing;
  else if (found && count === 0) status = "No matches.";
  else if (found) status = `${count === MAX_MATCHES ? `First ${count}` : count} ${count === 1 ? "match" : "matches"} in ${results.length} ${results.length === 1 ? "file" : "files"}`;

  return (
    <search className="flex h-full flex-col text-[13px]">
      <div className="p-2 pb-1">
        <input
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
        {results.map((file) => (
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
