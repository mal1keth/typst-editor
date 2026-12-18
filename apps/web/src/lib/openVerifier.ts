export const VERIFY_RETRY_BASE_MS = 2000;
export const VERIFY_RETRY_MAX_MS = 30_000;

export interface OnlineTarget {
  addEventListener(type: "online", l: () => void): void;
  removeEventListener(type: "online", l: () => void): void;
}

export interface OpenVerifier {
  openUnverified(projectId: string, path: string, text: string): void;
  markSynced(path: string): void;
  forget(path: string): void;
  clear(): void;
  dispose(): void;
  isVerified(path: string): boolean;
}

interface Record_ {
  projectId: string;
  opened: string;
  token: number;
  attempt: number;
  timer: unknown;
}

/**
 * Tracks files opened from compiled text until their server text is checked.
 * Nothing is held: the editor is read-only while a path is unverified.
 */
export function createOpenVerifier(opts: {
  fetchText: (projectId: string, path: string) => Promise<string>;
  onVerified: (path: string) => void;
  onMismatch: (info: { projectId: string; path: string; serverText: string }) => void;
  normalize?: (s: string) => string;
  online?: OnlineTarget | null;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): OpenVerifier {
  const normalize = opts.normalize ?? ((s: string) => s);
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const maybeWindow = (globalThis as { window?: unknown }).window as
    | (Partial<OnlineTarget> & object)
    | undefined;
  const online: OnlineTarget | null =
    opts.online !== undefined
      ? opts.online
      : maybeWindow && typeof maybeWindow.addEventListener === "function"
        ? (maybeWindow as OnlineTarget)
        : null;

  const records = new Map<string, Record_>();
  let nextToken = 0;
  let disposed = false;

  const cancelTimer = (r: Record_): void => {
    if (r.timer !== null) {
      clearTimer(r.timer);
      r.timer = null;
    }
  };

  const check = (path: string, r: Record_): void => {
    const token = r.token;
    const current = (): Record_ | null => {
      if (disposed) return null;
      const cur = records.get(path);
      return cur && cur === r && cur.token === token ? cur : null;
    };
    let p: Promise<string>;
    try {
      p = opts.fetchText(r.projectId, path);
    } catch {
      p = Promise.reject(new Error("fetch failed"));
    }
    p.then(
      (server) => {
        const cur = current();
        if (!cur) return;
        const serverText = normalize(server);
        records.delete(path);
        cancelTimer(cur);
        if (serverText === cur.opened) opts.onVerified(path);
        else opts.onMismatch({ projectId: cur.projectId, path, serverText });
      },
      () => {
        const cur = current();
        if (!cur) return;
        cur.attempt += 1;
        const delay = Math.min(VERIFY_RETRY_BASE_MS * 2 ** (cur.attempt - 1), VERIFY_RETRY_MAX_MS);
        cur.timer = setTimer(() => {
          const again = current();
          if (!again) return;
          again.timer = null;
          check(path, again);
        }, delay);
      },
    );
  };

  const onOnline = (): void => {
    if (disposed) return;
    for (const [path, r] of [...records]) {
      if (r.timer === null) continue;
      cancelTimer(r);
      check(path, r);
    }
  };
  online?.addEventListener("online", onOnline);

  const forget = (path: string): void => {
    const r = records.get(path);
    if (!r) return;
    cancelTimer(r);
    records.delete(path);
  };

  return {
    openUnverified(projectId, path, text) {
      if (disposed) return;
      forget(path);
      const r: Record_ = {
        projectId,
        opened: normalize(text),
        token: ++nextToken,
        attempt: 0,
        timer: null,
      };
      records.set(path, r);
      check(path, r);
    },
    markSynced(path) {
      if (disposed) return;
      const r = records.get(path);
      if (!r) return;
      cancelTimer(r);
      records.delete(path);
      opts.onVerified(path);
    },
    forget(path) {
      if (disposed) return;
      forget(path);
    },
    clear() {
      if (disposed) return;
      for (const path of [...records.keys()]) forget(path);
    },
    dispose() {
      if (disposed) return;
      for (const path of [...records.keys()]) forget(path);
      online?.removeEventListener("online", onOnline);
      disposed = true;
    },
    isVerified(path) {
      if (disposed) return true;
      return !records.has(path);
    },
  };
}

export type InstantOpenMode = "verify" | "trust";

export function instantOpenMode(session: {
  readOnly: boolean;
  shareToken?: string | null;
  templateSlug?: string | null;
}): InstantOpenMode {
  return session.readOnly || session.shareToken || session.templateSlug ? "trust" : "verify";
}
