import { memo, useMemo } from "react";
import type { HistoryGroup } from "@/lib/api";

interface Props {
  groups: HistoryGroup[];
  selectedGroupId: string | null;
  /** Shows a group, and in it the file `path` if one was picked. */
  onSelectGroup: (group: HistoryGroup, path?: string) => void;
  loading: boolean;
  fileFilter: string | null;
  onClearFileFilter: () => void;
}

/** SQLite's datetime('now') stores UTC without a Z suffix; add it so JS parses UTC. */
const utcDate = (value: string) => new Date(value.endsWith("Z") ? value : value + "Z");

function timeAgo(dateStr: string): string {
  const date = utcDate(dateStr);
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString();
}

function sourceLabel(source: string): { text: string; className: string } {
  switch (source) {
    case "github_pull":
      return { text: "GitHub Pull", className: "bg-well text-muted" };
    case "file_create":
      return { text: "New File", className: "bg-diff-add text-success" };
    case "file_delete":
      return { text: "Deleted", className: "bg-diff-remove text-danger" };
    case "revert":
      return { text: "Restored", className: "bg-well text-muted" };
    default:
      return { text: "Edit", className: "bg-well text-muted" };
  }
}

function diffTypeIcon(diffType: string) {
  switch (diffType) {
    case "create": return { char: "+", className: "text-success" };
    case "delete": return { char: "−", className: "text-danger" };
    default: return { char: "~", className: "text-accent" };
  }
}

export const HistoryTimeline = memo(function HistoryTimeline({
  groups,
  selectedGroupId,
  onSelectGroup,
  loading,
  fileFilter,
  onClearFileFilter,
}: Props) {
  const dayGroups = useMemo(() => {
    const days = new Map<string, HistoryGroup[]>();
    for (const g of groups) {
      const day = utcDate(g.lastEditAt || g.createdAt).toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
      });
      const existing = days.get(day);
      if (existing) existing.push(g);
      else days.set(day, [g]);
    }
    return Array.from(days.entries());
  }, [groups]);

  return (
    <div className="flex h-full flex-col bg-surface">
      <div className="border-b border-hairline px-3 py-2">
        <span className="text-xs font-medium text-muted">
          {fileFilter ? (
            <>
              History for <span className="text-ink">{fileFilter}</span>
              <button
                onClick={onClearFileFilter}
                className="ml-2 text-accent hover:underline"
              >
                Show all
              </button>
            </>
          ) : (
            "Edit History"
          )}
        </span>
      </div>
      <div className="flex-1 overflow-y-auto">
        {loading && (
          <div className="flex items-center justify-center py-8 text-sm text-muted">
            Loading history…
          </div>
        )}
        {!loading && groups.length === 0 && (
          <div className="flex items-center justify-center py-8 text-sm text-muted">
            No edit history yet
          </div>
        )}
        {dayGroups.map(([day, entries]) => (
          <div key={day}>
            <div className="sticky top-0 z-10 bg-surface px-3 py-1.5 text-[10px] font-medium text-muted border-b border-hairline">
              {day}
            </div>
            {entries.map((group) => {
              const badge = sourceLabel(group.source);
              const isSelected = selectedGroupId === group.groupId;
              const names = [group.displayName, ...(group.others ?? [])].join(", ");

              return (
                <div
                  key={group.groupId}
                  className={`cursor-pointer border-b border-hairline px-3 py-2 transition-colors ${
                    isSelected ? "bg-selection" : "hover:bg-ink/[.06]"
                  }`}
                  onClick={() => onSelectGroup(group)}
                >
                  <div className="flex items-center gap-2">
                    {group.avatarUrl ? (
                      <img
                        src={group.avatarUrl}
                        alt={group.displayName}
                        className="h-5 w-5 flex-shrink-0 rounded-full"
                      />
                    ) : (
                      <div className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-well text-[10px] font-medium text-ink">
                        {group.displayName.charAt(0).toUpperCase()}
                      </div>
                    )}
                    <span title={names} className={`min-w-0 flex-1 text-sm text-ink ${isSelected ? "break-words" : "truncate"}`}>
                      {names}
                    </span>
                    <span className="flex-shrink-0 text-[10px] text-muted">
                      {timeAgo(group.lastEditAt || group.createdAt)}
                    </span>
                  </div>

                  <div className="mt-1 ml-7 flex items-center gap-2">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}>
                      {badge.text}
                    </span>
                    {group.summary && (
                      <span className="truncate text-xs text-muted">{group.summary}</span>
                    )}
                  </div>

                  <div className="mt-1 ml-7 flex max-h-40 flex-wrap gap-x-2 gap-y-0.5 overflow-y-auto">
                    {(isSelected ? group.changedFiles : group.changedFiles.slice(0, 6)).map((f) => {
                      const icon = diffTypeIcon(f.diffType);
                      return (
                        <button
                          key={f.path}
                          title={f.path}
                          onClick={(e) => { e.stopPropagation(); onSelectGroup(group, f.path); }}
                          className="flex items-center gap-1 text-[11px] text-muted hover:text-ink pointer-coarse:min-h-8"
                        >
                          <span className={`font-mono text-[10px] ${icon.className}`}>{icon.char}</span>
                          <span>{f.path.split("/").pop()}</span>
                        </button>
                      );
                    })}
                    {!isSelected && group.changedFiles.length > 6 && (
                      <span className="text-[10px] text-subtle">
                        +{group.changedFiles.length - 6} more
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
});
