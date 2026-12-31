import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CommentPlace } from "@/components/Editor/commentMarks";
import { Button, iconButtonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";
import { Notice } from "@/components/ui/Notice";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import type { useComments } from "@/hooks/useComments";
import { api, type CommentThread } from "@/lib/api";
import { parseServerDate } from "@/lib/dates";

const MAX_BODY = 2000;
export const COMMENT_SHORTCUT = navigator.platform.includes("Mac") ? "⌥⌘M" : "Ctrl+Alt+M";

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const filters = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
] as const;

interface FormProps {
  /** Where its text is kept in `texts` while it isn't sent. */
  name: string;
  texts: Map<string, string>;
  label: string;
  submit: string;
  initial?: string;
  /** Keeps the form and its text when it throws, and shows why. */
  onSubmit: (body: string) => Promise<void>;
  onCancel: () => void;
}

function CommentForm({ name, texts, label, submit, initial = "", onSubmit, onCancel }: FormProps) {
  const cancel = () => {
    texts.delete(name);
    onCancel();
  };
  const [body, setBody] = useState(texts.get(name) ?? initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    if (busy || !body.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(body);
      texts.delete(name);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          // Not the page's shortcut for compiling.
          e.stopPropagation();
          e.preventDefault();
          void send();
        } else if (e.key === "Escape" && body === initial) cancel();
      }}
    >
      <textarea
        autoFocus
        aria-label={label}
        placeholder={label}
        rows={3}
        maxLength={MAX_BODY}
        value={body}
        onChange={(e) => {
          setBody(e.target.value);
          texts.set(name, e.target.value);
        }}
        className="w-full resize-y rounded-control border border-control bg-surface px-2 py-1.5 text-base text-ink placeholder:text-subtle sm:text-[13px] sm:leading-5"
      />
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="flex flex-wrap gap-1.5">
        <Button type="submit" variant="primary" loading={busy} disabled={!body.trim()}>
          {submit}
        </Button>
        <Button variant="ghost" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Quote({ children }: { children: ReactNode }) {
  return <span className="line-clamp-2 font-mono text-[12px] leading-[18px] break-words text-muted">{children}</span>;
}

interface Props {
  projectId: string;
  shareToken?: string;
  comments: ReturnType<typeof useComments>;
  activeFilePath: string | null;
  /** The project's files. */
  paths: string[];
  /** The threads found in the open file, in the order of its text; null while that isn't known. */
  placed: number[] | null;
  selected: number | null;
  onSelect: (id: number | null) => void;
  /** Shows the passage in the editor. */
  onShow: (thread: CommentThread) => void;
  /** The passage a comment is being written on. */
  draft: (CommentPlace & { path: string }) | null;
  onDraftEnd: () => void;
  onClose: () => void;
}

/** The project's comments (D-541): those of the open file first, as they come in its text. */
export function CommentsPanel({ projectId, shareToken, comments, activeFilePath, paths, placed, selected, onSelect, onShow, draft, onDraftEnd, onClose }: Props) {
  const [filter, setFilter] = useState<"open" | "resolved">("open");
  const { threads, admin, refresh, write, forms, setForms, texts } = comments;
  const writing = (thread: number, comment: number | null) => forms.some((f) => f.thread === thread && f.comment === comment);
  const openForm = (thread: number, comment: number | null) => setForms((now) => [...now, { thread, comment }]);
  const closeForm = (thread: number, comment: number | null) => {
    setForms((now) => now.filter((f) => f.thread !== thread || f.comment !== comment));
    focus(thread);
  };
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // The socket of the open file tells of changes; without one, opening the panel reads them.
  useEffect(() => void refresh(null), [refresh]);

  const chosen = threads.find((t) => t.id === selected);
  const chosenResolved = chosen?.resolved;
  useEffect(() => {
    if (chosenResolved !== undefined) setFilter(chosenResolved ? "resolved" : "open");
  }, [selected, chosenResolved]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-thread="${selected}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected, filter]);
  // Another passage was picked: what is written already goes along.
  useEffect(() => {
    if (draft) listRef.current?.querySelector("textarea")?.focus();
  }, [draft]);
  // A button or form that goes takes the focus with it: give that to the thread, or to the list.
  const focus = (thread: number | null) =>
    setTimeout(() => (listRef.current?.querySelector<HTMLElement>(`[data-thread="${thread}"]`) ?? listRef.current)?.focus());

  const act = async (thread: number, action: Promise<unknown>) => {
    setError(null);
    try {
      await action;
      focus(thread);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const order = (t: CommentThread) => {
    if (t.path !== activeFilePath) return Infinity;
    const i = placed?.indexOf(t.id) ?? -1;
    return i < 0 ? threads.length : i;
  };
  const shown = threads
    // What is being written under a thread stays, also when somebody resolves it meanwhile.
    .filter((t) => t.resolved === (filter === "resolved") || forms.some((f) => f.thread === t.id))
    .sort((a, b) => {
      const [x, y] = [order(a), order(b)];
      return x !== y ? x - y : a.path.localeCompare(b.path) || a.id - b.id;
    });

  const lost = (t: CommentThread) => t.path === activeFilePath && placed !== null && !placed.includes(t.id);
  const where = (t: CommentThread) => {
    if (!paths.includes(t.path)) return `${t.path}, no longer in the project`;
    if (t.path !== activeFilePath) return t.path;
    return lost(t) ? "This text has changed and is no longer marked" : null;
  };

  const card = (t: CommentThread) => {
    const place = where(t);
    const last = t.comments[t.comments.length - 1].id;
    return (
      <li key={t.id}>
        <article
          data-thread={t.id}
          tabIndex={-1}
          aria-label={`${t.comments[0].author} on “${t.words[1].slice(0, 80)}”`}
          aria-current={t.id === selected || undefined}
          className={cx("flex flex-col gap-2 rounded-card border bg-surface p-2.5", t.id === selected ? "border-warning" : "border-hairline")}
        >
          <button
            type="button"
            title="Show in the code"
            disabled={!paths.includes(t.path) || lost(t)}
            onClick={() => onShow(t)}
            className="rounded-control text-left interactive:hover:bg-ink/[.06]"
          >
            <span className="sr-only">Show in the code: </span>
            <Quote>{t.words[1]}</Quote>
          </button>
          {place && <p className="text-[12px] leading-4 break-words text-subtle">{place}</p>}
          <ul className="flex flex-col gap-2">
            {t.comments.map((c, i) => (
              <li key={c.id} className="text-[13px] leading-5">
                <p className="text-[12px] text-subtle">
                  <span className="font-medium text-ink">{c.author}</span> {timeFormat.format(parseServerDate(c.createdAt) ?? undefined)}
                  {c.edited && ", edited"}
                </p>
                {writing(t.id, c.id) ? (
                  <CommentForm
                    name={`${c.id}`}
                    texts={texts}
                    label="Change your comment"
                    submit="Save"
                    initial={c.body}
                    onCancel={() => closeForm(t.id, c.id)}
                    onSubmit={async (body) => {
                      await write(t.id, api.comments.change(projectId, shareToken, c.id, { body }));
                      closeForm(t.id, c.id);
                    }}
                  />
                ) : (
                  <>
                    <p className="break-words whitespace-pre-wrap text-ink">{c.body}</p>
                    <div className="flex gap-3 text-[12px] text-muted empty:hidden">
                      {c.mine && (
                        <button type="button" className="hover:text-ink pointer-coarse:py-2.5" onClick={() => openForm(t.id, c.id)}>
                          Edit
                        </button>
                      )}
                      {(admin || (c.mine && (i > 0 || t.comments.every((o) => o.mine)))) && (
                        <button
                          type="button"
                          className="hover:text-danger pointer-coarse:py-2.5"
                          onClick={() => {
                            const what = i === 0 && t.comments.length > 1 ? "this comment and its replies" : "this comment";
                            if (window.confirm(`Delete ${what}?`)) void act(t.id, write(t.id, api.comments.delete(projectId, shareToken, c.id)));
                          }}
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
          {writing(t.id, null) ? (
            <CommentForm
              name={`reply ${t.id}`}
              texts={texts}
              label="Reply"
              submit="Reply"
              onCancel={() => closeForm(t.id, null)}
              onSubmit={async (body) => {
                await write(t.id, api.comments.reply(projectId, shareToken, t.id, body));
                closeForm(t.id, null);
              }}
            />
          ) : (
            <div className="flex flex-wrap gap-1.5">
              <Button onClick={() => (onSelect(t.id), openForm(t.id, null))}>Reply</Button>
              <Button
                variant="ghost"
                onClick={() => {
                  if (t.id === selected) onSelect(null);
                  void act(t.id, write(t.id, api.comments.change(projectId, shareToken, t.id, { resolved: !t.resolved, seen: last })));
                }}
              >
                {t.resolved ? "Reopen" : "Resolve"}
              </Button>
            </div>
          )}
        </article>
      </li>
    );
  };

  return (
    <section aria-label="Comments" className="flex h-full flex-col">
      <div className="flex items-center justify-between py-1 pr-1 pl-3">
        <h2 className="text-[13px] font-medium text-ink">Comments</h2>
        <button type="button" aria-label="Close comments" onClick={onClose} className={iconButtonClasses()}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <SegmentedControl label="Show" options={filters} value={filter} onChange={setFilter} className="mx-2 shrink-0" />
      <div ref={listRef} tabIndex={-1} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2 outline-none">
        {error && <Notice tone="danger">{error}</Notice>}
        {draft && (
          <div className="flex flex-col gap-2 rounded-card border border-warning bg-surface p-2.5">
            <Quote>{draft.words[1]}</Quote>
            <CommentForm
              name="new"
              texts={texts}
              label="New comment"
              submit="Comment"
              onCancel={() => (onDraftEnd(), focus(selected))}
              onSubmit={async (body) => {
                const { path, anchor, words } = draft;
                const id = await write(null, api.comments.start(projectId, shareToken, { path, anchor, words, body }));
                onDraftEnd();
                onSelect(id);
                focus(id);
              }}
            />
          </div>
        )}
        {shown.length > 0 ? (
          <ul className="flex flex-col gap-2">{shown.map(card)}</ul>
        ) : (
          !draft && (
            <p className="px-1 text-[13px] leading-5 text-subtle">
              {filter === "resolved" ? "No resolved comments." : `No open comments. Select text in the code and press ${COMMENT_SHORTCUT} to write one.`}
            </p>
          )
        )}
      </div>
    </section>
  );
}
