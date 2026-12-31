import { useEffect, useState, type ReactNode } from "react";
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

interface MessageProps {
  tone: "danger" | "info";
  message: string;
  /** The way on. */
  children: ReactNode;
}

function ShareMessage({ tone, message, children }: MessageProps) {
  return (
    <main className="flex h-screen flex-col items-center justify-center gap-4 bg-ground px-4 text-ink">
      <Notice tone={tone}>{message}</Notice>
      {children}
    </main>
  );
}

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
      api.shares.resolve(token).then((result) => {
        if (cancelled) return;
        if (result.joinRequired) setInviteOnly(true);
        else setSharedProjectId(result.projectId);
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
      <ShareMessage tone="danger" message={joinError}>
        <ButtonLink to="/" replace size="lg">
          Go home
        </ButtonLink>
      </ShareMessage>
    );
  }

  if (shareError) {
    return (
      <ShareMessage tone="danger" message={shareError}>
        <ButtonLink to="/login" replace size="lg">
          Go to login
        </ButtonLink>
      </ShareMessage>
    );
  }

  if (inviteOnly && token) {
    return (
      <ShareMessage tone="info" message="This link is an invitation. Sign in to join the project.">
        <ButtonLink to="/login" state={{ from: `/s/${token}` }} size="lg">
          Sign in
        </ButtonLink>
      </ShareMessage>
    );
  }

  if (token && sharedProjectId) {
    return (
      <EditorLayout
        key={token}
        projectId={sharedProjectId}
        shareToken={token}
        onBack={() => navigate("/", { replace: true })}
      />
    );
  }

  return <PageLoading />;
}
