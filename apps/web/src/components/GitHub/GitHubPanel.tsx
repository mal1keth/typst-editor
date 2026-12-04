import { useState, useEffect } from "react";
import { api, type GithubRepo, type GithubStatus } from "@/lib/api";
import { buttonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

interface Props {
  projectId: string;
  onClose: () => void;
  onPullComplete: () => void;
  onBeforePush?: () => Promise<void>;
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
    } catch (e: any) {
      setError(e.message);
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
      await api.github.pull(projectId);
      await loadStatus();
      onPullComplete();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPulling(false);
    }
  }

  async function handlePull() {
    setPulling(true);
    setError(null);
    try {
      await api.github.pull(projectId);
      await loadStatus();
      onPullComplete();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPulling(false);
    }
  }

  async function handlePush() {
    if (!commitMsg.trim()) return;
    setPushing(true);
    setError(null);
    try {
      // Flush the active file's editor content to disk before pushing,
      // so the server reads up-to-date content (auto-save may not have fired yet)
      await onBeforePush?.();
      await api.github.push(projectId, commitMsg.trim());
      setCommitMsg("");
      await loadStatus();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPushing(false);
    }
  }

  async function handleUnlink() {
    if (!confirm("Unlink from GitHub? Local files will be kept.")) return;
    try {
      await api.github.unlink(projectId);
      await loadStatus();
    } catch (e: any) {
      setError(e.message);
    }
  }

  if (loading) {
    return (
      <div className="p-4 text-muted">Loading GitHub status...</div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-surface">
      <div className="flex items-center justify-between border-b border-hairline px-3 py-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted">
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

        {status && !status.linked ? (
          <div className="space-y-3">
            <p className="text-sm text-muted">Link to a GitHub repository</p>
            <select
              value={selectedRepo}
              onChange={(e) => setSelectedRepo(e.target.value)}
              className="w-full rounded border border-control bg-raised px-2 py-1.5 text-sm text-ink"
            >
              <option value="">Select a repo...</option>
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
              {syncing ? "Linking..." : "Link & Pull"}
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
                <div className="rounded border border-warning/30 bg-raised p-2 text-sm text-warning">
                  {status.error}
                </div>
                <button
                  onClick={() => { setError(null); loadStatus(); }}
                  disabled={loading}
                  className="w-full rounded bg-raised py-1.5 text-sm text-ink hover:bg-ink/[.06] disabled:opacity-50"
                >
                  {loading ? "Checking..." : "Retry"}
                </button>
              </>
            ) : (
              <>
                <div className="text-sm">
                  <span className="text-muted">Status: </span>
                  <span
                    className={status.inSync ? "text-success" : "text-yellow-400"}
                  >
                    {status.inSync ? "In sync" : "Out of sync"}
                  </span>
                </div>

                <div className="space-y-2">
                  <button
                    onClick={handlePull}
                    disabled={syncing}
                    className="w-full rounded bg-raised py-1.5 text-sm text-ink hover:bg-ink/[.06] disabled:opacity-50"
                  >
                    {pulling ? "Pulling..." : "Pull"}
                  </button>

                  <div className="space-y-2">
                    <input
                      type="text"
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="Commit message..."
                      className="w-full rounded border border-control bg-raised px-2 py-1.5 text-sm text-ink placeholder:text-subtle focus:border-ink"
                      onKeyDown={(e) => e.key === "Enter" && handlePush()}
                    />
                    <button
                      onClick={handlePush}
                      disabled={syncing || !commitMsg.trim()}
                      className={cx(buttonClasses({ variant: "primary" }), "w-full")}
                    >
                      {pushing ? "Pushing..." : "Push"}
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
