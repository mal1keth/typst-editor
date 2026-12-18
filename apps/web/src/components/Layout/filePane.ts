// The editor's file pane: its toggle shortcut and the collapsed state each
// browser remembers.

/** The pane's content wrapper, which the toggle controls. */
export const FILE_PANE_ID = "file-pane";
/** The header button that shows and hides the pane. */
export const FILE_PANE_TOGGLE_ID = "file-pane-toggle";

const STORAGE_KEY = "typst-file-pane-collapsed";

export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && navigator.platform.includes("Mac");
}

/** The shortcut as shown in tooltips. */
export function filePaneShortcutLabel(isMac: boolean): string {
  return isMac ? "⌘\\" : "Ctrl+\\";
}

/** The shortcut as an aria-keyshortcuts value. */
export function filePaneAriaKeyShortcuts(isMac: boolean): string {
  return isMac ? "Meta+\\" : "Control+\\";
}

/** The remembered state: true collapsed, false open, null when never set. */
export function readFilePaneCollapsed(): boolean | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === "1" ? true : stored === "0" ? false : null;
  } catch {
    // localStorage can throw (privacy modes, blocked storage).
    return null;
  }
}

export function writeFilePaneCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Not remembered; the toggle still works.
  }
}

/**
 * ⌘\ on macOS, Ctrl+\ elsewhere (the sidebar toggle other apps use). It
 * works everywhere, the code editor and text fields included: CodeMirror binds
 * only Mod-Alt-\ and Shift-Mod-\, and this needs neither Shift nor Alt. The
 * typed backslash or the physical Backslash key counts, for layouts where that
 * key types something else. Held-down repeats are skipped; that is the only
 * guard (macOS sends no keyup for a key pressed while ⌘ is held).
 */
export function isFilePaneShortcut(e: KeyboardEvent, isMac: boolean): boolean {
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || e.shiftKey || e.altKey || e.repeat) return false;
  return e.key === "\\" || e.code === "Backslash";
}

/**
 * Toggles the pane on the shortcut: a bubbling keydown listener on `target`
 * that cancels the browser's own action for the keys. Returns the remover.
 */
export function installFilePaneShortcut(
  target: Window,
  onToggle: () => void,
  isMac: boolean = isMacPlatform(),
): () => void {
  const handler = (e: KeyboardEvent) => {
    if (!isFilePaneShortcut(e, isMac)) return;
    e.preventDefault();
    onToggle();
  };
  target.addEventListener("keydown", handler);
  return () => target.removeEventListener("keydown", handler);
}
