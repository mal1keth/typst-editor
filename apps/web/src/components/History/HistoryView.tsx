import { useEffect, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { api, type HistoryGroup, type HistoryGroupDetail } from "@/lib/api";
import { HistoryTimeline } from "./HistoryTimeline";
import { HistoryDiffView } from "./HistoryDiffView";

interface Props {
  projectId: string;
  selectedFile: string | null;
  fileFilter: string | null;
  onClearFileFilter: () => void;
  onClose: () => void;
}

/** One file's history entries, each as a group of its own for the timeline. */
async function loadFileGroups(projectId: string, path: string): Promise<HistoryGroup[]> {
  const entries = await api.history.forFile(projectId, path);
  return entries.map((e) => ({
    groupId: e.groupId,
    userId: e.userId,
    displayName: e.displayName,
    avatarUrl: e.avatarUrl,
    source: e.source as HistoryGroup["source"],
    summary: null,
    changedFiles: [{ path, diffType: e.diffType }],
    createdAt: e.createdAt,
    lastEditAt: e.createdAt,
  }));
}

export function HistoryView({ projectId, selectedFile, fileFilter, onClearFileFilter, onClose }: Props) {
  const [groups, setGroups] = useState<HistoryGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [groupDetail, setGroupDetail] = useState<HistoryGroupDetail | null>(null);

  const selectedDiff = groupDetail?.entries.find((e) => e.filePath === selectedFile) ?? null;

  useEffect(() => {
    let current = true;
    setLoading(true);
    const load = fileFilter ? loadFileGroups(projectId, fileFilter) : api.history.list(projectId);
    load
      .then((data) => {
        if (!current) return;
        setGroups(data);
        if (data.length > 0) setSelectedGroupId(data[0].groupId);
      })
      .catch((err) => console.error(`Failed to load ${fileFilter ? "file history" : "history"}:`, err))
      .finally(() => current && setLoading(false));
    return () => { current = false; };
  }, [projectId, fileFilter]);

  useEffect(() => {
    setGroupDetail(null);
    if (!selectedGroupId || !selectedFile) return;
    let current = true;
    api.history
      .group(projectId, selectedGroupId, selectedFile)
      .then((detail) => current && setGroupDetail(detail))
      .catch((err) => {
        console.error("Failed to load group detail:", err);
        if (current) setGroupDetail({ groupId: selectedGroupId, entries: [] });
      });
    return () => { current = false; };
  }, [projectId, selectedGroupId, selectedFile]);

  return (
    <div className="flex h-full flex-col bg-ground">
      <div className="flex items-center justify-between border-b border-hairline bg-surface px-4 py-2">
        <div className="flex items-center gap-3">
          <button
            onClick={onClose}
            className="text-sm text-muted hover:text-ink"
          >
            &larr; Back to Editor
          </button>
          <span className="text-subtle">|</span>
          <h2 className="text-sm font-medium text-ink">Edit History</h2>
        </div>
      </div>

      <PanelGroup direction="horizontal" className="flex-1 overflow-hidden" autoSaveId="history-layout">
        <Panel id="history-diff" order={1} defaultSize={65} minSize={30}>
          <HistoryDiffView
            filePath={selectedFile}
            diffType={selectedDiff?.diffType ?? null}
            unifiedDiff={selectedDiff?.unifiedDiff ?? null}
            loading={!!selectedGroupId && !groupDetail}
            tooLarge={selectedDiff?.tooLarge ?? false}
          />
        </Panel>
        <PanelResizeHandle className="w-1 bg-hairline transition-colors hover:bg-control" />
        <Panel id="history-timeline" order={2} defaultSize={35} minSize={20} maxSize={50}>
          <HistoryTimeline
            groups={groups}
            selectedGroupId={selectedGroupId}
            onSelectGroup={setSelectedGroupId}
            loading={loading}
            fileFilter={fileFilter}
            onClearFileFilter={onClearFileFilter}
          />
        </Panel>
      </PanelGroup>
    </div>
  );
}
