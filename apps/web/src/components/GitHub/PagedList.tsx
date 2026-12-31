import { useEffect, useRef, useState, type ReactNode } from "react";
import { Notice, NoticeButton } from "@/components/ui/Notice";

/** The next page is loaded when less than this many pixels of the list are left below. */
const NEAR_END = 200;

interface Props<T> {
  /** Plural, for the texts: "repositories". */
  what: string;
  load: (page: number) => Promise<T[]>;
  name: (item: T) => string;
  note?: (item: T) => ReactNode;
  onPick: (item: T) => void;
  /** Keeps what is loaded and searched for while something else is shown. */
  hidden?: boolean;
}

/**
 * A list GitHub gives out in pages, with a search. It loads pages until it is full, and more on scrolling. A search
 * that leaves the list short therefore goes through the pages that are left.
 */
export function PagedList<T>({ what, load, name, note, onPick, hidden }: Props<T>) {
  const [items, setItems] = useState<T[]>([]);
  /** The page to load next; null once all are here. */
  const [next, setNext] = useState<number | null>(1);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const loading = useRef(false);

  const loadIfShort = async () => {
    const el = box.current;
    if (!el || hidden || next === null || error || loading.current) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > NEAR_END) return;
    loading.current = true;
    try {
      const page = await load(next);
      // Something updated while the pages are read moves the others down, so one can come twice.
      const all = [...new Map([...items, ...page].map((item) => [name(item), item])).values()];
      setItems(all);
      // A short page need not be the last: GitHub can leave out what the account may not see.
      setNext(all.length === items.length ? null : next + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      loading.current = false;
    }
  };
  useEffect(() => {
    void loadIfShort();
    window.addEventListener("resize", loadIfShort);
    return () => window.removeEventListener("resize", loadIfShort);
  });

  const shown = items.filter((item) => name(item).toLowerCase().includes(search.toLowerCase()));

  return (
    <div className={hidden ? "hidden" : "contents"}>
      <input
        type="text"
        aria-label={`Search ${what}`}
        placeholder={`Search ${what}…`}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="mb-3 w-full rounded border border-control bg-raised px-3 py-2 text-sm text-ink placeholder:text-subtle focus:border-ink"
      />
      <div ref={box} onScroll={() => void loadIfShort()} className="min-h-0 flex-1 space-y-1 overflow-auto">
        {shown.map((item) => (
          <button
            key={name(item)}
            type="button"
            onClick={() => onPick(item)}
            className="w-full rounded px-3 py-2 text-left text-sm break-words text-ink hover:bg-ink/[.06]"
          >
            {name(item)}
            {note?.(item)}
          </button>
        ))}
        {error ? (
          <Notice tone="danger">
            {error} <NoticeButton onClick={() => setError(null)}>Try again</NoticeButton>
          </Notice>
        ) : next !== null ? (
          <p className="text-sm text-muted">Loading {what}…</p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-muted">No {what} found.</p>
        ) : null}
      </div>
    </div>
  );
}
