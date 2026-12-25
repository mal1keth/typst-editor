import { useId, type ReactNode } from "react";
import { useDisclosure } from "@/hooks/useDisclosure";
import { buttonClasses, iconButtonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

const menuItemClasses = cx(buttonClasses({ variant: "ghost" }), "w-full justify-start");

/** A full-width, left-aligned row of the menu; it closes the menu after its action. `pressed` marks a switch. */
type MenuItem = (label: ReactNode, action: () => void, pressed?: boolean) => ReactNode;

interface Props {
  /** Menu contents; `item` makes the rows. */
  children: (item: MenuItem) => ReactNode;
}

/**
 * The toolbar's "More" disclosure: actions that do not fit in a narrow window,
 * and the theme switch. Same pattern as the public nav's theme menu.
 */
export function ToolbarMenu({ children }: Props) {
  const { open, toggle, close, rootRef, buttonRef, onBlur } = useDisclosure();
  const panelId = useId();

  const item: MenuItem = (label, action, pressed) => (
    <button
      type="button"
      aria-pressed={pressed}
      className={menuItemClasses}
      onClick={() => {
        action();
        close();
      }}
    >
      {label}
    </button>
  );

  return (
    <div ref={rootRef} className="relative" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        aria-label="More"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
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
        className="absolute top-full right-0 z-40 mt-1 max-h-[calc(100dvh-4rem)] w-60 overflow-y-auto rounded-card border border-raised-edge bg-raised p-2 shadow-raised"
      >
        {children(item)}
      </div>
    </div>
  );
}
