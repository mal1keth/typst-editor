import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import { useAuthStore } from "@/stores/authStore";
import { useProjectStore } from "@/stores/projectStore";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout } from "@/components/Layout/EditorLayout";
import { GuestBar } from "@/components/Layout/GuestBar";
import { PageLoading } from "./PageLoading";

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

  useDocumentTitle(projectName ? `${projectName} · Typst Editor` : "Typst Editor");

  if (loading) return <PageLoading />;
  if (!user || !projectId) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  return (
    <EditorLayout
      key={projectId}
      projectId={projectId}
      layout={copiedFromTemplate ? "template" : "default"}
      notice={user.isGuest ? <GuestBar /> : undefined}
      onBack={() => navigate("/")}
    />
  );
}
