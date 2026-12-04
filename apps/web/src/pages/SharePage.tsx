import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout } from "@/components/Layout/EditorLayout";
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
        if (!cancelled) setShareError("Invalid or expired share link");
      });
    }

    return () => {
      cancelled = true;
    };
  }, [token, signedIn, loading, navigate]);

  // Invalid share link error
  if (shareError) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 bg-gray-950 text-gray-400">
        <p>{shareError}</p>
        <button
          onClick={() => navigate("/login", { replace: true })}
          className="rounded bg-gray-800 px-4 py-2 text-sm hover:bg-gray-700"
        >
          Go to login
        </button>
      </div>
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
