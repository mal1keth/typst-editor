import { useLayoutEffect, useState, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import { ApiError } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { useProjectStore } from "@/stores/projectStore";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout } from "@/components/Layout/EditorLayout";
import { GuestBar } from "@/components/Layout/GuestBar";
import { Button, ButtonLink } from "@/components/ui/Button";
import { PublicNav, SkipLink } from "@/components/Templates/PublicNav";
import { PageLoading } from "./PageLoading";

/** Public-page shell for when the document cannot be opened. */
function DocumentUnavailable({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-ground text-ink">
      <SkipLink />
      <PublicNav />
      <main id="main" tabIndex={-1} className="mx-auto max-w-[1120px] px-4 pt-12 pb-16 outline-none sm:px-6 sm:pt-16">
        <div className="flex max-w-md flex-col items-start gap-4">{children}</div>
      </main>
    </div>
  );
}

const heading = "font-serif text-[34px] leading-tight font-semibold";

/** A 401: the session ended (it expired, or the guest was cleaned up). */
const sessionEnded = (err: unknown) => err instanceof ApiError && err.status === 401;

/** `/p/<projectId>`: the editor for a signed-in user (guest or not). */
export function EditorPage() {
  const { projectId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const loading = useAuthStore((s) => s.loading);
  // A copy of a template opens like the template page: preview first.
  const copiedFromTemplate = useProjectStore(
    (s) => s.currentProject?.id === projectId && !!s.currentProject?.copiedFromTemplate,
  );
  const projectName = useProjectStore((s) =>
    s.currentProject?.id === projectId ? s.currentProject?.name ?? null : null,
  );
  const loadError = useProjectStore((s) => s.loadError);
  // Remounts the editor (and so reloads the document) on Retry.
  const [loadAttempt, setLoadAttempt] = useState(0);

  // A failure left over from an earlier page or document must not show
  // here; clear it before paint, ahead of the editor's own load.
  useLayoutEffect(() => {
    useProjectStore.setState({ loadError: null });
  }, [projectId]);

  // Retry can never work once the session has ended. Re-check who is signed
  // in, before paint so the Retry page never shows; finding no one, the
  // redirect to sign-in below takes over. Reads the store, so an error left
  // over from an earlier page (cleared just above) is not acted on.
  useLayoutEffect(() => {
    if (sessionEnded(useProjectStore.getState().loadError)) {
      void useAuthStore.getState().recheckAuth();
    }
  }, [loadError]);

  useDocumentTitle(
    loadError !== null
      ? "Document not available · Typst Editor"
      : projectName ? `${projectName} · Typst Editor` : "Typst Editor",
  );

  if (loading) return <PageLoading />;
  if (!user || !projectId) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  if (loadError !== null) {
    // No access, or no such document: a stale link, another device's
    // account, or a deleted document. Retrying would not help.
    const unavailable =
      loadError instanceof ApiError && (loadError.status === 403 || loadError.status === 404);
    if (unavailable) {
      return (
        <DocumentUnavailable>
          <h1 className={heading}>This document isn’t available</h1>
          <p className="text-[15px] leading-6 text-muted">
            It may have been deleted, or it belongs to another account.
          </p>
          <div className="flex flex-wrap gap-3">
            <ButtonLink to="/" variant="primary" size="lg">
              Your documents
            </ButtonLink>
            {/* Signed-out visitors were sent to sign in above. */}
            {user.isGuest && (
              <ButtonLink to="/login" state={{ from: location.pathname }} size="lg">
                Sign in
              </ButtonLink>
            )}
          </div>
        </DocumentUnavailable>
      );
    }
    return (
      <DocumentUnavailable>
        <h1 className={heading}>We couldn’t open this document.</h1>
        <Button
          variant="primary"
          size="lg"
          onClick={() => {
            useProjectStore.setState({ loadError: null });
            setLoadAttempt((n) => n + 1);
          }}
        >
          Retry
        </Button>
      </DocumentUnavailable>
    );
  }

  return (
    <EditorLayout
      key={`${projectId}:${loadAttempt}`}
      projectId={projectId}
      layout={copiedFromTemplate ? "template" : "default"}
      notice={user.isGuest ? <GuestBar /> : undefined}
      onBack={() => navigate("/")}
    />
  );
}
