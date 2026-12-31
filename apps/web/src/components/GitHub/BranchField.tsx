import { useState } from "react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { PagedList } from "./PagedList";

interface Props {
  repoFullName: string;
  branch: string;
  onPick: (branch: string) => void;
  disabled: boolean;
}

/** The branch in use, and the repository's others to choose from. */
export function BranchField({ repoFullName, branch, onPick, disabled }: Props) {
  const [choosing, setChoosing] = useState(false);
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className="text-muted">Branch: </span>
          <span className="text-ink">{branch}</span>
        </span>
        <Button variant="secondary" onClick={() => setChoosing(!choosing)} disabled={disabled} aria-expanded={choosing}>
          {choosing ? "Keep this branch" : "Change branch"}
        </Button>
      </div>
      {choosing && !disabled && (
        <div className="flex max-h-72 flex-col">
          <PagedList
            what="branches"
            load={(page) => api.github.branches(repoFullName, page)}
            name={(name) => name}
            onPick={(name) => {
              setChoosing(false);
              if (name !== branch) onPick(name);
            }}
          />
        </div>
      )}
    </div>
  );
}
