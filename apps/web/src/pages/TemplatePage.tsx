import { useLayoutEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { api, ApiError, type TemplateSummary } from "@/lib/api";
import { categoryLabel, formatUpdated, templateNote } from "@/lib/templates";
import { useAuthStore } from "@/stores/authStore";
import { useProjectStore } from "@/stores/projectStore";
import { useTemplates } from "@/hooks/useTemplates";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout, type EditorHeaderTools } from "@/components/Layout/EditorLayout";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { PublicNav, SkipLink } from "@/components/Templates/PublicNav";
import { ActionErrorNotice, TemplateGoneNotice } from "@/components/Templates/ActionErrorNotice";
import { ErrorsButton } from "@/components/Layout/ErrorsButton";
import { FilePaneToggle } from "@/components/Layout/FilePaneToggle";

/** Gallery-style page for when the template list cannot show this one. */
function TemplateUnavailable({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-ground text-ink">
      <SkipLink />
      <PublicNav />
      <main id="main" tabIndex={-1} className="mx-auto max-w-[1120px] px-4 pt-12 pb-16 outline-none sm:px-6 sm:pt-16">
        {children}
      </main>
    </div>
  );
}

interface HeaderProps {
  template: TemplateSummary | undefined;
  tools: EditorHeaderTools;
  copying: boolean;
  copyError: unknown;
  onUse: () => void;
}

/** Nav plus the title strip with the page's two actions. */
function TemplateHeader({ template, tools, copying, copyError, onUse }: HeaderProps) {
  const updated = template ? formatUpdated(template.updated) : null;
  const note = template ? templateNote(template.category) : null;

  return (
    <>
      <SkipLink />
      <PublicNav wide />
      <div className="shrink-0 border-b border-hairline bg-ground">
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 px-4 py-4 sm:px-6">
          <div className="flex min-w-0 items-start gap-3">
            {/* Centred on the first line; the icon, not the button, lines up with the edge. */}
            <FilePaneToggle
              collapsed={tools.filePaneCollapsed}
              onToggle={tools.toggleFilePane}
              className="-mt-1.5 -ml-2"
            />
            <div className="min-w-0">
              {template ? (
                <>
                  <Link
                    to={`/templates/${template.category}`}
                    className="rounded-control text-[13px] text-subtle hover:text-ink hover:underline"
                  >
                    {categoryLabel(template.category)} templates
                  </Link>
                  <h1 className="mt-1 font-serif text-[26px] leading-tight font-semibold tracking-[-0.01em]">
                    {template.name}
                  </h1>
                </>
              ) : (
                <h1 className="mt-6 h-8">
                  <span className="sr-only">Loading template…</span>
                  <span aria-hidden="true" className="block h-6 w-56 rounded-control bg-ink/[.07]" />
                </h1>
              )}
              <div className="mt-1 min-h-5 text-[13px] leading-5 text-subtle">
                {updated && <p>Last updated {updated}</p>}
                {note && <p className="max-w-[70ch] text-muted">{note}</p>}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {/* Stays while its panel is open, so focus is not lost when the count drops to 0. */}
            {(tools.errorCount > 0 || tools.showingErrors) && (
              <ErrorsButton
                size="lg"
                count={tools.errorCount}
                showing={tools.showingErrors}
                onToggle={tools.toggleErrors}
              />
            )}
            <Button
              size="lg"
              onClick={tools.exportPdf}
              loading={tools.exportingPdf}
              disabled={!tools.canExport}
            >
              Download PDF
            </Button>
            <Button size="lg" variant="primary" loading={copying} onClick={onUse} disabled={!template}>
              Use this template
            </Button>
          </div>
        </div>
        {copyError !== null && (
          <div className="max-w-xl px-4 pb-4 sm:px-6">
            <ActionErrorNotice
              error={copyError}
              template
              fallback="Could not copy the template. Try again."
            />
          </div>
        )}
      </div>
    </>
  );
}

/** `/templates/<slug>`: the template read-only, preview first, ready to copy. */
export function TemplatePage({ slug }: { slug: string }) {
  const navigate = useNavigate();
  const setUser = useAuthStore((s) => s.setUser);
  const recheckAuth = useAuthStore((s) => s.recheckAuth);
  const list = useTemplates();
  const template = list.templates?.find((t) => t.slug === slug);
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState<unknown>(null);
  // Remounts the editor (and so reloads the template) on Retry.
  const [loadAttempt, setLoadAttempt] = useState(0);
  const loadError = useProjectStore((s) => s.loadError);

  // A failure left over from an earlier page must not show here; clear it
  // before paint, ahead of the editor's own load.
  useLayoutEffect(() => {
    useProjectStore.setState({ loadError: null });
  }, []);

  useDocumentTitle(template ? `${template.name} template · Typst Editor` : "Typst Editor");

  const copyTemplate = async () => {
    setCopying(true);
    setCopyError(null);
    let projectId: string;
    try {
      projectId = (await api.templates.copy(slug)).projectId;
    } catch (err) {
      setCopyError(err);
      setCopying(false);
      return;
    }
    // The copy may have started a guest session: load it before the editor.
    // The copy exists either way, so open it even if this fails, and never
    // copy twice for one click.
    try {
      setUser(await api.auth.me());
    } catch {
      // Ask again in the background; the editor page waits for the answer.
      void recheckAuth();
    }
    navigate(`/p/${projectId}`);
  };

  if (list.status === "error") {
    return (
      <TemplateUnavailable>
        <div className="flex max-w-md flex-col items-start gap-3">
          <h1 className="font-serif text-[34px] leading-tight font-semibold">Template</h1>
          <Notice tone="danger">This template could not be loaded. Check your connection and try again.</Notice>
          <Button size="lg" onClick={list.retry}>
            Retry
          </Button>
        </div>
      </TemplateUnavailable>
    );
  }

  if (loadError !== null) {
    const gone = loadError instanceof ApiError && loadError.status === 404;
    return (
      <TemplateUnavailable>
        <div className="flex max-w-md flex-col items-start gap-4">
          <h1 className="font-serif text-[34px] leading-tight font-semibold">
            {template?.name ?? "Template"}
          </h1>
          {gone ? (
            <TemplateGoneNotice />
          ) : (
            <>
              <Notice tone="danger">This template could not be loaded. Check your connection and try again.</Notice>
              <Button
                size="lg"
                onClick={() => {
                  useProjectStore.setState({ loadError: null });
                  setLoadAttempt((n) => n + 1);
                }}
              >
                Retry
              </Button>
            </>
          )}
        </div>
      </TemplateUnavailable>
    );
  }

  if (list.status === "ready" && !template) {
    return (
      <TemplateUnavailable>
        <div className="flex max-w-md flex-col items-start gap-4">
          <h1 className="font-serif text-[34px] leading-tight font-semibold">Template not found</h1>
          <Notice tone="warning">This template is no longer available.</Notice>
          <ButtonLink to="/templates" size="lg">
            Browse templates
          </ButtonLink>
        </div>
      </TemplateUnavailable>
    );
  }

  return (
    <EditorLayout
      key={loadAttempt}
      // The template's project id is not known up front; in template mode
      // projectId is only a key and every read goes through templateSlug.
      projectId={slug}
      templateSlug={slug}
      layout="template"
      header={(tools) => (
        <TemplateHeader
          template={template}
          tools={tools}
          copying={copying}
          copyError={copyError}
          onUse={copyTemplate}
        />
      )}
      onBack={() => navigate("/templates")}
    />
  );
}
