import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { api, type GithubImport, type LatexImport, type ProjectWithRole } from "@/lib/api";
import { formatServerDate, parseServerDate } from "@/lib/dates";
import { useProjectStore } from "@/stores/projectStore";
import { useAuthStore } from "@/stores/authStore";
import { invalidateTemplates } from "@/hooks/useTemplates";
import { AccountSettings } from "@/components/Auth/AccountSettings";
import { ImportGitHubDialog } from "@/components/GitHub/ImportGitHubDialog";
import { PublicNav, SkipLink } from "@/components/Templates/PublicNav";
import { ActionErrorNotice } from "@/components/Templates/ActionErrorNotice";
import { GuestBar } from "@/components/Layout/GuestBar";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { Notice, NoticeButton } from "@/components/ui/Notice";
import { cx } from "@/components/ui/cx";

interface Props {
  onOpenProject: (id: string) => void;
}

const DEFAULT_NAME = "Untitled document";
const SKELETON_ROWS = 4;
/** How often the page asks whether a running import is done. */
const IMPORT_POLL_MS = 1500;

/** A row of the project list, as the store holds it. */
type ListedProject = ProjectWithRole;

const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  write: "Can edit",
  read: "Can view",
};

// More than a guest can own; anything outside 1..MAX_CLAIMED is ignored.
const MAX_CLAIMED = 1000;

/** Documents moved in from a guest session at sign-in (`claimed=<n>`), or 0. */
function readClaimedCount(): number {
  const match = /(?:^|;\s*)claimed=(\d{1,4})(?:;|$)/.exec(document.cookie);
  const count = match ? Number(match[1]) : 0;
  return count >= 1 && count <= MAX_CLAIMED ? count : 0;
}

function clearClaimedCookie(): void {
  document.cookie = "claimed=; Max-Age=0; Path=/; SameSite=Lax";
}

/** Newest first; rows with no readable date go last. */
function byUpdatedDesc(a: ListedProject, b: ListedProject): number {
  const at = parseServerDate(a.updatedAt)?.getTime() ?? 0;
  const bt = parseServerDate(b.updatedAt)?.getTime() ?? 0;
  return bt - at;
}

function Section({ title, children }: { title?: string; children: ReactNode }) {
  const headingId = useId();
  return (
    <section aria-labelledby={title ? headingId : undefined} className="mt-10 first:mt-0">
      {title && (
        <h2 id={headingId} className="mb-3 text-base font-semibold text-ink">
          {title}
        </h2>
      )}
      <ul className="divide-y divide-hairline overflow-hidden rounded-card border border-hairline bg-surface">
        {children}
      </ul>
    </section>
  );
}

interface RowProps {
  project: ListedProject;
  meta: (string | null | undefined | false)[];
  badge?: string;
  trailing?: ReactNode;
}

/** One document: its name and details link to the editor. */
function DocumentRow({ project, meta, badge, trailing }: RowProps) {
  const details = meta.filter(Boolean).join(" · ");
  return (
    <li className="flex items-center gap-2 pr-2 hover:bg-ink/[.03] sm:pr-3">
      <Link
        to={`/p/${project.id}`}
        className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-control py-3 pl-4 -outline-offset-2"
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 font-medium break-words text-ink">{project.name}</span>
          {badge && (
            <span className="shrink-0 rounded-control border border-hairline px-1.5 text-[12px] leading-5 text-muted">
              {badge}
            </span>
          )}
        </span>
        {details && <span className="text-[13px] break-words text-subtle">{details}</span>}
      </Link>
      {trailing}
    </li>
  );
}

/** An import from GitHub that runs or failed. */
function ImportRow({ item, onDismiss }: { item: GithubImport; onDismiss: () => void }) {
  return (
    <li role="status" className="flex items-center gap-2 pr-2 sm:pr-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-3 pl-4">
        <span className="font-medium break-words text-muted">{item.name}</span>
        <span className={cx("text-[13px] break-words", item.error ? "text-danger" : "text-subtle")}>
          {item.error ? `Import of ${item.repo} failed: ${item.error}` : `Importing from ${item.repo}…`}
        </span>
      </div>
      {item.error && (
        <Button variant="ghost" aria-label={`Dismiss the failed import of ${item.name}`} onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </li>
  );
}

function SkeletonRows() {
  return (
    <>
      <p role="status" className="sr-only">
        Loading documents…
      </p>
      <ul
        aria-hidden="true"
        className="divide-y divide-hairline overflow-hidden rounded-card border border-hairline bg-surface"
      >
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <li key={i} className="flex flex-col gap-2 px-4 py-3.5">
            <div className="h-4 w-1/3 rounded-control bg-ink/[.07]" />
            <div className="h-3 w-1/2 rounded-control bg-ink/[.05]" />
          </li>
        ))}
      </ul>
    </>
  );
}

interface SwitchProps {
  projectName: string;
  on: boolean;
  saving: boolean;
  onToggle: () => void;
}

/** "Shown in gallery" switch for a template project. */
function GallerySwitch({ projectName, on, saving, onToggle }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={`Shown in gallery: ${projectName}`}
      aria-busy={saving || undefined}
      aria-disabled={saving || undefined}
      onClick={saving ? undefined : onToggle}
      className={cx(
        "inline-flex h-11 shrink-0 items-center gap-2.5 rounded-control px-2 text-[13px] text-muted hover:text-ink",
        saving && "cursor-progress opacity-70",
      )}
    >
      <span>Shown in gallery</span>
      <span
        aria-hidden="true"
        className={cx(
          "inline-flex h-5 w-9 items-center rounded-full border",
          on ? "border-ink bg-ink" : "border-control bg-surface",
        )}
      >
        <span
          className={cx(
            "size-3.5 rounded-full transition-transform duration-150 ease-ui",
            on ? "translate-x-[17px] bg-on-ink" : "translate-x-[2px] bg-control",
          )}
        />
      </span>
    </button>
  );
}

/**
 * `/` with a session: "Your documents", a create form, and for a template owner the switches
 * that show or hide each template in the gallery.
 */
export function ProjectList({ onOpenProject }: Props) {
  const user = useAuthStore((s) => s.user);
  const {
    ownedProjects,
    collabProjects,
    loadingList,
    listError,
    loadProjects,
    createProject,
    deleteProject,
  } = useProjectStore();
  const isGuest = !!user?.isGuest;

  const [loaded, setLoaded] = useState(false);
  const [claimedCount] = useState(readClaimedCount);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [importError, setImportError] = useState<unknown>(null);
  const [importing, setImporting] = useState<"zip" | "latex" | null>(null);
  /** A LaTeX import with something to tell before the document opens. */
  const [converted, setConverted] = useState<LatexImport | null>(null);
  const [githubImports, setGithubImports] = useState<GithubImport[]>([]);
  /** The import started here last: its document opens when it is done. */
  const opensWhenDone = useRef<string | null>(null);
  const reportId = useId();
  const mounted = useRef(false);
  const zipInput = useRef<HTMLInputElement>(null);
  const latexInput = useRef<HTMLInputElement>(null);

  // Always load afresh: after sign-in the list holds claimed guest documents.
  useEffect(() => {
    let active = true;
    mounted.current = true;
    void loadProjects().then(() => {
      if (active) setLoaded(true);
    });
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [loadProjects]);

  const canImport = !isGuest && !!user?.hasGithub;
  useEffect(() => {
    if (canImport) api.github.imports().then((now) => setGithubImports((all) => (all.length ? all : now)), () => {});
  }, [canImport]);

  // While an import runs, ask again. One that is gone from the list is done.
  useEffect(() => {
    const running = githubImports.filter((i) => !i.error);
    if (running.length === 0) return;
    let active = true;
    const timer = setTimeout(async () => {
      const now = await api.github.imports().catch(() => githubImports);
      if (!active) return;
      const done = running.filter((i) => !now.some((n) => n.id === i.id));
      if (done.length > 0) await loadProjects();
      if (!active) return;
      setGithubImports([...now]);
      const id = done.find((i) => i.id === opensWhenDone.current)?.id;
      // It isn't there when the import failed and was dismissed in another tab.
      if (id && useProjectStore.getState().ownedProjects.some((p) => p.id === id)) onOpenProject(id);
    }, IMPORT_POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [githubImports, loadProjects, onOpenProject]);

  // Show the "added to your account" notice once.
  useEffect(() => {
    if (claimedCount > 0) clearClaimedCookie();
  }, [claimedCount]);

  const templateRows = useMemo(
    () => ownedProjects.filter((p) => p.templateSlug).sort(byUpdatedDesc),
    [ownedProjects],
  );
  const ownedRows = useMemo(
    () => ownedProjects.filter((p) => !p.templateSlug).sort(byUpdatedDesc),
    [ownedProjects],
  );
  const sharedRows = useMemo(() => [...collabProjects].sort(byUpdatedDesc), [collabProjects]);

  // The server names the template; nothing is shown once it is gone.
  const fromTemplate = (p: ListedProject) =>
    p.copiedFromTemplateName && `From template: ${p.copiedFromTemplateName}`;
  const lastUpdated = (p: ListedProject) => {
    const date = formatServerDate(p.updatedAt);
    // No-break spaces keep "4 Dec 2026" on one line.
    return date && `Last updated ${date.replace(/ /g, "\u00a0")}`;
  };

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      const project = await createProject(newName.trim() || DEFAULT_NAME);
      setNewName("");
      onOpenProject(project.id);
    } catch (err) {
      setCreateError(err);
    } finally {
      setCreating(false);
    }
  };

  /** One import at a time. */
  const pickFile = (input: HTMLInputElement | null) => {
    if (!importing) input?.click();
  };

  const handleFilePicked = async (kind: "zip" | "latex", event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset so the same file can be picked twice.
    event.target.value = "";
    if (!file) return;
    setImporting(kind);
    setImportError(null);
    setConverted(null);
    const name = newName.trim() || undefined;
    try {
      const latex = kind === "latex" ? await api.projects.importLatex(file, name) : null;
      const project = latex ?? (await api.projects.importZip(file, name));
      setNewName("");
      const listed = loadProjects();
      if (latex?.report.length) {
        // The first document moves this form, so the report waits for the list.
        await listed;
        setConverted(latex);
      } else if (mounted.current) onOpenProject(project.id);
    } catch (err) {
      setImportError(err);
    } finally {
      setImporting(null);
    }
  };

  const handleDelete = async (p: ListedProject) => {
    // Replaced by an in-app dialog in a later task.
    if (!confirm(`Delete “${p.name}”? This cannot be undone.`)) return;
    setRowError(null);
    try {
      await deleteProject(p.id);
      setConverted((c) => (c?.id === p.id ? null : c));
    } catch {
      setRowError(`Could not delete “${p.name}”. Try again.`);
    }
  };

  const handleDismissImport = async (id: string) => {
    setRowError(null);
    try {
      await api.github.dismissImport(id);
      setGithubImports((all) => all.filter((i) => i.id !== id));
    } catch {
      setRowError("Could not dismiss the failed import. Try again.");
    }
  };

  const toggleGallery = async (p: ListedProject) => {
    setSavingId(p.id);
    setRowError(null);
    try {
      await api.projects.update(p.id, { isTemplate: !p.isTemplate });
      invalidateTemplates();
      await loadProjects();
    } catch {
      setRowError(`Could not change whether “${p.name}” is shown in the gallery. Try again.`);
    } finally {
      setSavingId(null);
    }
  };

  const hasOwn = ownedRows.length > 0 || githubImports.length > 0;
  const hasDocuments = hasOwn || sharedRows.length > 0;
  const empty = loaded && !listError && !hasDocuments;
  const multipleSections = [ownedRows, sharedRows, templateRows].filter((l) => l.length > 0).length > 1;

  const createForm = (
    <div className={empty ? "mt-10" : "mt-8"}>
      <form noValidate onSubmit={handleCreate} className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <Field
          label="New document"
          placeholder={DEFAULT_NAME}
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          wrapperClassName="sm:min-w-60 sm:flex-1"
        />
        <Button
          type="submit"
          variant={empty ? "secondary" : "primary"}
          size="lg"
          loading={creating}
          className="sm:h-12"
        >
          New document
        </Button>
        <Button
          variant="secondary"
          size="lg"
          className="sm:h-12"
          loading={importing === "zip"}
          onClick={() => pickFile(zipInput.current)}
        >
          Import .zip
        </Button>
        <Button
          variant="secondary"
          size="lg"
          className="sm:h-12"
          loading={importing === "latex"}
          title="A .tex file, or a .zip of a LaTeX project"
          onClick={() => pickFile(latexInput.current)}
        >
          Import LaTeX
        </Button>
        <input
          ref={zipInput}
          type="file"
          accept=".zip,application/zip"
          aria-label="Zip file"
          hidden
          onChange={(e) => void handleFilePicked("zip", e)}
        />
        <input
          ref={latexInput}
          type="file"
          accept=".tex,.zip,application/zip"
          aria-label="LaTeX file"
          hidden
          onChange={(e) => void handleFilePicked("latex", e)}
        />
        {canImport && (
          <Button variant="secondary" size="lg" className="sm:h-12" onClick={() => setShowImport(true)}>
            Import from GitHub
          </Button>
        )}
      </form>
      {createError !== null && (
        <div className="mt-3">
          <ActionErrorNotice error={createError} fallback="Could not create the document. Try again." />
        </div>
      )}
      {importError !== null && (
        <div className="mt-3">
          <ActionErrorNotice error={importError} fallback="Could not import the file. Try again." />
        </div>
      )}
      {converted && (
        // Takes the focus rather than being announced, since the list can be long.
        <Notice tone="warning" className="mt-3 break-words" role="group" aria-live="off" aria-labelledby={reportId}>
          <p id={reportId}>
            “{converted.name}” was imported. This is what could not be converted or was changed, and what else is in
            the project. The list is also in the document’s files, as import-report.md.
          </p>
          <NoticeButton autoFocus onClick={() => onOpenProject(converted.id)}>
            Open document
          </NoticeButton>
          <ul tabIndex={0} aria-labelledby={reportId} className="mt-2 max-h-60 list-disc space-y-1 overflow-y-auto pl-4">
            {converted.report.map((line) => (
              <li key={line}>{line.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</li>
            ))}
          </ul>
        </Notice>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-ground text-ink">
      <SkipLink />
      <PublicNav current="documents" onOpenSettings={isGuest ? undefined : () => setShowSettings(true)} />
      {isGuest && <GuestBar />}

      <main id="main" tabIndex={-1} className="mx-auto max-w-[1120px] px-4 pt-10 pb-16 outline-none sm:px-6 sm:pt-14">
        <div className="max-w-3xl">
          <div className="flex min-h-11 flex-wrap items-end justify-between gap-4">
            <h1 className="font-serif text-[30px] leading-[1.15] font-semibold tracking-[-0.015em] sm:text-[34px]">
              Your documents
            </h1>
            {loaded && !empty && (
              <ButtonLink to="/templates" variant="secondary" size="lg">
                Browse templates
              </ButtonLink>
            )}
          </div>

          {claimedCount > 0 && (
            <Notice tone="success" className="mt-6">
              {claimedCount === 1
                ? "1 document from this browser was added to your account."
                : `${claimedCount} documents from this browser were added to your account.`}
            </Notice>
          )}

          {/* Only once loaded, so the form never moves or changes emphasis. */}
          {loaded && !empty && createForm}

          <div className="mt-10">
            {!loaded ? (
              <SkeletonRows />
            ) : listError ? (
              <div className="flex flex-col items-start gap-3">
                <Notice tone="danger">
                  Your documents could not be loaded. Check your connection and try again.
                </Notice>
                <Button size="lg" loading={loadingList} onClick={() => void loadProjects()}>
                  Retry
                </Button>
              </div>
            ) : (
              <>
                {rowError && (
                  <Notice tone="danger" className="mb-4">
                    {rowError}
                  </Notice>
                )}

                {empty && (
                  <div className="rounded-card border border-hairline bg-surface px-6 py-10">
                    <h2 className="font-serif text-[26px] leading-tight font-semibold tracking-[-0.01em]">
                      Nothing here yet
                    </h2>
                    <p className="mt-2 max-w-[48ch] text-muted">
                      Start from a ready-made template, or create a blank document below.
                    </p>
                    <ButtonLink to="/templates" variant="primary" size="lg" className="mt-6">
                      Browse templates
                    </ButtonLink>
                  </div>
                )}
                {empty && createForm}

                {hasOwn && (
                  <Section title={multipleSections ? "Your projects" : undefined}>
                    {githubImports.map((i) => (
                      <ImportRow key={i.id} item={i} onDismiss={() => void handleDismissImport(i.id)} />
                    ))}
                    {ownedRows.map((p) => (
                      <DocumentRow
                        key={p.id}
                        project={p}
                        meta={[fromTemplate(p), lastUpdated(p), p.githubRepoFullName]}
                        trailing={
                          <button
                            type="button"
                            aria-label={`Delete ${p.name}`}
                            onClick={() => void handleDelete(p)}
                            className="inline-flex h-9 shrink-0 items-center rounded-control px-2 text-[13px] text-subtle hover:text-danger hover:underline pointer-coarse:h-11"
                          >
                            Delete
                          </button>
                        }
                      />
                    ))}
                  </Section>
                )}

                {sharedRows.length > 0 && (
                  <Section title="Shared with you">
                    {sharedRows.map((p) => (
                      <DocumentRow
                        key={p.id}
                        project={p}
                        meta={[ROLE_LABELS[p.role] ?? p.role, fromTemplate(p), lastUpdated(p)]}
                      />
                    ))}
                  </Section>
                )}

                {templateRows.length > 0 && (
                  <Section title="Public templates">
                    {templateRows.map((p) => (
                      <DocumentRow
                        key={p.id}
                        project={p}
                        badge="Public template"
                        meta={[lastUpdated(p)]}
                        trailing={
                          <GallerySwitch
                            projectName={p.name}
                            on={p.isTemplate}
                            saving={savingId === p.id}
                            onToggle={() => void toggleGallery(p)}
                          />
                        }
                      />
                    ))}
                  </Section>
                )}
              </>
            )}
          </div>
        </div>
      </main>

      {showSettings && user && !isGuest && (
        <AccountSettings user={user} onClose={() => setShowSettings(false)} />
      )}

      {showImport && canImport && (
        <ImportGitHubDialog
          onClose={() => setShowImport(false)}
          onStarted={(started) => {
            setShowImport(false);
            opensWhenDone.current = started.id;
            // It takes the place of a failed import of the same repository, on the server as well.
            setGithubImports((all) => [started, ...all.filter((i) => !i.error || i.repo !== started.repo)]);
          }}
        />
      )}
    </div>
  );
}
