import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type CommentAnchor, type Comments } from "@/lib/api";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";

const NONE: Comments = { threads: [], admin: false };

/**
 * The comments of a project (D-541), read after each sync of the open file, and one thread anew when the server says
 * that it changed. `enabled`: this person may edit, so the server gives them out.
 */
export function useComments(projectId: string, shareToken: string | undefined, enabled: boolean, collab: CollabState | null) {
  const [comments, setComments] = useState(NONE);
  // What to read next; null: everything. One read at a time, so that an older answer never comes last.
  const wanted = useRef(new Set<number | null>());
  const reading = useRef(false);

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
        } catch (e) {
          // No longer allowed. After any other failure the next sync reads them all.
          if (e instanceof ApiError && e.status === 403) setComments(NONE);
        }
      }
      reading.current = false;
    },
    [projectId, shareToken, take],
  );

  useEffect(() => {
    if (!enabled || !collab) return;
    const source = textSource(collab);
    const stops = [source.onSync(() => void refresh(null)), source.onComments((thread) => void refresh(thread))];
    if (source.synced()) void refresh(null);
    return () => stops.forEach((stop) => stop());
  }, [enabled, collab, refresh]);

  /** Runs a write to `thread` (null: it starts one) and returns the thread's id. */
  const write = useCallback(
    async (thread: number | null, action: Promise<Comments>) => {
      try {
        const answer = await action;
        const id = thread ?? answer.threads[0].id;
        take(id, answer);
        return id;
      } catch (e) {
        // Somebody replied, or deleted it: show that.
        if (thread !== null) void refresh(thread);
        throw e;
      }
    },
    [take, refresh],
  );

  // Two tabs that see different texts for a moment must not move a thread to and fro: each anchor is sent once.
  const sent = useRef(new Set<string>());
  const move = useCallback(
    (id: number, anchor: CommentAnchor) => {
      const key = `${id} ${JSON.stringify(anchor)}`;
      if (sent.current.has(key)) return;
      sent.current.add(key);
      write(id, api.comments.change(projectId, shareToken, id, { anchor })).catch((e) => {
        if (!(e instanceof ApiError)) sent.current.delete(key); // offline
      });
    },
    [projectId, shareToken, write],
  );

  return { ...comments, refresh, write, move };
}
