import { useCallback, useEffect, useRef, useState } from "react";
import type { CommentPlace } from "@/components/Editor/commentMarks";
import { api, ApiError, type Comments } from "@/lib/api";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";

const NONE: Comments = { threads: [], admin: false };

/**
 * The comments of a project (D-541), read after each sync of the open file, and one thread anew when the server says
 * that it changed. `enabled`: this person may edit, so the server gives them out.
 */
export function useComments(projectId: string, shareToken: string | undefined, enabled: boolean, collab: CollabState | null) {
  const [comments, setComments] = useState(NONE);
  /** The server gives them no comments after all: somebody who joined by a view link, or was removed. */
  const [denied, setDenied] = useState(false);
  // What to read next; null: everything. One read at a time, so that an older answer never comes last.
  const wanted = useRef(new Set<number | null>());
  const reading = useRef(false);
  /** The places `move` has stored. */
  const sent = useRef(new Set<string>());

  /** `answer` has every thread, or only `thread` (none, if it is gone). */
  const take = useCallback((thread: number | null, answer: Comments) => {
    setComments((now) => {
      if (thread === null) return answer;
      const threads = [...now.threads.filter((t) => t.id !== thread), ...answer.threads];
      return { threads: threads.sort((a, b) => a.id - b.id), admin: answer.admin };
    });
  }, []);

  const refresh = useCallback(
    async (thread: number | null) => {
      wanted.current.add(thread);
      if (reading.current) return;
      reading.current = true;
      while (wanted.current.size > 0) {
        const next = wanted.current.has(null) ? null : [...wanted.current][0];
        if (next === null) wanted.current.clear();
        else wanted.current.delete(next);
        try {
          take(next, await api.comments.list(projectId, shareToken, next));
          setDenied(false);
        } catch (e) {
          // No longer allowed. After any other failure the next sync reads them all.
          if (e instanceof ApiError && e.status === 403) {
            setComments(NONE);
            setDenied(true);
          }
        }
      }
      reading.current = false;
    },
    [projectId, shareToken, take],
  );

  useEffect(() => {
    if (!enabled || !collab) return;
    sent.current.clear();
    const source = textSource(collab);
    const stops = [source.onSync(() => void refresh(null)), source.onComments((thread) => void refresh(thread))];
    if (source.synced()) void refresh(null);
    return () => stops.forEach((stop) => stop());
  }, [enabled, collab, refresh]);

  /** Runs a write to `thread` (null: it starts one) and returns the thread's id. */
  const write = useCallback(
    async (thread: number | null, action: Promise<Comments>) => {
      let id = thread;
      try {
        const answer = await action;
        id ??= answer.threads[0].id;
        take(id, answer);
        return id;
      } finally {
        // An older answer may be under way and come later. After a failure: somebody replied, or deleted it.
        if (id !== null) void refresh(id);
      }
    },
    [take, refresh],
  );

  // One after another, and each anchor once for each opening of a file: two tabs that see different texts for a moment must not move a thread to and fro.
  const moving = useRef<Promise<unknown>>(Promise.resolve());
  const move = useCallback(
    (id: number, place: CommentPlace) => {
      const key = `${id} ${JSON.stringify(place.anchor)}`;
      if (sent.current.has(key)) return;
      sent.current.add(key);
      moving.current = moving.current.then(async () => {
        try {
          take(id, await api.comments.change(projectId, shareToken, id, place));
        } catch (e) {
          // Offline, or too many writes for now: again when the marks are placed next.
          if (!(e instanceof ApiError) || e.status === 429) sent.current.delete(key);
        }
      });
    },
    [projectId, shareToken, take],
  );

  // What is being written outlasts the list, which is taken away when it is closed.
  /** The forms open under threads: replies (`comment` null) and changes. */
  const [forms, setForms] = useState<{ thread: number; comment: number | null }[]>([]);
  /** The text of each form that has been typed in, by its name. */
  const [texts] = useState(() => new Map<string, string>());

  return { ...comments, forms, setForms, texts, denied, refresh, write, move };
}
