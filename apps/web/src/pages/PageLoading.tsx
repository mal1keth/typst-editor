/** Full-window placeholder while the session or a page's data loads. */
export function PageLoading() {
  return (
    <div role="status" className="flex h-screen items-center justify-center bg-ground text-subtle">
      Loading…
    </div>
  );
}
