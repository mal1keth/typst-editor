import { useEffect } from "react";
import {
  BrowserRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import { useAuthStore } from "@/stores/authStore";
import { LoginPage } from "@/components/Auth/LoginPage";
import { ProjectList } from "@/components/Layout/ProjectList";
import { isTemplateCategory } from "@/lib/templates";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { GalleryPage } from "@/pages/GalleryPage";
import { TemplatePage } from "@/pages/TemplatePage";
import { EditorPage } from "@/pages/EditorPage";
import { SharePage, RETURN_TO_KEY } from "@/pages/SharePage";
import { CollabNoticeStack } from "@/components/Collab/CollabNoticeStack";
import { PageLoading } from "@/pages/PageLoading";

function ProjectsPage() {
  const navigate = useNavigate();
  useDocumentTitle("Your documents · Typst Editor");
  return <ProjectList onOpenProject={(id) => navigate(`/p/${id}`)} />;
}

/** `/`: the project list with a session (guest or not), else the gallery. */
export function HomeRoute() {
  const user = useAuthStore((s) => s.user);
  const loading = useAuthStore((s) => s.loading);
  if (loading) return <PageLoading />;
  // A GitHub sign-in lands here: go back to the invitation that sent the
  // visitor to sign in (once; the share page also clears the key).
  if (user && !user.isGuest) {
    const back = sessionStorage.getItem(RETURN_TO_KEY);
    if (back) {
      sessionStorage.removeItem(RETURN_TO_KEY);
      if (isSafeRedirect(back)) return <Navigate to={back} replace />;
    }
  }
  return user ? <ProjectsPage /> : <GalleryPage />;
}

/** `/templates/<key>`: a category filter, or one template's page. */
function TemplatesRoute() {
  const { key = "" } = useParams();
  if (isTemplateCategory(key)) return <GalleryPage category={key} />;
  return <TemplatePage key={key} slug={key} />;
}

/** Same-site path only: no protocol-relative ("//host") or backslash tricks. */
function isSafeRedirect(target: unknown): target is string {
  return (
    typeof target === "string" &&
    target.startsWith("/") &&
    !target.startsWith("//") &&
    !target.includes("\\")
  );
}

/** `/login`: guests may sign in (their documents are claimed); others go on. */
function LoginRoute() {
  const user = useAuthStore((s) => s.user);
  const loading = useAuthStore((s) => s.loading);
  const location = useLocation();
  const [searchParams] = useSearchParams();
  useDocumentTitle(
    searchParams.get("mode") === "register"
      ? "Create an account · Typst Editor"
      : "Sign in · Typst Editor",
  );

  if (loading) return <PageLoading />;
  if (user && !user.isGuest) {
    const from = (location.state as { from?: unknown } | null)?.from;
    return <Navigate to={isSafeRedirect(from) ? from : "/"} replace />;
  }
  return <LoginPage />;
}

function AppRoutes() {
  const checkAuth = useAuthStore((s) => s.checkAuth);
  const location = useLocation();

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // Old editor links (/#project=<id>) now live at /p/<id>.
  const legacy = location.pathname === "/" ? /^#project=(.+)$/.exec(location.hash) : null;
  if (legacy) return <Navigate to={`/p/${legacy[1]}`} replace />;

  return (
    <Routes>
      <Route path="/" element={<HomeRoute />} />
      <Route path="/templates" element={<GalleryPage />} />
      <Route path="/templates/:key" element={<TemplatesRoute />} />
      <Route path="/p/:projectId" element={<EditorPage />} />
      <Route path="/s/:token" element={<SharePage />} />
      <Route path="/login" element={<LoginRoute />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
      <CollabNoticeStack />
    </BrowserRouter>
  );
}
