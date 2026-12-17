import { useCallback, useEffect, useRef, useState } from "react";
import { createOpenVerifier, type InstantOpenMode } from "@/lib/openVerifier";
import { textSource, type CollabState } from "@/lib/collaboration/yjs-setup";
import { normalizeLineEndings } from "@/lib/lineEndings";

export const LOCK_NOTICE_MS = 1500;

export function useInstantOpen(opts: {
  projectId: string;
  activeFilePath: string | null;
  collab: CollabState | null;
  mode: InstantOpenMode;
  openFileInstant: (path: string, text: string) => void;
  fetchFileText: (projectId: string, path: string) => Promise<string>;
  onMismatch: (path: string, serverText: string) => void;
}): {
  locked: boolean;
  lockedLong: boolean;
  notice: boolean;
  noteLockedInput(): void;
  openInstant(path: string, compiledText: string): void;
  isVerified(path: string): boolean;
  forget(path: string): void;
  clear(): void;
} {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const [, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);

  const [verifier] = useState(() =>
    createOpenVerifier({
      fetchText: (pid, p) => optsRef.current.fetchFileText(pid, p),
      onVerified: () => bump(),
      onMismatch: (info) => {
        const cur = optsRef.current;
        if (info.projectId === cur.projectId && info.path === cur.activeFilePath) {
          cur.onMismatch(info.path, info.serverText);
        }
        bump();
      },
      normalize: normalizeLineEndings,
    }),
  );

  useEffect(() => () => verifier.dispose(), [verifier]);

  const { activeFilePath, collab } = opts;

  // Leaving a file forgets its record: nothing can have been typed there.
  const prevPathRef = useRef(activeFilePath);
  useEffect(() => {
    const prev = prevPathRef.current;
    prevPathRef.current = activeFilePath;
    if (prev !== null && prev !== activeFilePath) {
      verifier.forget(prev);
      bump();
    }
  }, [activeFilePath, verifier, bump]);

  useEffect(() => {
    if (!collab || activeFilePath === null) return;
    const source = textSource(collab);
    const path = activeFilePath;
    const check = () => {
      if (source.synced()) {
        verifier.markSynced(path);
        bump();
      }
    };
    const off = source.onSync(check);
    check();
    return off;
  }, [collab, activeFilePath, verifier, bump]);

  const locked = activeFilePath !== null && !verifier.isVerified(activeFilePath);

  const [lockedLong, setLockedLong] = useState(false);
  useEffect(() => {
    if (!locked) {
      setLockedLong(false);
      return;
    }
    const t = setTimeout(() => setLockedLong(true), LOCK_NOTICE_MS);
    return () => clearTimeout(t);
  }, [locked]);

  const [inputTried, setInputTried] = useState(false);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  useEffect(() => {
    if (!locked) setInputTried(false);
  }, [locked]);
  const noteLockedInput = useCallback(() => {
    if (lockedRef.current) setInputTried(true);
  }, []);
  const notice = locked && (lockedLong || inputTried);

  const openInstant = useCallback(
    (path: string, compiledText: string) => {
      const cur = optsRef.current;
      cur.openFileInstant(path, compiledText);
      if (cur.mode === "verify") verifier.openUnverified(cur.projectId, path, compiledText);
      else verifier.forget(path);
      bump();
    },
    [verifier, bump],
  );
  const isVerified = useCallback((path: string) => verifier.isVerified(path), [verifier]);
  const forget = useCallback(
    (path: string) => {
      verifier.forget(path);
      bump();
    },
    [verifier, bump],
  );
  const clear = useCallback(() => {
    verifier.clear();
    bump();
  }, [verifier, bump]);

  return { locked, lockedLong, notice, noteLockedInput, openInstant, isVerified, forget, clear };
}
