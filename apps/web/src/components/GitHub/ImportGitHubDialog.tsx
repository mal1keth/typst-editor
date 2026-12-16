import { useState, useEffect } from "react";
import { api, type GithubRepo } from "../../lib/api";
import { buttonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

interface Props {
  onClose: () => void;
  onImported: (projectId: string) => void;
}

export function ImportGitHubDialog({ onClose, onImported }: Props) {
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedRepo, setSelectedRepo] = useState<GithubRepo | null>(null);
  const [repoCheck, setRepoCheck] = useState<{
    hasTypFiles: boolean;
    typFiles: string[];
    totalFiles: number;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  const [importing, setImporting] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  useEffect(() => {
    api.github
      .repos()
      .then(setRepos)
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const handleSelectRepo = async (repo: GithubRepo) => {
    setSelectedRepo(repo);
    setProjectName(repo.name);
    setRepoCheck(null);
    setChecking(true);
    setError(null);
    try {
      const check = await api.github.checkRepo(repo.owner, repo.name);
      setRepoCheck(check);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const handleImport = async () => {
    if (!selectedRepo) return;
    setImporting(true);
    setError(null);
    try {
      const result = await api.github.import(
        selectedRepo.fullName,
        selectedRepo.defaultBranch,
        projectName
      );
      onImported(result.projectId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const filteredRepos = repos.filter((r) =>
    r.fullName.toLowerCase().includes(search.toLowerCase())
  );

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

        {!selectedRepo ? (
          <>
            <input
              type="text"
              placeholder="Search repositories…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="mb-3 w-full rounded border border-control bg-raised px-3 py-2 text-sm text-ink placeholder:text-subtle focus:border-ink"
            />
            <div className="flex-1 space-y-1 overflow-auto">
              {loading ? (
                <p className="text-sm text-muted">
                  Loading repositories…
                </p>
              ) : filteredRepos.length === 0 ? (
                <p className="text-sm text-muted">No repositories found.</p>
              ) : (
                filteredRepos.map((repo) => (
                  <button
                    key={repo.fullName}
                    onClick={() => handleSelectRepo(repo)}
                    className="w-full rounded px-3 py-2 text-left text-sm text-ink hover:bg-ink/[.06]"
                  >
                    {repo.fullName}
                    {repo.private && (
                      <span className="ml-2 text-xs text-muted">
                        private
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          </>
        ) : (
          <div className="space-y-4">
            <button
              onClick={() => {
                setSelectedRepo(null);
                setRepoCheck(null);
              }}
              className="text-sm text-muted hover:text-ink"
            >
              &larr; Back to repo list
            </button>

            <div className="text-sm font-medium text-ink">
              {selectedRepo.fullName}
            </div>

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
                {!repoCheck.hasTypFiles && (
                  <div className="rounded border border-warning/30 bg-well p-3 text-warning">
                    This repository has no .typ files. You can still import it,
                    but you will need to create Typst files manually.
                  </div>
                )}
                {repoCheck.hasTypFiles && (
                  <div className="text-xs text-muted">
                    Typst files: {repoCheck.typFiles.join(", ")}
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

            <button
              onClick={handleImport}
              disabled={importing || !projectName.trim()}
              className={cx(buttonClasses({ variant: "primary" }), "w-full")}
            >
              {importing ? "Importing…" : "Import Repository"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
