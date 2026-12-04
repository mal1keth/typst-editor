import { useState } from "react";
import { useNavigate } from "react-router";
import { api, type TemplateCategory } from "@/lib/api";
import { categoryLabel, sortTemplates } from "@/lib/templates";
import { useAuthStore } from "@/stores/authStore";
import { useTemplates } from "@/hooks/useTemplates";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { cx } from "@/components/ui/cx";
import { PublicNav, SkipLink } from "@/components/Templates/PublicNav";
import { CategoryTabs } from "@/components/Templates/CategoryTabs";
import { TemplateCard, TemplateCardSkeleton } from "@/components/Templates/TemplateCard";
import { ActionErrorNotice } from "@/components/Templates/ActionErrorNotice";

const SKELETON_COUNT = 8;

const grid = "grid grid-cols-1 gap-x-6 gap-y-12 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4";

/** The public template gallery (`/`, `/templates`, `/templates/<category>`). */
export function GalleryPage({ category = null }: { category?: TemplateCategory | null }) {
  useDocumentTitle(
    category
      ? `${categoryLabel(category)} templates · Typst Editor`
      : "Business document templates for India · Typst Editor",
  );

  const navigate = useNavigate();
  const setUser = useAuthStore((s) => s.setUser);
  const recheckAuth = useAuthStore((s) => s.recheckAuth);
  const list = useTemplates();
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(null);

  const visible = list.templates
    ? sortTemplates(list.templates).filter((t) => !category || t.category === category)
    : [];

  // "Start with a blank document": a guest session if there is none, then a
  // new empty project. The session is refreshed before opening the editor.
  const startBlank = async () => {
    setStarting(true);
    setStartError(null);
    let projectId: string;
    try {
      await api.auth.guest();
      projectId = (await api.projects.create("Untitled document")).id;
    } catch (err) {
      setStartError(err);
      setStarting(false);
      return;
    }
    // The document exists: open it even if the session refresh fails, so a
    // retry never makes a second one.
    try {
      setUser(await api.auth.me());
    } catch {
      // Ask again in the background; the editor page waits for the answer.
      void recheckAuth();
    }
    navigate(`/p/${projectId}`);
  };

  return (
    <div className="min-h-screen bg-ground text-ink">
      <SkipLink />
      <PublicNav />
      <main id="main" tabIndex={-1} className="mx-auto max-w-[1120px] px-4 pt-12 pb-16 outline-none sm:px-6 sm:pt-16">
        <h1 className="max-w-[20ch] font-serif text-[34px] leading-[1.15] font-semibold tracking-[-0.015em] sm:text-[44px]">
          Business documents, ready to edit
        </h1>
        <p className="mt-4 max-w-[60ch] text-lg leading-[1.6] text-muted">
          Invoices, agreements and policies for Indian businesses. Open one, make it yours,
          download the PDF. No account needed.
        </p>
        <div className="mt-4">
          <button
            type="button"
            onClick={starting ? undefined : startBlank}
            aria-disabled={starting || undefined}
            aria-busy={starting || undefined}
            className={cx(
              "-mx-1 rounded-control px-1 py-2 text-base font-medium text-accent underline-offset-4 hover:underline",
              starting && "cursor-progress opacity-70",
            )}
          >
            Start with a blank document
          </button>
          {startError !== null && (
            <div className="mt-2 max-w-md">
              <ActionErrorNotice error={startError} fallback="Could not create the document. Try again." />
            </div>
          )}
        </div>

        <div className="mt-12">
          <CategoryTabs selected={category} />
        </div>

        <div className="mt-8">
          {list.status === "loading" && (
            <>
              <p role="status" className="sr-only">
                Loading templates…
              </p>
              <div className={grid}>
                {Array.from({ length: SKELETON_COUNT }, (_, i) => (
                  <TemplateCardSkeleton key={i} />
                ))}
              </div>
            </>
          )}

          {list.status === "error" && (
            <div className="flex max-w-md flex-col items-start gap-3">
              <Notice tone="danger">Templates could not be loaded. Check your connection and try again.</Notice>
              <Button size="lg" onClick={list.retry}>
                Retry
              </Button>
            </div>
          )}

          {list.status === "ready" &&
            (visible.length > 0 ? (
              <ul className={grid}>
                {visible.map((template) => (
                  <li key={template.slug}>
                    <TemplateCard template={template} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted">No templates here yet.</p>
            ))}
        </div>
      </main>
    </div>
  );
}
