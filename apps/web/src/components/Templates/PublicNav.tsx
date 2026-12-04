import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { useAuthStore } from "@/stores/authStore";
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
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(event) => {
        // Close when focus moves to something outside (e.g. tabbing out). A
        // null relatedTarget is a click on a non-focusable spot, such as an
        // option's label; outside clicks are handled by the pointerdown
        // listener, so closing here would hide the panel before the click lands.
        const next = event.relatedTarget as Node | null;
        if (next && !rootRef.current?.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label="Theme"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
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
        <ThemeSwitch />
      </div>
    </div>
  );
}

/**
 * Opaque top bar for the public pages: wordmark, account links and the theme
 * menu. `wide` spans the window (template page) instead of the 1120 px column.
 */
export function PublicNav({ wide = false }: { wide?: boolean }) {
  const user = useAuthStore((s) => s.user);
  const loading = useAuthStore((s) => s.loading);

  return (
    <header className="shrink-0 border-b border-hairline bg-ground">
      <div
        className={cx(
          "flex h-16 items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6",
          !wide && "mx-auto max-w-[1120px]",
        )}
      >
        <Wordmark className="shrink-0 whitespace-nowrap rounded-control" />
        <nav aria-label="Account" className="flex items-center sm:gap-1">
          {!loading && user && (
            <Link to="/" className={navLink}>
              Your documents
            </Link>
          )}
          {!loading && (!user || user.isGuest) && (
            <Link to="/login" className={navLink}>
              Sign in
            </Link>
          )}
          <ThemeMenu />
        </nav>
      </div>
    </header>
  );
}
