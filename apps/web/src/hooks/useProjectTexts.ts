import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FileEntry } from "@/lib/api";
import { fetchFilesAll } from "@/workers/filesPrefetch";

/** The open file's text and cursor right now. */
export type LiveSource = () => { text: string | null; cursor: number };

/**
 * Reads the project's text files by path: from the server once, and again when the file list changes, with the
 * files opened since then as this editor last had them.
 */
export function useProjectTexts(url: string, files: readonly FileEntry[], activeFilePath: string | null, live: LiveSource) {
  const [fetched, setFetched] = useState<ReadonlyMap<string, string>>(new Map());
  const opened = useRef(new Map<string, string>());

  useEffect(() => {
    let stale = false;
    void fetchFilesAll(url).then((data) => {
      if (!data || stale) return;
      opened.current.clear();
      setFetched(new Map(data.files.filter((f) => !f.binary).map((f) => [f.path, f.content])));
    });
    return () => {
      stale = true;
    };
  }, [url, files]);

  const read = useCallback((): ReadonlyMap<string, string> => {
    const { text } = live();
    if (activeFilePath && text !== null) opened.current.set(activeFilePath, text);
    return new Map([...fetched, ...opened.current]);
  }, [fetched, activeFilePath, live]);

  // By the time another file is open, this one's last text can't be asked for any more.
  // Layout effects stop in the commit that switches files, so a text is never kept under the wrong path.
  useLayoutEffect(() => {
    const timer = setInterval(read, 400);
    return () => clearInterval(timer);
  }, [read]);
  return read;
}
