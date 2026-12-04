import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout } from "@/components/Layout/EditorLayout";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { PageLoading } from "./PageLoading";

/**
 * `/s/<token>`: a share link. A signed-in (non-guest) user joins as a
 * collaborator and goes to the project. Everyone else, guests included, opens
 * it anonymously through the link and never joins.
 */
export function SharePage() {
  const { token } = useParams();
  const navigate = useNavigate();
  const loading = useAuthStore((s) => s.loading);
  const signedIn = useAuthStore((s) => !!s.user && !s.user.isGuest);

  const [sharedProjectId, setSharedProjectId] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  useDocumentTitle("Typst Editor");

  useEffect(() => {
    if (loading || !token) return;
    let cancelled = false;

    if (signedIn) {
      // Logged-in user — join as collaborator
      api.shares.join(token).then((result) => {
        if (!cancelled) navigate(`/p/${result.projectId}`, { replace: true });
      }).catch(() => {
        if (!cancelled) navigate("/", { replace: true });
      });
    } else {
      // Anonymous user (or guest) — resolve token for read-only access
      api.shares.resolve(token).then((result) => {
        if (!cancelled) setSharedProjectId(result.projectId);
      }).catch(() => {
        if (!cancelled) setShareError("This share link is invalid or has expired.");
      });
    }

    return () => {
      cancelled = true;
    };
  }, [token, signedIn, loading, navigate]);

  // Invalid share link error
  if (shareError) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-4 bg-ground px-4 text-ink">
        <Notice tone="danger">{shareError}</Notice>
        <ButtonLink to="/login" replace size="lg">
          Go to login
        </ButtonLink>
      </main>
    );
  }

  // Anonymous shared project view
  if (token && sharedProjectId) {
    return (
      <EditorLayout
        projectId={sharedProjectId}
        shareToken={token}
        onBack={() => navigate("/", { replace: true })}
      />
    );
  }

  return <PageLoading />;
}
