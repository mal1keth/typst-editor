import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import { useAuthStore } from "@/stores/authStore";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EditorLayout } from "@/components/Layout/EditorLayout";
import { PageLoading } from "./PageLoading";

/** `/p/<projectId>`: the editor for a signed-in user (guest or not). */
export function EditorPage() {
  const { projectId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const loading = useAuthStore((s) => s.loading);

  useDocumentTitle("Typst Editor");

  if (loading) return <PageLoading />;
  if (!user || !projectId) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  return <EditorLayout key={projectId} projectId={projectId} onBack={() => navigate("/")} />;
}
