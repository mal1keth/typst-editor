import { memo, useMemo } from "react";

interface Props {
  filePath: string | null;
  diffType: string | null;
  unifiedDiff: string | null;
  loading: boolean;
  tooLarge: boolean;
}

interface DiffLine {
  type: "add" | "remove" | "context" | "header";
  content: string;
  oldLineNo: number | null;
  newLineNo: number | null;
}

function parseDiff(raw: string): DiffLine[] {
  const result: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  // A group's diffs follow each other, each with its own header.
  let inHeader = true;

  for (const line of raw.split("\n")) {
    if (line.startsWith("Index:")) inHeader = true;
    if (line.startsWith("@@")) {
      inHeader = false;
      // Parse hunk header: @@ -oldStart,oldCount +newStart,newCount @@
      const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) {
        oldLine = parseInt(match[1]) - 1;
        newLine = parseInt(match[2]) - 1;
      }
      result.push({ type: "header", content: line, oldLineNo: null, newLineNo: null });
      continue;
    }
    if (inHeader) continue;
    if (line.startsWith("+")) {
      newLine++;
      result.push({ type: "add", content: line.slice(1), oldLineNo: null, newLineNo: newLine });
    } else if (line.startsWith("-")) {
      oldLine++;
      result.push({ type: "remove", content: line.slice(1), oldLineNo: oldLine, newLineNo: null });
    } else if (line.startsWith(" ")) {
      oldLine++;
      newLine++;
      result.push({ type: "context", content: line.slice(1), oldLineNo: oldLine, newLineNo: newLine });
    }
  }
  return result;
}

export const HistoryDiffView = memo(function HistoryDiffView({ filePath, diffType, unifiedDiff, loading, tooLarge }: Props) {
  const diffLines = useMemo(() => (unifiedDiff ? parseDiff(unifiedDiff) : []), [unifiedDiff]);

  if (!filePath) {
    return (
      <div className="flex h-full items-center justify-center text-muted">
        Select a file to view changes
      </div>
    );
  }

  if (!unifiedDiff) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-muted">
        <span className="text-lg">
          {loading ? "Loading…" : tooLarge ? "This change is too large to show" : diffType === "create" ? "New file (empty)" : diffType === "delete" ? "File deleted" : "No diff available"}
        </span>
        <span className="text-sm text-subtle">{filePath}</span>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-ground">
      <div className="flex items-center gap-2 border-b border-hairline px-4 py-2">
        <span className="text-sm font-medium text-ink">{filePath}</span>
        {diffType && (
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
            diffType === "create" ? "bg-diff-add text-success" :
            diffType === "delete" ? "bg-diff-remove text-danger" :
            "bg-well text-muted"
          }`}>
            {diffType}
          </span>
        )}
      </div>
      {tooLarge && <p className="px-4 py-1 text-sm text-muted">Some of these changes are too large to show.</p>}
      {diffLines.length === 0 && <p className="px-4 py-2 text-sm text-muted">{diffType === "create" ? "New file (empty)" : diffType === "delete" ? "File deleted (empty)" : "No text changed in the end."}</p>}
      <div className="flex-1 overflow-auto font-mono text-sm">
        {diffLines.map((line, i) => {
          if (line.type === "header") {
            return (
              <div key={i} className="bg-well px-4 py-0.5 text-muted">
                {line.content}
              </div>
            );
          }
          return (
            <div
              key={i}
              className={`flex ${
                line.type === "add" ? "bg-diff-add" :
                line.type === "remove" ? "bg-diff-remove" : ""
              }`}
            >
              <span className="w-12 flex-shrink-0 select-none px-2 text-right text-subtle">
                {line.oldLineNo ?? ""}
              </span>
              <span className="w-12 flex-shrink-0 select-none px-2 text-right text-subtle">
                {line.newLineNo ?? ""}
              </span>
              <span className={`w-4 flex-shrink-0 select-none text-center ${
                line.type === "add" ? "text-success" :
                line.type === "remove" ? "text-danger" : "text-subtle"
              }`}>
                {line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}
              </span>
              <span className={`flex-1 whitespace-pre-wrap break-all px-2 ${
                line.type === "add" ? "text-success" :
                line.type === "remove" ? "text-danger" : "text-ink"
              }`}>
                {line.content}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
});
