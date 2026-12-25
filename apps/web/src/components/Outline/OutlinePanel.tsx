import { useEffect, useRef, useState } from "react";
import { cx } from "@/components/ui/cx";
import { useProjectTexts } from "@/hooks/useProjectTexts";
import type { FileEntry } from "@/lib/api";
import type { OutlineItem } from "@/lib/outline";

interface Props {
  filesUrl: string;
  files: readonly FileEntry[];
  mainFile: string;
  activeFilePath: string | null;
  /** The open file's text and cursor right now. */
  live: () => { text: string | null; cursor: number };
  onJump: (path: string, offset: number, text: string) => void;
}

/** The document's headings: a click goes to one, and the one the cursor is under is marked. */
export function OutlinePanel({ filesUrl, files, mainFile, activeFilePath, live, onJump }: Props) {
  const texts = useProjectTexts(filesUrl, files, activeFilePath);
  const [items, setItems] = useState<OutlineItem[] | null>(null);
  const [cursor, setCursor] = useState(0);
  const parsed = useRef<ReadonlyMap<string, string>>(texts);
  const currentRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const worker = new Worker(new URL("../../workers/outline.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<OutlineItem[]>) => setItems(e.data);
    let last = live().text;
    let sent: string | null;
    const send = (text: string | null) => {
      sent = text;
      const all = new Map(texts);
      if (activeFilePath && text !== null) all.set(activeFilePath, text);
      parsed.current = all;
      worker.postMessage([all, mainFile, activeFilePath]);
    };
    send(last);
    // Headings are read again once typing has paused, never on a keystroke.
    const timer = setInterval(() => {
      const now = live();
      setCursor(now.cursor);
      if (now.text === last && now.text !== sent) send(now.text);
      last = now.text;
    }, 400);
    return () => {
      clearInterval(timer);
      worker.terminate();
    };
  }, [texts, mainFile, activeFilePath, live]);

  const current = items?.findLast((h) => h.path === activeFilePath && h.from <= cursor);
  useEffect(() => currentRef.current?.scrollIntoView({ block: "nearest" }), [current]);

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
          onClick={() => onJump(h.path, h.from, parsed.current.get(h.path) ?? "")}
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
