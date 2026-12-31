import { useEffect, useState } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { api, type HistoryGroup, type HistoryGroupDetail } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { HistoryTimeline } from "./HistoryTimeline";
import { HistoryDiffView } from "./HistoryDiffView";

interface Props {
  projectId: string;
  selectedFile: string | null;
  onSelectFile: (path: string) => void;
  fileFilter: string | null;
  onClearFileFilter: () => void;
  onClose: () => void;
  /** An old text was put back; `created` when the file was gone. */
  onRestored: (path: string, created: boolean) => void;
}

/** One file's history entries, each as a group of its own for the timeline. */
async function loadFileGroups(projectId: string, path: string): Promise<HistoryGroup[]> {
  const entries = await api.history.forFile(projectId, path);
  return entries.map((e) => ({
    groupId: e.groupId,
    userId: e.userId,
    displayName: e.displayName,
    others: e.others,
    avatarUrl: e.avatarUrl,
    source: e.source as HistoryGroup["source"],
    summary: null,
    changedFiles: [{ path, diffType: e.diffType }],
    createdAt: e.createdAt,
    lastEditAt: e.createdAt,
  }));
}

export function HistoryView({ projectId, selectedFile, onSelectFile, fileFilter, onClearFileFilter, onClose, onRestored }: Props) {
  const [groups, setGroups] = useState<HistoryGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [groupDetail, setGroupDetail] = useState<HistoryGroupDetail | null>(null);
  /** The entry of the last restore made here; the list is loaded again for it. */
  const [restoredGroupId, setRestoredGroupId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [notice, setNotice] = useState<{ groupId: string | null; path: string; text: string } | null>(null);

  // Until a file is picked, the first one of the selected group.
  const file = selectedFile ?? groups.find((g) => g.groupId === selectedGroupId)?.changedFiles[0]?.path ?? null;
  const detail = groupDetail?.groupId === selectedGroupId ? groupDetail : null;
  const selectedDiff = detail?.entries.find((e) => e.filePath === file) ?? null;

  useEffect(() => {
    let current = true;
    setLoading(true);
    const load = fileFilter ? loadFileGroups(projectId, fileFilter) : api.history.list(projectId);
    load
      .then((data) => {
        if (!current) return;
        setGroups(data);
        const shown = data.find((g) => g.groupId === restoredGroupId) ?? data[0];
        if (shown) setSelectedGroupId(shown.groupId);
      })
      .catch((err) => console.error(`Failed to load ${fileFilter ? "file history" : "history"}:`, err))
      .finally(() => current && setLoading(false));
    return () => { current = false; };
  }, [projectId, fileFilter, restoredGroupId]);

  const selectGroup = (group: HistoryGroup, path?: string) => {
    setSelectedGroupId(group.groupId);
    const shown = path ?? (group.changedFiles.some((f) => f.path === file) ? null : group.changedFiles[0]?.path);
    if (shown) onSelectFile(shown);
  };

  const restore = async (path: string, text: string) => {
    const say = (groupId: string | null, message: string) => setNotice({ groupId, path, text: message });
    setRestoring(true);
    try {
      const { groupId, created } = await api.history.revert(projectId, path, text);
      if (groupId) {
        onRestored(path, created);
        onSelectFile(path);
        setSelectedGroupId(groupId);
        setRestoredGroupId(groupId);
        say(groupId, created ? "The file is back." : "Restored. To undo it, restore the version before.");
      } else {
        say(selectedGroupId, "The file already has this text.");
      }
    } catch (err) {
      say(selectedGroupId, err instanceof Error ? err.message : "Could not restore this version");
    } finally {
      setRestoring(false);
    }
  };
  const message = notice?.path === file && notice?.groupId === selectedGroupId ? notice?.text : null;
  const restoreButton = (text: string | null | undefined, label: string) =>
    text && file && (
      <Button size="sm" variant="secondary" loading={restoring} onClick={() => void restore(file, text)}>
        {label}
      </Button>
    );

  useEffect(() => {
    setGroupDetail(null);
    if (!selectedGroupId || !file) return;
    let current = true;
    api.history
      .group(projectId, selectedGroupId, file)
      .then((detail) => current && setGroupDetail(detail))
      .catch((err) => {
        console.error("Failed to load group detail:", err);
        if (current) setGroupDetail({ groupId: selectedGroupId, entries: [] });
      });
    return () => { current = false; };
  }, [projectId, selectedGroupId, file]);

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
        <Panel id="history-diff" order={1} defaultSize={65} minSize={30} className="flex flex-col">
          {(selectedDiff?.before || selectedDiff?.after) && (
            <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2">
              {restoreButton(selectedDiff.after, "Restore this version")}
              {restoreButton(selectedDiff.before, "Restore the version before")}
              {selectedDiff.before && selectedDiff.interrupted && (
                <span className="text-sm text-muted">Something else changed the file in between: the version before is the one before the last part of these changes.</span>
              )}
            </div>
          )}
          <p role="status" className="text-sm text-muted">{message && <span className="block px-4 py-2">{message}</span>}</p>
          <div className="min-h-0 flex-1">
            <HistoryDiffView
              filePath={file}
              diffType={selectedDiff?.diffType ?? null}
              unifiedDiff={selectedDiff?.unifiedDiff ?? null}
              loading={!!selectedGroupId && !detail}
              tooLarge={selectedDiff?.tooLarge ?? false}
            />
          </div>
        </Panel>
        <PanelResizeHandle className="w-1 bg-hairline transition-colors hover:bg-control" />
        <Panel id="history-timeline" order={2} defaultSize={35} minSize={20} maxSize={50}>
          <HistoryTimeline
            groups={groups}
            selectedGroupId={selectedGroupId}
            onSelectGroup={selectGroup}
            loading={loading}
            fileFilter={fileFilter}
            onClearFileFilter={onClearFileFilter}
          />
        </Panel>
      </PanelGroup>
    </div>
  );
}
