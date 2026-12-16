import { useCallback, useMemo, useRef, useState } from "react";
import type { PagePoint } from "@/components/Preview/previewPoint";
import type { JumpTarget } from "@/lib/jump";

export interface PendingJump {
  path: string;
  offset: number;
  compiledText: string;
  seq: number;
}

interface Options {
  jumpFromClick: (page: number, x: number, y: number) => Promise<JumpTarget | null>;
  allFiles: { path: string }[];
  activeFilePath: string | null;
  handleOpenFile: (path: string) => void;
  narrow: boolean;
  showHistory: boolean;
}

export function useSourceJump({ jumpFromClick, allFiles, activeFilePath, handleOpenFile, narrow, showHistory }: Options) {
  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  const seqRef = useRef(0);
  const latest = useRef({ allFiles, activeFilePath, handleOpenFile });
  latest.current = { allFiles, activeFilePath, handleOpenFile };

  const onPageClick = useCallback(
    (p: PagePoint) => {
      const seq = ++seqRef.current;
      void jumpFromClick(p.page, p.x, p.y).then((t) => {
        if (seq !== seqRef.current || !t || t.kind !== "file") return; // a newer click replaced this one
        const cur = latest.current;
        if (!cur.allFiles.some((f) => f.path === t.path)) return;
        if (t.path !== cur.activeFilePath) cur.handleOpenFile(t.path);
        setPendingJump({ path: t.path, offset: t.offset, compiledText: t.compiledText, seq });
      });
    },
    [jumpFromClick],
  );

  const onJumpApplied = useCallback((seq: number) => {
    setPendingJump((j) => (j && j.seq === seq ? null : j));
  }, []);

  const jumpTo = useMemo(
    () =>
      pendingJump && pendingJump.path === activeFilePath
        ? { offset: pendingJump.offset, compiledText: pendingJump.compiledText, seq: pendingJump.seq }
        : null,
    [pendingJump, activeFilePath],
  );

  return { onPageClick: narrow || showHistory ? undefined : onPageClick, jumpTo, onJumpApplied };
}
