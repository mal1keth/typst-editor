import { useState, useEffect } from "react";
import {
  api,
  type GithubPullPreview,
  type GithubPushPreview,
  type GithubPushResult,
  type GithubRepo,
  type GithubStatus,
} from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { BranchField } from "./BranchField";
import { repoName, repoNote } from "./ImportGitHubDialog";
import { PagedList } from "./PagedList";
import { PushDialog } from "./PushDialog";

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
  /** The branch to link `selectedRepo` with. */
  const [branch, setBranch] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** The pull that waits for a yes; `branch` when it switches to that one. */
  const [pullConfirm, setPullConfirm] = useState<{ preview: GithubPullPreview; branch?: string } | null>(null);
  const [branchForm, setBranchForm] = useState<{ name: string; openPr: boolean; warning?: string } | null>(null);
  /** What the open push dialog shows; `files` is empty when there is nothing to push. */
  const [pushPreview, setPushPreview] = useState<GithubPushPreview | null>(null);
  const [pushResult, setPushResult] = useState<GithubPushResult | null>(null);
  const syncing = pulling || pushing;

  useEffect(() => {
    setLoading(true);
    loadStatus();
  }, [projectId]);

  async function loadStatus() {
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
      // It may have been switched in another tab, or the answer got lost.
      await loadStatus();
      if (httpStatus(e) === 412) setPushPreview(null);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const handleLink = (repo: GithubRepo, branch: string) =>
    sync(setPulling, async () => {
      await api.github.link(projectId, repo.fullName, branch);
      await loadStatus();
      await startPull();
    });

  const pickRepo = (repo: GithubRepo) => {
    setSelectedRepo(repo);
    setBranch(repo.defaultBranch);
  };

  async function runPull(seen: GithubPullPreview, branch?: string) {
    try {
      await api.github.pull(projectId, seen, branch);
      setPullConfirm(null);
      await loadStatus();
      onPullComplete();
    } catch (e) {
      if (httpStatus(e) !== 409) throw e;
      setPullConfirm({ preview: await api.github.pullPreview(projectId, branch), branch });
      setError((e as Error).message || "GitHub changed. Check the list again.");
    }
  }

  const startPull = (branch?: string) =>
    sync(setPulling, async () => {
      setPullConfirm(null);
      setBranchForm(null);
      setPushResult(null);
      setPushPreview(null);
      // Save pending editor text first so the preview lists it
      await onBeforePush?.();
      const preview = await api.github.pullPreview(projectId, branch);
      if (preview.unpushed.length === 0) await runPull(preview, branch);
      else setPullConfirm({ preview, branch });
    });

  /** Saves the editor's text, so that the server pushes what is on screen, pushes, and clears the message. */
  async function push(options?: { newBranch: string; openPullRequest: boolean }) {
    await onBeforePush?.();
    const result = await api.github.push(projectId, status!.branch!, commitMsg.trim(), options);
    setCommitMsg("");
    return result;
  }

  const reviewPush = () =>
    sync(setPushing, async () => {
      setPushResult(null);
      setBranchForm(null);
      setPushPreview(null);
      await onBeforePush?.();
      setPushPreview(await api.github.pushPreview(projectId));
    });

  const handlePush = () =>
    sync(setPushing, async () => {
      try {
        await push();
        setPushPreview(null);
        await loadStatus();
      } catch (e) {
        if (httpStatus(e) !== 409) throw e;
        setPushPreview(null);
        setBranchForm({ name: defaultBranchName(), openPr: true, warning: (e as Error).message || undefined });
      }
    });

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
            <Notice tone="warning">
              {pullConfirm.preview.unpushed.length || "No"} file
              {pullConfirm.preview.unpushed.length === 1 ? " has" : "s have"} changes that are not on GitHub.{" "}
              {pullConfirm.branch
                ? `Switching to ${pullConfirm.branch} replaces them with that branch’s version.`
                : "Pulling replaces them with the GitHub version."}
            </Notice>
            <ul className="space-y-0.5 text-xs text-ink">
              {pullConfirm.preview.unpushed.map((f) => (
                <li key={f.path}>{`${f.path} (${f.action === "delete" ? "removed" : "replaced"})`}</li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                onClick={() => sync(setPulling, () => runPull(pullConfirm.preview, pullConfirm.branch))}
                disabled={syncing}
              >
                {pullConfirm.branch ? "Switch and replace" : "Pull and replace"}
              </Button>
              <Button variant="secondary" onClick={() => setPullConfirm(null)} disabled={syncing}>
                Cancel
              </Button>
            </div>
          </div>
        )}

        {!!pushPreview?.files.length && (
          <PushDialog
            preview={pushPreview}
            branch={status!.branch!}
            message={commitMsg}
            onMessage={setCommitMsg}
            error={error}
            pushing={pushing}
            onPush={handlePush}
            onClose={() => setPushPreview(null)}
          />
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
              <Button variant="secondary" onClick={() => startPull()} disabled={syncing}>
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
                <BranchField repoFullName={selectedRepo.fullName} branch={branch} onPick={setBranch} disabled={syncing} />
                <Button variant="primary" onClick={() => handleLink(selectedRepo, branch)} disabled={syncing} className="w-full">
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
                onPick={pickRepo}
                hidden={!!selectedRepo}
              />
            </div>
          </div>
        ) : status ? (
          <div className="space-y-3">
            <div className="text-sm">
              <span className="text-muted">Repo: </span>
              <span className="text-ink [overflow-wrap:anywhere]">{status.repoFullName}</span>
            </div>
            <BranchField repoFullName={status.repoFullName!} branch={status.branch!} onPick={startPull} disabled={syncing} />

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
                  <Button variant="secondary" onClick={() => startPull()} disabled={syncing} className="w-full">
                    {pulling ? "Pulling…" : "Pull"}
                  </Button>

                  <Button variant="primary" onClick={reviewPush} loading={pushing} disabled={pulling} className="w-full">
                    Push…
                  </Button>
                  {pushPreview?.files.length === 0 && (
                    <Notice>
                      {pushPreview.skipped.length > 0
                        ? `Nothing to push. Too large for GitHub: ${pushPreview.skipped.join(", ")}`
                        : "Nothing to push: every file is as it was at the last sync."}
                    </Notice>
                  )}
                </div>
              </>
            )}

            <button
              onClick={handleUnlink}
              disabled={syncing}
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
