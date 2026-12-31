import { useEffect, useState } from "react";
import { api, type GithubImport, type GithubRepo } from "../../lib/api";
import { Button } from "@/components/ui/Button";
import { BranchField } from "./BranchField";
import { PagedList } from "./PagedList";

export const repoName = (repo: GithubRepo) => repo.fullName;
export const repoNote = (repo: GithubRepo) => repo.private && <span className="ml-2 text-xs text-muted">private</span>;

interface Props {
  onClose: () => void;
  /** The import runs now. */
  onStarted: (started: GithubImport) => void;
}

export function ImportGitHubDialog({ onClose, onStarted }: Props) {
  const [selectedRepo, setSelectedRepo] = useState<GithubRepo | null>(null);
  const [branch, setBranch] = useState("");
  const [repoCheck, setRepoCheck] = useState<Awaited<ReturnType<typeof api.github.checkRepo>> | null>(null);
  const [checking, setChecking] = useState(false);
  const [importing, setImporting] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [error, setError] = useState<string | null>(null);

  // What the chosen branch holds.
  useEffect(() => {
    if (!selectedRepo) return;
    let current = true;
    setRepoCheck(null);
    setError(null);
    setChecking(true);
    api.github
      .checkRepo(selectedRepo.fullName, branch)
      .then((check) => current && setRepoCheck(check))
      .catch((e) => current && setError((e as Error).message))
      .finally(() => current && setChecking(false));
    return () => {
      current = false;
    };
  }, [selectedRepo, branch]);

  const handleSelectRepo = (repo: GithubRepo) => {
    setSelectedRepo(repo);
    setBranch(repo.defaultBranch);
    setProjectName(repo.name);
  };

  const handleImport = async () => {
    if (!selectedRepo) return;
    setImporting(true);
    setError(null);
    try {
      const result = await api.github.import(
        selectedRepo.fullName,
        branch,
        projectName
      );
      onStarted({ id: result.projectId, name: result.projectName, repo: selectedRepo.fullName, error: null });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="flex max-h-[80vh] w-full max-w-lg flex-col rounded-lg border border-hairline bg-surface p-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">
            Import from GitHub
          </h2>
          <button
            onClick={onClose}
            className="text-muted hover:text-ink"
          >
            &times;
          </button>
        </div>

        {error && (
          <div className="mb-4 rounded border border-danger/30 bg-diff-remove p-3 text-sm text-danger">
            {error}
          </div>
        )}

        <PagedList
          what="repositories"
          load={api.github.repos}
          name={repoName}
          note={repoNote}
          onPick={handleSelectRepo}
          hidden={!!selectedRepo}
        />
        {selectedRepo && (
          <div className="space-y-4">
            <button
              onClick={() => {
                setSelectedRepo(null);
                setError(null);
              }}
              className="text-sm text-muted hover:text-ink"
            >
              &larr; Back to repo list
            </button>

            <div className="text-sm font-medium text-ink">
              {selectedRepo.fullName}
            </div>
            <BranchField repoFullName={selectedRepo.fullName} branch={branch} onPick={setBranch} disabled={importing} />

            {checking ? (
              <p className="text-sm text-muted">
                Checking repository contents…
              </p>
            ) : repoCheck ? (
              <div className="space-y-2 text-sm">
                <p className="text-muted">
                  {repoCheck.totalFiles} files total,{" "}
                  {repoCheck.typFiles.length} .typ files
                </p>
                {repoCheck.hasTypFiles ? (
                  <div className="max-h-32 overflow-auto text-xs break-words text-muted">
                    Typst files: {repoCheck.typFiles.join(", ")}
                  </div>
                ) : (
                  <div className="rounded border border-warning/30 bg-well p-3 text-warning">
                    This repository has no .typ files. You can still import it,
                    but you will need to create Typst files manually.
                  </div>
                )}
              </div>
            ) : null}

            <div>
              <label className="text-xs text-muted">Project name</label>
              <input
                type="text"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                className="mt-1 w-full rounded border border-control bg-raised px-3 py-2 text-sm text-ink focus:border-ink"
              />
            </div>

            <Button
              variant="primary"
              onClick={handleImport}
              disabled={importing || !projectName.trim()}
              className="w-full"
            >
              {importing ? "Importing…" : "Import Repository"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
