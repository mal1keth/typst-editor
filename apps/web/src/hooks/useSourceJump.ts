import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PagePoint } from "@/components/Preview/previewPoint";
import type { JumpTarget, PreviewPosition } from "@/lib/jump";
import { useProjectStore } from "@/stores/projectStore";

export interface PendingJump {
  path: string;
  offset: number;
  compiledText: string;
  seq: number;
  focus: boolean;
}

export interface Reveal {
  page: number;
  x: number;
  y: number;
  seq: number;
}

interface Options {
  locateCursor: (path: string, offset: number, text: string) => Promise<PreviewPosition[]>;
  jumpFromClick: (page: number, x: number, y: number, artifactId: number) => Promise<JumpTarget | null>;
  allFiles: { path: string }[];
  activeFilePath: string | null;
  handleOpenFile: (path: string, compiledText?: string) => void;
  narrow: boolean;
  showHistory: boolean;
}

export function useSourceJump({ jumpFromClick, locateCursor, allFiles, activeFilePath, handleOpenFile, narrow, showHistory }: Options) {
  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const seqRef = useRef(0);
  const lastJumpRef = useRef<{ path: string; offset: number; compiledText: string; focus: boolean; at: number } | null>(null);
  const revealSeqRef = useRef(0);
  const cursorSeqRef = useRef(0);
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locateRef = useRef(locateCursor);
  locateRef.current = locateCursor;
  const latest = useRef({ allFiles, activeFilePath, handleOpenFile });
  latest.current = { allFiles, activeFilePath, handleOpenFile };

  // Bumped by any user activity in the editor (local edit or select event).
  const activityRef = useRef(0);
  const noteEditorActivity = useCallback(() => {
    activityRef.current++;
  }, []);

  const onPageClick = useCallback(
    (p: PagePoint, pointerType: string, artifactId: number) => {
      const seq = ++seqRef.current;
      const clickPath = latest.current.activeFilePath;
      const clickActivity = activityRef.current;
      const clickOpenSeq = useProjectStore.getState().openSeq;
      void jumpFromClick(p.page, p.x, p.y, artifactId).then((t) => {
        if (seq !== seqRef.current || !t) return; // a newer click replaced this one
        // Stale: the user switched file or touched the editor since the click.
        if (latest.current.activeFilePath !== clickPath || activityRef.current !== clickActivity || useProjectStore.getState().openSeq !== clickOpenSeq) return;
        if (t.kind === "position") {
          setReveal({ page: t.page, x: t.x, y: t.y, seq: ++revealSeqRef.current });
          return;
        }
        if (t.kind !== "file") return;
        const cur = latest.current;
        if (!cur.allFiles.some((f) => f.path === t.path)) return;
        lastJumpRef.current = { path: t.path, offset: t.offset, compiledText: t.compiledText, focus: pointerType === "mouse", at: Date.now() };
        if (t.path !== cur.activeFilePath) cur.handleOpenFile(t.path, t.compiledText);
        setPendingJump({ path: t.path, offset: t.offset, compiledText: t.compiledText, seq, focus: pointerType === "mouse" });
      });
    },
    [jumpFromClick],
  );

  const onCursorActivity = useCallback((offset: number, getText: () => string) => {
    activityRef.current++;
    const path = latest.current.activeFilePath;
    const seq = ++cursorSeqRef.current;
    if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
    cursorTimerRef.current = setTimeout(() => {
      cursorTimerRef.current = null;
      if (!path) return;
      void locateRef.current(path, offset, getText()).then((positions) => {
        const p = positions[0];
        if (seq !== cursorSeqRef.current || !p) return;
        setReveal({ page: p.page, x: p.x, y: p.y, seq: ++revealSeqRef.current });
      }, () => {});
    }, 150);
  }, []);

  useEffect(
    () => () => {
      if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
      cursorSeqRef.current++;
    },
    [],
  );

  const onJumpApplied = useCallback((seq: number) => {
    setPendingJump((j) => (j && j.seq === seq ? null : j));
  }, []);

  // Sets the last jump pending again (new seq) so a remounted editor places it.
  const reapply = useCallback((path: string) => {
    const last = lastJumpRef.current;
    if (!last || last.path !== path || Date.now() - last.at >= 10_000) return;
    setPendingJump({ path, offset: last.offset, compiledText: last.compiledText, seq: ++seqRef.current, focus: last.focus });
  }, []);

  const jumpTo = useMemo(
    () =>
      pendingJump && pendingJump.path === activeFilePath
        ? { offset: pendingJump.offset, compiledText: pendingJump.compiledText, seq: pendingJump.seq, focus: pendingJump.focus }
        : null,
    [pendingJump, activeFilePath],
  );

  // A pending jump expires 10 s after it was created.
  useEffect(() => {
    if (!pendingJump) return;
    const seq = pendingJump.seq;
    const t = setTimeout(() => setPendingJump((j) => (j && j.seq === seq ? null : j)), 10_000);
    return () => clearTimeout(t);
  }, [pendingJump]);

  // Dropped when the active file becomes another path than its own, or the history view opens.
  useEffect(() => {
    setPendingJump((j) => (j && (showHistory || (activeFilePath !== null && j.path !== activeFilePath)) ? null : j));
  }, [activeFilePath, showHistory]);

  const enabled = !(narrow || showHistory);
  return {
    onPageClick: enabled ? onPageClick : undefined,
    onCursorActivity: enabled ? onCursorActivity : undefined,
    reveal: enabled ? reveal : null,
    jumpTo,
    onJumpApplied,
    noteEditorActivity,
    reapply,
  };
}
