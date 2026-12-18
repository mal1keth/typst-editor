import { useId } from "react";
import { Link, useNavigate } from "react-router";
import { useAuthStore } from "@/stores/authStore";
import { anyUnsavedChanges } from "@/lib/collaboration/yjs-setup";
import { useDisclosure } from "@/hooks/useDisclosure";
import { PaletteSwitch } from "@/components/ui/PaletteSwitch";
import { ThemeSwitch } from "@/components/ui/ThemeSwitch";
import { Wordmark } from "@/components/ui/Wordmark";
import { cx } from "@/components/ui/cx";

/** First focusable element on public pages; jumps past the nav. */
export function SkipLink({ target = "main" }: { target?: string }) {
  return (
    <a
      href={`#${target}`}
      className={cx(
        "sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50",
        "focus:rounded-control focus:bg-ink focus:px-4 focus:py-2.5 focus:text-[15px] focus:text-on-ink",
      )}
    >
      Skip to main content
    </a>
  );
}

const navLink =
  "inline-flex h-11 items-center whitespace-nowrap rounded-control px-2 text-[15px] text-ink sm:px-3 " +
  "hover:bg-ink/[.06]";

/** Theme choice behind a small disclosure button. */
function ThemeMenu() {
  const { open, toggle, rootRef, buttonRef, onBlur } = useDisclosure();
  const panelId = useId();

  return (
    <div ref={rootRef} className="relative" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        aria-label="Theme"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
        className={cx(navLink, "w-11 justify-center px-0 sm:px-0", open && "bg-ink/[.06]")}
      >
        {/* Half-filled circle: light / dark. */}
        <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5">
          <circle cx="10" cy="10" r="7.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M10 2.75a7.25 7.25 0 0 1 0 14.5z" fill="currentColor" />
        </svg>
      </button>
      <div
        id={panelId}
        hidden={!open}
        className="absolute top-full right-0 z-40 mt-2 rounded-card border border-raised-edge bg-raised p-3 shadow-raised"
      >
        <p className="mb-2 text-[13px] font-medium text-ink">Theme</p>
        <PaletteSwitch />
        <p className="mt-3 mb-2 text-[13px] font-medium text-ink">Mode</p>
        <ThemeSwitch label="Mode" />
      </div>
    </div>
  );
}

/**
 * A signed-in (not guest) user's name, opening Settings and Log out. Guests
 * get no such menu: logging out would abandon their documents.
 */
function AccountMenu({ onOpenSettings }: { onOpenSettings: () => void }) {
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const navigate = useNavigate();
  const { open, toggle, setOpen, rootRef, buttonRef, onBlur } = useDisclosure();
  const panelId = useId();
  if (!user) return null;

  const detail = user.email ?? (user.githubLogin ? `@${user.githubLogin}` : null);
  const item =
    "flex h-11 w-full items-center rounded-control px-3 text-left text-[15px] text-ink hover:bg-ink/[.06]";

  return (
    <div ref={rootRef} className="relative" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
        className={cx(navLink, "gap-1.5", open && "bg-ink/[.06]")}
      >
        <span className="sr-only">Account: </span>
        <span className="max-w-[14ch] truncate">{user.displayName}</span>
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4 shrink-0 text-subtle">
          <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      <div
        id={panelId}
        hidden={!open}
        className="absolute top-full right-0 z-40 mt-2 w-64 rounded-card border border-raised-edge bg-raised p-2 shadow-raised"
      >
        <div className="px-3 pt-1 pb-2">
          <p className="truncate text-[15px] font-medium text-ink">{user.displayName}</p>
          {detail && <p className="truncate text-[13px] text-subtle">{detail}</p>}
        </div>
        <div className="border-t border-hairline pt-1">
          <button
            type="button"
            className={item}
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
          >
            Settings
          </button>
          <button
            type="button"
            className={item}
            onClick={() => {
              setOpen(false);
              if (
                anyUnsavedChanges() &&
                !window.confirm("Some edits are not saved yet. Log out anyway? They will be lost.")
              )
                return;
              // If the request fails the session stays as it was.
              logout()
                .then(() => navigate("/"))
                .catch(() => {});
            }}
          >
            Log out
          </button>
        </div>
      </div>
    </div>
  );
}

export interface PublicNavProps {
  /** Span the window (template page) instead of the 1120 px column. */
  wide?: boolean;
  /** The page showing the bar; its own link is left out. */
  current?: "documents" | "login";
  /** Adds the account menu (Settings, Log out) for signed-in, non-guest users. */
  onOpenSettings?: () => void;
}

/**
 * Opaque top bar for the public pages, the login page and the document list:
 * wordmark, account links and the theme menu.
 */
export function PublicNav({ wide = false, current, onOpenSettings }: PublicNavProps) {
  const user = useAuthStore((s) => s.user);
  const loading = useAuthStore((s) => s.loading);
  const signedIn = !loading && !!user && !user.isGuest;

  return (
    <header className="shrink-0 border-b border-hairline bg-ground">
      <div
        className={cx(
          "flex h-16 items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6",
          !wide && "mx-auto max-w-[1120px]",
        )}
      >
        <Wordmark className="shrink-0 whitespace-nowrap rounded-control" />
        <nav aria-label="Account" className="flex min-w-0 items-center sm:gap-1">
          {!loading && user && current !== "documents" && (
            <Link to="/" className={navLink}>
              Your documents
            </Link>
          )}
          {!loading && (!user || user.isGuest) && current !== "login" && (
            <Link to="/login" className={navLink}>
              Sign in
            </Link>
          )}
          {signedIn && onOpenSettings && <AccountMenu onOpenSettings={onOpenSettings} />}
          <ThemeMenu />
        </nav>
      </div>
    </header>
  );
}
