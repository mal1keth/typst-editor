import { useCallback, useEffect, useState } from "react";
import { api, type TemplateSummary } from "@/lib/api";

// One list per page load, shared by the gallery and the template page, so
// opening a template from the gallery needs no second request.
let cachedList: TemplateSummary[] | null = null;
let pending: Promise<TemplateSummary[]> | null = null;
// Bumped by invalidateTemplates: a request started before it must not write
// its (now stale) answer back into the cache.
let generation = 0;

function fetchTemplates(): Promise<TemplateSummary[]> {
  if (!pending) {
    const startedAt = generation;
    const request = api.templates.list().then(
      ({ templates }) => {
        if (generation === startedAt) cachedList = templates;
        return templates;
      },
      (err) => {
        if (pending === request) pending = null; // let a retry ask again
        throw err;
      },
    );
    pending = request;
  }
  return pending;
}

/** Forget the cached list, e.g. after a template is shown or hidden. */
export function invalidateTemplates(): void {
  generation++;
  cachedList = null;
  pending = null;
}

export type TemplatesState =
  | { status: "loading"; templates: null }
  | { status: "ready"; templates: TemplateSummary[] }
  | { status: "error"; templates: null };

/** The public template list, with a retry for when loading it failed. */
export function useTemplates(): TemplatesState & { retry: () => void } {
  const [state, setState] = useState<TemplatesState>(() =>
    cachedList
      ? { status: "ready", templates: cachedList }
      : { status: "loading", templates: null },
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetchTemplates().then(
      (templates) => {
        if (!cancelled) setState({ status: "ready", templates });
      },
      () => {
        if (!cancelled) setState({ status: "error", templates: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const retry = useCallback(() => {
    setState({ status: "loading", templates: null });
    setAttempt((n) => n + 1);
  }, []);

  return { ...state, retry };
}
