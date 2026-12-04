import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { buttonClasses, iconButtonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

interface Props {
  /** Menu contents; call `close` after an action runs. */
  children: (close: () => void) => ReactNode;
}

/**
 * The toolbar's "More" disclosure: actions that do not fit in a narrow window,
 * and the theme switch. Same pattern as the public nav's theme menu.
 */
export function ToolbarMenu({ children }: Props) {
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

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(event) => {
        // Close when focus leaves (e.g. tabbing out). A null relatedTarget is
        // a click on a non-focusable spot such as a radio's label; outside
        // clicks are handled by the pointerdown listener.
        const next = event.relatedTarget as Node | null;
        if (next && !rootRef.current?.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label="More"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className={cx(iconButtonClasses(), open && "bg-ink/[.06]")}
      >
        {/* Three dots. */}
        <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="currentColor">
          <circle cx="4" cy="10" r="1.6" />
          <circle cx="10" cy="10" r="1.6" />
          <circle cx="16" cy="10" r="1.6" />
        </svg>
      </button>
      <div
        id={panelId}
        hidden={!open}
        className="absolute top-full right-0 z-40 mt-1 w-60 rounded-card border border-raised-edge bg-raised p-2 shadow-raised"
      >
        {children(close)}
      </div>
    </div>
  );
}

/** A full-width, left-aligned action row inside the More menu. */
export const menuItemClasses = cx(buttonClasses({ variant: "ghost" }), "w-full justify-start");
