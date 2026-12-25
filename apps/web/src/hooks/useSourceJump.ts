import { useCallback, useEffect, useRef, useState } from "react";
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
  const lastJumpRef = useRef<{ jump: Omit<PendingJump, "seq">; at: number } | null>(null);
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

  const showAt = useCallback(({ page, x, y }: PreviewPosition) => {
    setReveal({ page, x, y, seq: ++revealSeqRef.current });
  }, []);

  /** Go to a place in a file, opening the file first if it isn't open. */
  const jumpToSource = useCallback((jump: Omit<PendingJump, "seq">) => {
    const cur = latest.current;
    if (!cur.allFiles.some((f) => f.path === jump.path)) return;
    lastJumpRef.current = { jump, at: Date.now() };
    // One whose text is still loading opens with the compiled text too.
    if (jump.path !== cur.activeFilePath || useProjectStore.getState().activeFileContent === null) cur.handleOpenFile(jump.path, jump.compiledText);
    setPendingJump({ ...jump, seq: ++seqRef.current });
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
          showAt(t);
          return;
        }
        if (t.kind !== "file") return;
        jumpToSource({ path: t.path, offset: t.offset, compiledText: t.compiledText, focus: pointerType === "mouse" });
      });
    },
    [jumpFromClick, showAt, jumpToSource],
  );

  const onCursorActivity = useCallback((offset: number, getText: () => string, path = latest.current.activeFilePath) => {
    activityRef.current++;
    const seq = ++cursorSeqRef.current;
    if (cursorTimerRef.current) clearTimeout(cursorTimerRef.current);
    cursorTimerRef.current = setTimeout(() => {
      cursorTimerRef.current = null;
      if (!path) return;
      void locateRef.current(path, offset, getText()).then((positions) => {
        const p = positions[0];
        if (seq === cursorSeqRef.current && p) showAt(p);
      }, () => {});
    }, 150);
  }, [showAt]);

  /** Scrolls the preview to a place in the open file, whatever the window's width. */
  const showInPreview = useCallback(async (offset: number, getText: () => string) => {
    const path = latest.current.activeFilePath;
    const text = getText();
    const seq = ++cursorSeqRef.current;
    const activity = activityRef.current;
    // An empty line or one of code draws nothing itself: the text before it is where it belongs.
    for (let at = offset, lines = 0; path && at >= 0 && lines < 30; at = at > 0 ? text.lastIndexOf("\n", at - 1) : -1, lines++) {
      const [place] = await locateRef.current(path, at, text);
      if (seq !== cursorSeqRef.current || activity !== activityRef.current) return;
      if (place) return showAt(place);
    }
  }, [showAt]);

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
    if (!last || last.jump.path !== path || Date.now() - last.at >= 10_000) return;
    setPendingJump({ ...last.jump, seq: ++seqRef.current });
  }, []);

  // A pending jump expires 10 s after it was created.
  useEffect(() => {
    if (!pendingJump) return;
    const t = setTimeout(() => onJumpApplied(pendingJump.seq), 10_000);
    return () => clearTimeout(t);
  }, [pendingJump, onJumpApplied]);

  // Dropped when the active file becomes another path than its own, or the history view opens.
  useEffect(() => {
    setPendingJump((j) => (j && (showHistory || (activeFilePath !== null && j.path !== activeFilePath)) ? null : j));
  }, [activeFilePath, showHistory]);

  const enabled = !(narrow || showHistory);
  return {
    onPageClick: enabled ? onPageClick : undefined,
    onCursorActivity: enabled ? onCursorActivity : undefined,
    showInPreview,
    reveal: showHistory ? null : reveal,
    jumpTo: pendingJump?.path === activeFilePath ? pendingJump : null,
    onJumpApplied,
    jumpToSource,
    noteEditorActivity,
    reapply,
  };
}
