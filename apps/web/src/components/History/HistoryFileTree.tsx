import { memo } from "react";

interface ChangedFile {
  path: string;
  diffType: string;
}

interface Props {
  files: ChangedFile[];
  selectedFile: string | null;
  onSelectFile: (path: string) => void;
  onFileHistory?: (path: string) => void;
}

export const HistoryFileTree = memo(function HistoryFileTree({
  files,
  selectedFile,
  onSelectFile,
  onFileHistory,
}: Props) {
  if (files.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted">
        Select an edit to see changed files
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-surface">
      <div className="border-b border-hairline px-3 py-2">
        <span className="text-xs font-medium text-muted">
          Changed Files ({files.length})
        </span>
      </div>
      <div className="flex-1 overflow-y-auto">
        {files.map((file) => (
          <div
            key={file.path}
            className={`group flex items-center gap-2 border-b border-hairline px-3 py-1.5 cursor-pointer ${
              selectedFile === file.path
                ? "bg-selection text-ink"
                : "text-ink hover:bg-ink/[.06]"
            }`}
            onClick={() => onSelectFile(file.path)}
          >
            <span className={`flex-shrink-0 text-[10px] font-medium rounded px-1 py-0.5 ${
              file.diffType === "create" ? "bg-diff-add text-success" :
              file.diffType === "delete" ? "bg-diff-remove text-danger" :
              "bg-raised text-muted"
            }`}>
              {file.diffType === "create" ? "A" : file.diffType === "delete" ? "D" : "M"}
            </span>
            <span className="flex-1 truncate text-sm">{file.path}</span>
            {onFileHistory && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onFileHistory(file.path);
                }}
                className="hidden group-hover:block flex-shrink-0 text-[10px] text-muted hover:text-ink"
                title="View file history"
              >
                history
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
});
