import { ButtonLink } from "@/components/ui/Button";

/**
 * One line for guests, in the editor and the project list: their documents
 * live only in this browser until they sign in. Persistent; no dismiss.
 */
export function GuestBar() {
  return (
    <div
      role="status"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline bg-surface px-3 py-1.5 text-[13px] leading-5 text-ink sm:px-4"
    >
      <p className="min-w-0">Saved in this browser for 30 days. Sign in to keep it.</p>
      <ButtonLink to="/login" variant="secondary" size="sm">
        Sign in
      </ButtonLink>
    </div>
  );
}
