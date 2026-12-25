import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "@/components/ui/cx";
import { useProjectTexts, type LiveSource } from "@/hooks/useProjectTexts";
import type { FileEntry } from "@/lib/api";
import type { OutlineItem } from "@/lib/outline";

type Texts = ReadonlyMap<string, string>;

interface Props {
  filesUrl: string;
  files: readonly FileEntry[];
  mainFile: string;
  activeFilePath: string | null;
  live: LiveSource;
  onJump: (path: string, offset: number, text: string) => void;
}

/** The document's headings: a click goes to one, and the one the cursor is under is marked. */
export function OutlinePanel({ filesUrl, files, mainFile, activeFilePath, live, onJump }: Props) {
  const [read] = useProjectTexts(filesUrl, files, activeFilePath, live);
  // The headings, with the texts they were read from.
  const [{ items, texts }, setOutline] = useState<{ items?: OutlineItem[]; texts: Texts }>({ texts: new Map() });
  const [cursor, setCursor] = useState(0);
  const parseRef = useRef<(...message: [texts: Texts, main: string, active: string | null]) => void>(() => {});
  const currentRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const worker = new Worker(new URL("../../workers/outline.worker.ts", import.meta.url), { type: "module" });
    const sent: Texts[] = [];
    worker.onmessage = (e: MessageEvent<OutlineItem[]>) => setOutline({ items: e.data, texts: sent.shift()! });
    parseRef.current = (...message) => {
      sent.push(message[0]);
      worker.postMessage(message);
    };
    return () => worker.terminate();
  }, []);

  useLayoutEffect(() => {
    let last = live().text;
    let sent = last;
    parseRef.current(read(), mainFile, activeFilePath);
    // Headings are read again once typing has paused, never on a keystroke.
    const timer = setInterval(() => {
      const now = live();
      setCursor(now.cursor);
      if (now.text === last && now.text !== sent) {
        sent = now.text;
        parseRef.current(read(), mainFile, activeFilePath);
      }
      last = now.text;
    }, 400);
    return () => clearInterval(timer);
  }, [read, mainFile, activeFilePath, live]);

  const current = items?.findLast((h) => h.path === activeFilePath && h.from <= cursor);
  useEffect(() => currentRef.current?.scrollIntoView({ block: "nearest" }), [current?.path, current?.from]);

  if (!items) return null;
  if (items.length === 0) {
    return <p className="p-3 text-[13px] leading-5 text-subtle">No headings yet. Start a line with = to make one.</p>;
  }
  const top = Math.min(...items.map((h) => h.level));
  return (
    <nav aria-label="Outline" className="h-full overflow-y-auto p-1">
      {items.map((h) => (
        <button
          key={`${h.path}:${h.from}`}
          ref={h === current ? currentRef : undefined}
          type="button"
          aria-current={h === current ? "location" : undefined}
          title={h.title}
          onClick={() => onJump(h.path, h.from, texts.get(h.path) ?? "")}
          style={{ paddingLeft: 8 + (h.level - top) * 12 }}
          className={cx(
            "block min-h-7 w-full truncate rounded-control pr-2 text-left text-[13px] leading-7 hover:bg-ink/[.06] pointer-coarse:leading-11",
            h === current ? "bg-ink/[.08] font-medium text-ink" : "text-muted",
          )}
        >
          {h.title || "Untitled"}
        </button>
      ))}
    </nav>
  );
}
