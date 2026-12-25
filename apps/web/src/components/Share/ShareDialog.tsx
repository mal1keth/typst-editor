import { useState, useEffect, type ButtonHTMLAttributes } from "react";
import { api, type ApiError, type Collaborator, type PdfLink, type ShareLink } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";

interface Props {
  projectId: string;
  /** The document as it is now, compiled in this browser. */
  makePdf: () => Promise<Blob>;
  onClose: () => void;
}

/** The server's limit on a request body. */
const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** A row's small text button. */
function RowButton({ tone, ...props }: { tone: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button className={`rounded px-2 py-1 text-xs ${tone} hover:bg-ink/[.06]`} {...props} />;
}

export function ShareDialog({ projectId, makePdf, onClose }: Props) {
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [permission, setPermission] = useState<"read" | "write">("read");
  const [creating, setCreating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // null: not loaded, or the server has no such route (section hidden)
  const [people, setPeople] = useState<Collaborator[] | null>(null);
  // null: no link yet; undefined: not loaded, or not ours to manage (section hidden)
  const [pdfLink, setPdfLink] = useState<PdfLink | null>();
  const [pdfBusy, setPdfBusy] = useState(false);
  // The id of the link or person whose removal waits for a yes
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadLinks();
    loadPeople();
    loadPdfLink();
  }, [projectId]);

  async function loadPeople() {
    try {
      setPeople(await api.collaborators.list(projectId));
    } catch {
      setPeople(null);
    }
  }

  async function loadPdfLink() {
    try {
      setPdfLink(await api.pdfLink.get(projectId));
    } catch (e) {
      // 403: not ours to manage; 404: a server without the route
      if ([403, 404].includes((e as ApiError).status)) setPdfLink(undefined);
      else setError("Could not load the PDF link.");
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
    setError(null);
    try {
      await api.shares.create(projectId, permission);
      await loadLinks();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the link.");
    } finally {
      setCreating(false);
    }
  }

  async function changePdf(action: () => Promise<PdfLink | null>, failure: string) {
    setConfirming(null);
    setError(null);
    setPdfBusy(true);
    try {
      setPdfLink(await action());
    } catch (e) {
      await loadPdfLink();
      setError(e instanceof Error ? e.message : failure);
    } finally {
      setPdfBusy(false);
    }
  }

  const handlePublishPdf = () =>
    changePdf(async () => {
      const pdf = await makePdf();
      if (pdf.size > MAX_PDF_BYTES) throw new Error("This PDF is over 10 MB, too large for a link.");
      return api.pdfLink.store(projectId, pdfLink ? "PUT" : "POST", pdf);
    }, "Could not make the PDF.");

  const handleRemovePdf = () =>
    changePdf(() => api.pdfLink.remove(projectId).then(() => null), "Could not remove the PDF link.");

  async function revokeAccess(action: () => Promise<unknown>, failure: string) {
    setConfirming(null);
    setError(null);
    try {
      await action();
      await Promise.all([loadLinks(), loadPeople()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : failure);
    }
  }

  const handleRevoke = (shareId: string) =>
    revokeAccess(() => api.shares.revoke(projectId, shareId), "Could not revoke the link.");

  const handleRemove = (userId: string, revokeLinkId?: string | null) =>
    revokeAccess(async () => {
      await api.collaborators.remove(projectId, userId);
      if (revokeLinkId) await api.shares.revoke(projectId, revokeLinkId);
    }, "Could not remove this person.");

  const activeLink = (p: Collaborator) =>
    !!p.addedViaShareLink && links.some((l) => l.id === p.addedViaShareLink);
  const othersVia = (p: Collaborator) =>
    (people ?? []).filter(
      (o) => o.userId !== p.userId && o.addedViaShareLink === p.addedViaShareLink,
    ).length;

  function copyLink(path: string, id: string) {
    navigator.clipboard.writeText(`${window.location.origin}${path}`);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-lg border border-hairline bg-surface p-6">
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
          <Button variant="primary" onClick={handleCreate} disabled={creating}>
            Generate Link
          </Button>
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
                    className={`rounded px-1.5 py-0.5 text-xs bg-well ${
                      link.permission === "write" ? "text-warning" : "text-muted"
                    }`}
                  >
                    {link.permission}
                  </span>
                  <span className="ml-2 text-xs text-muted">
                    Used {link.useCount}x
                  </span>
                </div>
                <div className="flex gap-1">
                  <RowButton tone="text-accent" onClick={() => copyLink(`/s/${link.token}`, link.id)}>
                    {copiedId === link.id ? "Copied!" : "Copy"}
                  </RowButton>
                  {confirming === link.id ? (
                    <>
                      <span className="self-center text-xs text-muted">
                        People who joined through this link lose access.
                      </span>
                      <RowButton tone="text-danger" onClick={() => handleRevoke(link.id)}>
                        Confirm revoke
                      </RowButton>
                      <RowButton tone="text-muted" onClick={() => setConfirming(null)}>
                        Cancel
                      </RowButton>
                    </>
                  ) : (
                    <RowButton tone="text-danger" onClick={() => setConfirming(link.id)}>
                      Revoke
                    </RowButton>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {pdfLink !== undefined && (
          <div className="mt-4 space-y-2">
            <h3 className="text-xs font-semibold text-muted">Link to the PDF only</h3>
            <p className="text-xs text-muted">
              Anyone with this link sees the PDF and nothing else: no source, files, history or
              people. The file is named after the project. It is a stored copy, which changes only
              when someone presses Update PDF.
            </p>
            {pdfLink ? (
              <div className="rounded border border-hairline p-2">
                <div className="text-xs text-muted">
                  Last updated{" "}
                  {new Date(pdfLink.updatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  <RowButton tone="text-accent" onClick={() => copyLink(`/pdf/${pdfLink.token}`, "pdf")}>
                    {copiedId === "pdf" ? "Copied!" : "Copy PDF link"}
                  </RowButton>
                  <RowButton tone="text-accent" onClick={handlePublishPdf} disabled={pdfBusy}>
                    {pdfBusy ? "Working…" : "Update PDF"}
                  </RowButton>
                  {confirming === "pdf" ? (
                    <>
                      <RowButton tone="text-danger" onClick={handleRemovePdf}>
                        Confirm: stop this link for good
                      </RowButton>
                      <RowButton tone="text-muted" onClick={() => setConfirming(null)}>
                        Cancel
                      </RowButton>
                    </>
                  ) : (
                    <RowButton tone="text-danger" onClick={() => setConfirming("pdf")} disabled={pdfBusy}>
                      Remove PDF link
                    </RowButton>
                  )}
                </div>
              </div>
            ) : (
              <Button onClick={handlePublishPdf} disabled={pdfBusy}>
                {pdfBusy ? "Making the PDF…" : "Create PDF link"}
              </Button>
            )}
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
                    {confirming === p.userId && activeLink(p) && (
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
                  {confirming === p.userId ? (
                    <>
                      {activeLink(p) ? (
                        <>
                          <RowButton tone="text-danger" onClick={() => handleRemove(p.userId)}>
                            Remove
                          </RowButton>
                          <RowButton tone="text-danger" onClick={() => handleRemove(p.userId, p.addedViaShareLink)}>
                            Remove and revoke the link
                          </RowButton>
                        </>
                      ) : (
                        <RowButton tone="text-danger" onClick={() => handleRemove(p.userId)}>
                          Confirm remove
                        </RowButton>
                      )}
                      <RowButton tone="text-muted" onClick={() => setConfirming(null)}>
                        Cancel
                      </RowButton>
                    </>
                  ) : (
                    <RowButton tone="text-danger" onClick={() => setConfirming(p.userId)}>
                      Remove
                    </RowButton>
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
