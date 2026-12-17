export const VERIFY_RETRY_MS = 2000;

export interface OpenVerifier {
  openUnverified(path: string, text: string): void;
  openVerified(path: string): void;
  markSynced(path: string): void;
  isVerified(path: string): boolean;
  requestSave(path: string, content: string): void;
}

interface PathState {
  verified: boolean;
  opened: string;
  held: string | null;
  token: number;
}

/**
 * Tracks files opened from compiled text before their server text is known.
 * HTTP saves of such a file are held until the text is verified.
 */
export function createOpenVerifier(opts: {
  fetchText: (path: string) => Promise<string>;
  save: (path: string, content: string) => void;
  onMismatch: (info: { path: string; serverText: string; heldContent: string | null }) => void;
  normalize?: (s: string) => string;
}): OpenVerifier {
  const normalize = opts.normalize ?? ((s: string) => s);
  const states = new Map<string, PathState>();
  let nextToken = 0;

  const isCurrent = (path: string, token: number): PathState | null => {
    const st = states.get(path);
    return st && !st.verified && st.token === token ? st : null;
  };

  const check = (path: string, token: number, retry: boolean): void => {
    opts.fetchText(path).then(
      (server) => {
        const st = isCurrent(path, token);
        if (!st) return;
        const serverText = normalize(server);
        const held = st.held;
        st.verified = true;
        st.held = null;
        if (serverText === st.opened) {
          if (held !== null) opts.save(path, held);
        } else {
          opts.onMismatch({ path, serverText, heldContent: held });
        }
      },
      () => {
        if (!isCurrent(path, token)) return;
        if (retry) setTimeout(() => {
          if (isCurrent(path, token)) check(path, token, false);
        }, VERIFY_RETRY_MS);
      },
    );
  };

  return {
    openUnverified(path, text) {
      const token = ++nextToken;
      states.set(path, { verified: false, opened: normalize(text), held: null, token });
      check(path, token, true);
    },
    openVerified(path) {
      const st = states.get(path);
      if (!st) return;
      st.verified = true;
      st.held = null;
      st.token = ++nextToken;
    },
    markSynced(path) {
      const st = states.get(path);
      if (!st) return;
      st.verified = true;
      st.held = null;
      st.token = ++nextToken;
    },
    isVerified(path) {
      return states.get(path)?.verified ?? true;
    },
    requestSave(path, content) {
      const st = states.get(path);
      if (!st || st.verified) opts.save(path, content);
      else st.held = content;
    },
  };
}

export function instantOpenMode(session: {
  readOnly: boolean;
  shareToken?: string | null;
  templateSlug?: string | null;
}): "verify" | "trust" {
  return session.readOnly || session.shareToken || session.templateSlug ? "trust" : "verify";
}
