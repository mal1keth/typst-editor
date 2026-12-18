import { useState, useEffect } from "react";
import {
  api,
  type GithubPullPreview,
  type GithubPushResult,
  type GithubRepo,
  type GithubStatus,
} from "@/lib/api";
import { buttonClasses } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { cx } from "@/components/ui/cx";

interface Props {
  projectId: string;
  onClose: () => void;
  onPullComplete: () => void;
  onBeforePush?: () => Promise<void>;
}

type PullConfirm = { kind: "files"; preview: GithubPullPreview } | { kind: "generic" };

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
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const [pulling, setPulling] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [selectedRepo, setSelectedRepo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pullConfirm, setPullConfirm] = useState<PullConfirm | null>(null);
  const [branchForm, setBranchForm] = useState<{ name: string; openPr: boolean; warning?: string } | null>(null);
  const [pushResult, setPushResult] = useState<GithubPushResult | null>(null);
  const syncing = pulling || pushing;

  useEffect(() => {
    loadStatus();
  }, [projectId]);

  async function loadStatus() {
    setLoading(true);
    try {
      const s = await api.github.status(projectId);
      setStatus(s);
      if (!s.linked) {
        const r = await api.github.repos();
        setRepos(r);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function handleLink() {
    if (!selectedRepo) return;
    setPulling(true);
    setError(null);
    try {
      await api.github.link(projectId, selectedRepo);
      await loadStatus();
      await startPull();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPulling(false);
    }
  }

  async function runPull(expect?: { remoteSha?: string; local?: string }) {
    try {
      await api.github.pull(projectId, expect);
      setPullConfirm(null);
      await loadStatus();
      onPullComplete();
    } catch (e) {
      if (httpStatus(e) === 409) {
        const preview = await api.github.pullPreview(projectId);
        setPullConfirm({ kind: "files", preview });
        setError((e as Error).message || "GitHub changed. Check the list again.");
        return;
      }
      throw e;
    }
  }

  async function startPull() {
    setPulling(true);
    setError(null);
    setPullConfirm(null);
    setBranchForm(null);
    setPushResult(null);
    try {
      let preview: GithubPullPreview;
      try {
        // Save pending editor text first so the preview lists it
        await onBeforePush?.();
        preview = await api.github.pullPreview(projectId);
      } catch (e) {
        if (httpStatus(e) === 404) {
          setPullConfirm({ kind: "generic" });
          return;
        }
        throw e;
      }
      if (preview.unpushed.length === 0) {
        await runPull({ remoteSha: preview.remoteSha, local: preview.localToken });
      } else {
        setPullConfirm({ kind: "files", preview });
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPulling(false);
    }
  }

  async function confirmPull() {
    if (!pullConfirm) return;
    setPulling(true);
    setError(null);
    try {
      await runPull(
        pullConfirm.kind === "files"
          ? { remoteSha: pullConfirm.preview.remoteSha, local: pullConfirm.preview.localToken }
          : undefined
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPulling(false);
    }
  }

  async function handlePush() {
    if (!commitMsg.trim()) return;
    setPushing(true);
    setError(null);
    setPushResult(null);
    try {
      // Flush the active file's editor content to disk before pushing,
      // so the server reads up-to-date content (auto-save may not have fired yet)
      await onBeforePush?.();
      await api.github.push(projectId, commitMsg.trim());
      setCommitMsg("");
      await loadStatus();
    } catch (e) {
      if (httpStatus(e) === 409) {
        setBranchForm({
          name: defaultBranchName(),
          openPr: true,
          warning: (e as Error).message || undefined,
        });
      } else {
        setError((e as Error).message);
      }
    } finally {
      setPushing(false);
    }
  }

  async function handleBranchPush() {
    if (!branchForm || !branchForm.name.trim() || !commitMsg.trim()) return;
    setPushing(true);
    setError(null);
    try {
      await onBeforePush?.();
      const result = await api.github.push(projectId, commitMsg.trim(), {
        newBranch: branchForm.name.trim(),
        openPullRequest: branchForm.openPr,
      });
      setCommitMsg("");
      setBranchForm(null);
      setPushResult(result);
      await loadStatus();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPushing(false);
    }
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
            {pullConfirm.kind === "files" && pullConfirm.preview.unpushed.length > 0 ? (
              <>
                <Notice tone="warning">
                  {pullConfirm.preview.unpushed.length} file
                  {pullConfirm.preview.unpushed.length === 1 ? " has" : "s have"} changes that are
                  not on GitHub. Pulling replaces them with the GitHub version.
                </Notice>
                <ul className="space-y-0.5 text-xs text-ink">
                  {pullConfirm.preview.unpushed.map((f) => (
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
              <button
                onClick={confirmPull}
                disabled={syncing}
                className={buttonClasses({ variant: "primary" })}
              >
                Pull and replace
              </button>
              <button
                onClick={() => setPullConfirm(null)}
                disabled={syncing}
                className={buttonClasses({ variant: "secondary" })}
              >
                Cancel
              </button>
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
              <button
                onClick={handleBranchPush}
                disabled={syncing || !branchForm.name.trim()}
                className={buttonClasses({ variant: "primary" })}
              >
                Push to new branch
              </button>
              <button
                onClick={startPull}
                disabled={syncing}
                className={buttonClasses({ variant: "secondary" })}
              >
                Pull first
              </button>
              <button
                onClick={() => setBranchForm(null)}
                disabled={syncing}
                className={buttonClasses({ variant: "secondary" })}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {status && !status.linked ? (
          <div className="space-y-3">
            <p className="text-sm text-muted">Link to a GitHub repository</p>
            <select
              value={selectedRepo}
              onChange={(e) => setSelectedRepo(e.target.value)}
              className="w-full rounded border border-control bg-raised px-2 py-1.5 text-sm text-ink"
            >
              <option value="">Select a repo…</option>
              {repos.map((r) => (
                <option key={r.fullName} value={r.fullName}>
                  {r.fullName}
                </option>
              ))}
            </select>
            <button
              onClick={handleLink}
              disabled={!selectedRepo || syncing}
              className={cx(buttonClasses({ variant: "primary" }), "w-full")}
            >
              {syncing ? "Linking…" : "Link & Pull"}
            </button>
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
                <button
                  onClick={() => { setError(null); loadStatus(); }}
                  disabled={loading}
                  className={cx(buttonClasses({ variant: "secondary" }), "w-full")}
                >
                  {loading ? "Checking…" : "Retry"}
                </button>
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
                  <button
                    onClick={startPull}
                    disabled={syncing}
                    className={cx(buttonClasses({ variant: "secondary" }), "w-full")}
                  >
                    {pulling ? "Pulling…" : "Pull"}
                  </button>

                  <div className="space-y-2">
                    <input
                      type="text"
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="Commit message…"
                      className="w-full rounded border border-control bg-raised px-2 py-1.5 text-sm text-ink placeholder:text-subtle focus:border-ink"
                      onKeyDown={(e) => e.key === "Enter" && handlePush()}
                    />
                    <button
                      onClick={handlePush}
                      disabled={syncing || !commitMsg.trim()}
                      className={cx(buttonClasses({ variant: "primary" }), "w-full")}
                    >
                      {pushing ? "Pushing…" : "Push"}
                    </button>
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
