import { useCallback, useEffect, useRef, useState, type FocusEvent } from "react";

/**
 * Open/close state for a small disclosure menu: a button that shows a panel.
 * The panel closes on a pointer press outside `rootRef`, on Escape (focus
 * returns to `buttonRef`), and when focus moves to something outside the root.
 * Put `rootRef` and `onBlur` on the element wrapping both button and panel.
 */
export function useDisclosure() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    // The menu can be in another window's document.
    const document = rootRef.current!.ownerDocument;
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

  const toggle = useCallback(() => setOpen((v) => !v), []);

  /** Close and return focus to the button (after an action in the panel). */
  const close = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  const onBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    // Close when focus moves to something outside (e.g. tabbing out). A null
    // relatedTarget is a click on a non-focusable spot, such as an option's
    // label; outside clicks are handled by the pointerdown listener, so
    // closing here would hide the panel before the click lands.
    const next = event.relatedTarget as Node | null;
    if (next && !rootRef.current?.contains(next)) setOpen(false);
  }, []);

  return { open, setOpen, toggle, close, rootRef, buttonRef, onBlur };
}
