import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { api, ApiError } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout } from "@/components/Layout/EditorLayout";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { PageLoading } from "./PageLoading";

/** Where to land after a GitHub sign-in (read by the home route). */
export const RETURN_TO_KEY = "typst-editor:return-to";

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
  const [inviteOnly, setInviteOnly] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  useDocumentTitle("Typst Editor");

  useEffect(() => {
    if (loading || !token) return;
    let cancelled = false;

    if (signedIn) {
      // The invitation's return path has done its job.
      sessionStorage.removeItem(RETURN_TO_KEY);
      // Logged-in user — join as collaborator
      api.shares.join(token).then((result) => {
        if (!cancelled) navigate(`/p/${result.projectId}`, { replace: true });
      }).catch((e) => {
        if (cancelled) return;
        setJoinError(
          e instanceof ApiError && e.status === 403 && e.message
            ? e.message
            : "This invitation is no longer valid.",
        );
      });
    } else {
      // Anonymous user (or guest) — resolve token for read-only access
      api.shares.resolve(token).then(async (result) => {
        if (cancelled) return;
        if (result.joinRequired) {
          setInviteOnly(true);
          return;
        }
        if (!cancelled) setSharedProjectId(result.projectId);
      }).catch(() => {
        if (!cancelled) setShareError("This share link is invalid or has expired.");
      });
    }

    return () => {
      cancelled = true;
    };
  }, [token, signedIn, loading, navigate]);

  useEffect(() => {
    if (inviteOnly && token) sessionStorage.setItem(RETURN_TO_KEY, `/s/${token}`);
  }, [inviteOnly, token]);

  if (joinError) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-4 bg-ground px-4 text-ink">
        <Notice tone="danger">{joinError}</Notice>
        <ButtonLink to="/" replace size="lg">
          Go home
        </ButtonLink>
      </main>
    );
  }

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

  if (inviteOnly && token) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-4 bg-ground px-4 text-ink">
        <Notice tone="info">
          This link is an invitation. Sign in to join the project.
        </Notice>
        <ButtonLink
          to="/login"
          state={{ from: `/s/${token}` }}
          size="lg"
        >
          Sign in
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
