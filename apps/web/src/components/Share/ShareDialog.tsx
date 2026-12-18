import { useState, useEffect } from "react";
import { api, type Collaborator, type ShareLink } from "@/lib/api";
import { buttonClasses } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";

interface Props {
  projectId: string;
  onClose: () => void;
}

export function ShareDialog({ projectId, onClose }: Props) {
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [permission, setPermission] = useState<"read" | "write">("read");
  const [creating, setCreating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // null: not loaded, or the server has no such route (section hidden)
  const [people, setPeople] = useState<Collaborator[] | null>(null);
  const [confirming, setConfirming] = useState<
    { kind: "link" | "person"; id: string } | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadLinks();
    loadPeople();
  }, [projectId]);

  async function loadPeople() {
    try {
      setPeople(await api.collaborators.list(projectId));
    } catch {
      setPeople(null);
    }
  }

  async function loadLinks() {
    try {
      const data = await api.shares.list(projectId);
      setLinks(data.filter((l) => l.isActive));
    } catch {
      // Not admin, can't list
    }
  }

  async function handleCreate() {
    setCreating(true);
    try {
      await api.shares.create(projectId, permission);
      await loadLinks();
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(shareId: string) {
    setConfirming(null);
    setError(null);
    try {
      await api.shares.revoke(projectId, shareId);
      await Promise.all([loadLinks(), loadPeople()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not revoke the link.");
    }
  }

  async function handleRemove(userId: string, revokeLinkId?: string) {
    setConfirming(null);
    setError(null);
    try {
      await api.collaborators.remove(projectId, userId);
      if (revokeLinkId) await api.shares.revoke(projectId, revokeLinkId);
      await Promise.all([loadPeople(), loadLinks()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove this person.");
    }
  }

  const activeLink = (p: Collaborator) =>
    !!p.addedViaShareLink && links.some((l) => l.id === p.addedViaShareLink);
  const othersVia = (p: Collaborator) =>
    (people ?? []).filter(
      (o) => o.userId !== p.userId && o.addedViaShareLink === p.addedViaShareLink,
    ).length;

  function copyLink(token: string, id: string) {
    const url = `${window.location.origin}/s/${token}`;
    navigator.clipboard.writeText(url);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="w-full max-w-md rounded-lg border border-hairline bg-surface p-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-ink">Share Project</h2>
          <button
            onClick={onClose}
            className="text-muted hover:text-ink"
          >
            x
          </button>
        </div>

        <div className="mb-4 flex gap-2">
          <select
            value={permission}
            onChange={(e) =>
              setPermission(e.target.value as "read" | "write")
            }
            className="rounded border border-control bg-raised px-3 py-2 text-sm text-ink"
          >
            <option value="read">Read only</option>
            <option value="write">Read & Write</option>
          </select>
          <button
            onClick={handleCreate}
            disabled={creating}
            className={buttonClasses({ variant: "primary" })}
          >
            Generate Link
          </button>
        </div>

        {links.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-muted">
              Active links
            </h3>
            {links.map((link) => (
              <div
                key={link.id}
                className="flex items-center justify-between rounded border border-hairline p-2"
              >
                <div className="flex-1 min-w-0">
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs ${
                      link.permission === "write"
                        ? "bg-well text-warning"
                        : "bg-well text-muted"
                    }`}
                  >
                    {link.permission}
                  </span>
                  <span className="ml-2 text-xs text-muted">
                    Used {link.useCount}x
                  </span>
                </div>
                <div className="flex gap-1">
                  <button
                    onClick={() => copyLink(link.token, link.id)}
                    className="rounded px-2 py-1 text-xs text-accent hover:bg-ink/[.06]"
                  >
                    {copiedId === link.id ? "Copied!" : "Copy"}
                  </button>
                  {confirming?.kind === "link" && confirming.id === link.id ? (
                    <>
                      <span className="self-center text-xs text-muted">
                        People who joined through this link lose access.
                      </span>
                      <button
                        onClick={() => handleRevoke(link.id)}
                        className="rounded px-2 py-1 text-xs text-danger hover:bg-ink/[.06]"
                      >
                        Confirm revoke
                      </button>
                      <button
                        onClick={() => setConfirming(null)}
                        className="rounded px-2 py-1 text-xs text-muted hover:bg-ink/[.06]"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setConfirming({ kind: "link", id: link.id })}
                      className="rounded px-2 py-1 text-xs text-danger hover:bg-ink/[.06]"
                    >
                      Revoke
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="mt-3">
            <Notice tone="danger">{error}</Notice>
          </div>
        )}

        {people && (
          <div className="mt-4 space-y-2">
            <h3 className="text-xs font-semibold text-muted">
              People with access
            </h3>
            {people.length === 0 && (
              <p className="text-xs text-muted">Only you have access.</p>
            )}
            {people.map((p) => (
              <div
                key={p.userId}
                className="flex items-center justify-between gap-2 rounded border border-hairline p-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {p.avatarUrl ? (
                    <img
                      src={p.avatarUrl}
                      alt=""
                      className="h-6 w-6 rounded-full"
                    />
                  ) : (
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-well text-xs text-muted">
                      {(p.displayName.trim()[0] ?? "?").toUpperCase()}
                    </span>
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-sm text-ink">
                      {p.displayName}
                      {p.githubLogin && (
                        <span className="ml-1 text-xs text-muted">
                          @{p.githubLogin}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted">
                      {p.permission}
                      {p.addedViaShareLink && " · Joined through a link"}
                    </div>
                    {confirming?.kind === "person" &&
                      confirming.id === p.userId &&
                      activeLink(p) && (
                        <div className="mt-1 text-xs text-muted">
                          They joined through a link that is still active: anyone with it can
                          still open the project. Revoke the link to stop that.
                          {othersVia(p) > 0 &&
                            ` Revoking it also removes ${othersVia(p)} other ${
                              othersVia(p) === 1 ? "person" : "people"
                            } who joined through it.`}
                        </div>
                      )}
                  </div>
                </div>
                <div className="flex gap-1">
                  {confirming?.kind === "person" && confirming.id === p.userId ? (
                    <>
                      {activeLink(p) ? (
                        <>
                          <button
                            onClick={() => handleRemove(p.userId)}
                            className="rounded px-2 py-1 text-xs text-danger hover:bg-ink/[.06]"
                          >
                            Remove
                          </button>
                          <button
                            onClick={() => handleRemove(p.userId, p.addedViaShareLink ?? undefined)}
                            className="rounded px-2 py-1 text-xs text-danger hover:bg-ink/[.06]"
                          >
                            Remove and revoke the link
                          </button>
                        </>
                      ) : (
                        <button
                          onClick={() => handleRemove(p.userId)}
                          className="rounded px-2 py-1 text-xs text-danger hover:bg-ink/[.06]"
                        >
                          Confirm remove
                        </button>
                      )}
                      <button
                        onClick={() => setConfirming(null)}
                        className="rounded px-2 py-1 text-xs text-muted hover:bg-ink/[.06]"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setConfirming({ kind: "person", id: p.userId })}
                      className="rounded px-2 py-1 text-xs text-danger hover:bg-ink/[.06]"
                    >
                      Remove
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
