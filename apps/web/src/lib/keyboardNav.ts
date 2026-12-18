/**
 * Focus rings show only after keyboard navigation.
 *
 * `:focus-visible` alone isn't enough: a contenteditable (the code editor) and text inputs match it
 * on every focus, a click included. So <html> carries `kbd-nav` while the last input was Tab or
 * Shift+Tab, and loses it on a pointer press; globals.css hides every focus ring without it, and
 * the editor's ring keys off it too. Programmatic focus (a dialog closing, click-to-jump) follows
 * the same rule: it shows a ring only if the last input was Tab.
 */
export const KBD_NAV_CLASS = "kbd-nav";

/** Starts tracking on `doc`; returns a function that stops it. */
export function trackKeyboardNav(doc: Document = document): () => void {
  const root = doc.documentElement;
  let before = false;
  let focusedAtTab: Element | null = null;

  // Capture phase, so a handler that stops propagation can't hide the key.
  const onTab = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    before = root.classList.contains(KBD_NAV_CLASS);
    focusedAtTab = doc.activeElement;
    root.classList.add(KBD_NAV_CLASS);
  };
  // A Tab that was consumed and moved no focus (the code editor indenting) isn't navigation: undo
  // it, or every indent would light the editor's ring. A Tab a widget handles itself by moving
  // focus (a menu closing back to its button) still counts.
  const onTabDone = (e: KeyboardEvent) => {
    if (e.key === "Tab" && e.defaultPrevented && doc.activeElement === focusedAtTab) {
      root.classList.toggle(KBD_NAV_CLASS, before);
    }
  };
  const onPointer = () => root.classList.remove(KBD_NAV_CLASS);

  doc.addEventListener("keydown", onTab, true);
  doc.addEventListener("keydown", onTabDone);
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("mousedown", onPointer, true);
  return () => {
    doc.removeEventListener("keydown", onTab, true);
    doc.removeEventListener("keydown", onTabDone);
    doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("mousedown", onPointer, true);
    root.classList.remove(KBD_NAV_CLASS);
  };
}
