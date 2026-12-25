import { useEffect, useRef, useState } from "react";
import type { FileEntry } from "@/lib/api";
import { fetchFilesAll } from "@/workers/filesPrefetch";

/** The project's text files by path, as the server has them; read again when the open file or the file list changes. */
export function useProjectTexts(url: string, files: readonly FileEntry[], activeFilePath: string | null): ReadonlyMap<string, string> {
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(new Map());
  const delay = useRef(0);
  useEffect(() => {
    let stale = false;
    const timer = setTimeout(async () => {
      const data = await fetchFilesAll(url);
      if (data && !stale) setTexts(new Map(data.files.filter((f) => !f.binary).map((f) => [f.path, f.content])));
    }, delay.current);
    delay.current = 1000; // the file just left is saved by then
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [url, files, activeFilePath]);
  return texts;
}
