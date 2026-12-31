import { useState, useEffect } from "react";
import {
  api,
  type GithubPullPreview,
  type GithubPushResult,
  type GithubRepo,
  type GithubStatus,
} from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { repoName, repoNote } from "./ImportGitHubDialog";
import { PagedList } from "./PagedList";

interface Props {
  projectId: string;
  onClose: () => void;
  onPullComplete: () => void;
  onBeforePush?: () => Promise<void>;
}

function httpStatus(e: unknown): number | undefined {
  return (e as { status?: number }).status;
}

function defaultBranchName(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `typst-editor/${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function GitHubPanel({ projectId, onClose, onPullComplete, onBeforePush }: Props) {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [pulling, setPulling] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [selectedRepo, setSelectedRepo] = useState<GithubRepo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The pull that waits for a yes; without a preview the server can't list the files.
  const [pullConfirm, setPullConfirm] = useState<{ preview?: GithubPullPreview } | null>(null);
  const [branchForm, setBranchForm] = useState<{ name: string; openPr: boolean; warning?: string } | null>(null);
  const [pushResult, setPushResult] = useState<GithubPushResult | null>(null);
  const syncing = pulling || pushing;
  const unpushed = pullConfirm?.preview?.unpushed ?? [];

  useEffect(() => {
    loadStatus();
  }, [projectId]);

  async function loadStatus() {
    setLoading(true);
    try {
      setStatus(await api.github.status(projectId));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  /** Runs a pull or a push: its button says so meanwhile, and a failure shows above. */
  async function sync(setBusy: (busy: boolean) => void, action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const handleLink = (repo: GithubRepo) =>
    sync(setPulling, async () => {
      await api.github.link(projectId, repo.fullName, repo.defaultBranch);
      await loadStatus();
      await startPull();
    });

  async function runPull(expected?: GithubPullPreview) {
    try {
      await api.github.pull(projectId, expected && { remoteSha: expected.remoteSha, local: expected.localToken });
      setPullConfirm(null);
      await loadStatus();
      onPullComplete();
    } catch (e) {
      if (httpStatus(e) !== 409) throw e;
      setPullConfirm({ preview: await api.github.pullPreview(projectId) });
      setError((e as Error).message || "GitHub changed. Check the list again.");
    }
  }

  const startPull = () =>
    sync(setPulling, async () => {
      setPullConfirm(null);
      setBranchForm(null);
      setPushResult(null);
      let preview: GithubPullPreview;
      try {
        // Save pending editor text first so the preview lists it
        await onBeforePush?.();
        preview = await api.github.pullPreview(projectId);
      } catch (e) {
        if (httpStatus(e) !== 404) throw e;
        setPullConfirm({});
        return;
      }
      if (preview.unpushed.length === 0) await runPull(preview);
      else setPullConfirm({ preview });
    });

  const confirmPull = () => sync(setPulling, () => runPull(pullConfirm?.preview));

  /** Saves the editor's text, so that the server pushes what is on screen, pushes, and clears the message. */
  async function push(options?: { newBranch: string; openPullRequest: boolean }) {
    await onBeforePush?.();
    const result = await api.github.push(projectId, commitMsg.trim(), options);
    setCommitMsg("");
    return result;
  }

  async function handlePush() {
    if (!commitMsg.trim()) return;
    await sync(setPushing, async () => {
      setPushResult(null);
      try {
        await push();
        await loadStatus();
      } catch (e) {
        if (httpStatus(e) !== 409) throw e;
        setBranchForm({ name: defaultBranchName(), openPr: true, warning: (e as Error).message || undefined });
      }
    });
  }

  async function handleBranchPush() {
    if (!branchForm || !commitMsg.trim()) return;
    await sync(setPushing, async () => {
      const result = await push({ newBranch: branchForm.name.trim(), openPullRequest: branchForm.openPr });
      setBranchForm(null);
      setPushResult(result);
      await loadStatus();
    });
  }

  async function handleUnlink() {
    if (!confirm("Unlink from GitHub? Local files will be kept.")) return;
    try {
      await api.github.unlink(projectId);
      await loadStatus();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (loading) {
    return (
      <div className="p-4 text-muted">Loading GitHub status…</div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-surface">
      <div className="flex items-center justify-between border-b border-hairline px-3 py-2">
        <span className="text-xs font-semibold text-muted">
          GitHub
        </span>
        <button onClick={onClose} className="text-muted hover:text-ink">
          x
        </button>
      </div>

      <div className="flex-1 overflow-auto p-3 space-y-3">
        {error && (
          <div className="rounded border border-danger/30 bg-diff-remove p-2 text-sm text-danger">
            {error}
          </div>
        )}

        {pullConfirm && (
          <div className="space-y-2">
            {unpushed.length > 0 ? (
              <>
                <Notice tone="warning">
                  {unpushed.length} file
                  {unpushed.length === 1 ? " has" : "s have"} changes that are
                  not on GitHub. Pulling replaces them with the GitHub version.
                </Notice>
                <ul className="space-y-0.5 text-xs text-ink">
                  {unpushed.map((f) => (
                    <li key={f.path}>
                      {`${f.path} (${f.action === "delete" ? "removed" : "replaced"})`}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <Notice tone="warning">Pulling replaces your files with the GitHub version.</Notice>
            )}
            <div className="flex gap-2">
              <Button variant="primary" onClick={confirmPull} disabled={syncing}>
                Pull and replace
              </Button>
              <Button variant="secondary" onClick={() => setPullConfirm(null)} disabled={syncing}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {pushResult && (
          <Notice tone="success">
            Pushed to branch {pushResult.branch}.{" "}
            {pushResult.pullRequestUrl ? (
              <a
                href={pushResult.pullRequestUrl}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {`Pull request #${pushResult.pullRequestNumber}`}
              </a>
            ) : pushResult.pullRequestError ? (
              `The pull request was not opened: ${pushResult.pullRequestError}`
            ) : null}
          </Notice>
        )}

        {branchForm && status?.linked && (
          <div className="space-y-2">
            <Notice tone="warning">
              {branchForm.warning ??
                "GitHub has new commits since your last pull. Push your changes to a new branch instead, or pull first."}
            </Notice>
            <input
              type="text"
              aria-label="New branch name"
              value={branchForm.name}
              onChange={(e) => setBranchForm({ ...branchForm, name: e.target.value })}
              className="w-full rounded border border-control bg-raised px-2 py-1.5 text-sm text-ink focus:border-ink"
            />
            <label className="flex items-center gap-2 text-sm text-ink">
              <input
                type="checkbox"
                checked={branchForm.openPr}
                onChange={(e) => setBranchForm({ ...branchForm, openPr: e.target.checked })}
              />
              {`Open a pull request into ${status.branch}`}
            </label>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" onClick={handleBranchPush} disabled={syncing || !branchForm.name.trim()}>
                Push to new branch
              </Button>
              <Button variant="secondary" onClick={startPull} disabled={syncing}>
                Pull first
              </Button>
              <Button variant="secondary" onClick={() => setBranchForm(null)} disabled={syncing}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {status && !status.linked ? (
          <div className="space-y-3">
            <p className="text-sm text-muted">Link to a GitHub repository</p>
            {selectedRepo && (
              <>
                <p className="text-sm font-medium break-words text-ink">{selectedRepo.fullName}</p>
                <Button variant="primary" onClick={() => handleLink(selectedRepo)} disabled={syncing} className="w-full">
                  {syncing ? "Linking…" : "Link & Pull"}
                </Button>
                <Button variant="secondary" onClick={() => setSelectedRepo(null)} disabled={syncing} className="w-full">
                  Choose another
                </Button>
              </>
            )}
            <div className="flex max-h-96 flex-col">
              <PagedList
                what="repositories"
                load={api.github.repos}
                name={repoName}
                note={repoNote}
                onPick={setSelectedRepo}
                hidden={!!selectedRepo}
              />
            </div>
          </div>
        ) : status ? (
          <div className="space-y-3">
            <div className="text-sm">
              <span className="text-muted">Repo: </span>
              <span className="text-ink">{status.repoFullName}</span>
            </div>
            <div className="text-sm">
              <span className="text-muted">Branch: </span>
              <span className="text-ink">{status.branch}</span>
            </div>

            {status.error ? (
              <>
                <div className="rounded border border-warning/30 bg-well p-2 text-sm text-warning">
                  {status.error}
                </div>
                <Button variant="secondary" onClick={() => { setError(null); loadStatus(); }} className="w-full">
                  Retry
                </Button>
              </>
            ) : (
              <>
                <div className="text-sm">
                  <span className="text-muted">Status: </span>
                  <span
                    className={status.inSync ? "text-success" : "text-warning"}
                  >
                    {status.inSync ? "In sync" : "Out of sync"}
                  </span>
                </div>

                <div className="space-y-2">
                  <Button variant="secondary" onClick={startPull} disabled={syncing} className="w-full">
                    {pulling ? "Pulling…" : "Pull"}
                  </Button>

                  <div className="space-y-2">
                    <input
                      type="text"
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="Commit message…"
                      className="w-full rounded border border-control bg-raised px-2 py-1.5 text-sm text-ink placeholder:text-subtle focus:border-ink"
                      onKeyDown={(e) => e.key === "Enter" && handlePush()}
                    />
                    <Button
                      variant="primary"
                      onClick={handlePush}
                      disabled={syncing || !commitMsg.trim()}
                      className="w-full"
                    >
                      {pushing ? "Pushing…" : "Push"}
                    </Button>
                  </div>
                </div>
              </>
            )}

            <button
              onClick={handleUnlink}
              className="w-full text-xs text-muted hover:text-danger"
            >
              Unlink from GitHub
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
