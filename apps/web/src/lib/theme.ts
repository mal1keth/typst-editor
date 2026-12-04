/**
 * Light / dark / system theme choice.
 *
 * The choice is stored in localStorage under "theme". CSS only ever keys on
 * `data-theme="light|dark"` on <html>, so "system" is resolved here to one of
 * the two and kept in step with the OS setting while it is chosen.
 *
 * index.html runs a tiny inline copy of applyTheme's first half before the
 * stylesheet paints; keep the two in step (storage key, values, colours).
 */

export type ThemeChoice = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";

const STORAGE_KEY = "theme";
const THEME_COLOR: Record<ResolvedTheme, string> = {
  light: "#f6f3ee",
  dark: "#1b1814",
};
const DARK_QUERY = "(prefers-color-scheme: dark)";

// Choice made in this page view. It wins over storage, which may be
// unavailable or hold an older value if the last write failed.
let pageChoice: ThemeChoice | null = null;
let stopFollowingSystem: (() => void) | null = null;
const listeners = new Set<() => void>();

function isThemeChoice(value: unknown): value is ThemeChoice {
  return value === "light" || value === "dark" || value === "system";
}

export function getThemeChoice(): ThemeChoice {
  if (pageChoice) return pageChoice;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isThemeChoice(stored)) return stored;
  } catch {
    // localStorage can throw (privacy modes, blocked storage).
  }
  return "system";
}

/** Stores the choice, applies it, and notifies subscribers. */
export function setThemeChoice(choice: ThemeChoice): void {
  pageChoice = choice;
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // Still apply for this page view when storage is unavailable.
  }
  applyTheme(choice);
  listeners.forEach((listener) => listener());
}

/** For useSyncExternalStore: called after every setThemeChoice. */
export function subscribeThemeChoice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function resolve(choice: ThemeChoice, query: MediaQueryList): ResolvedTheme {
  if (choice === "system") return query.matches ? "dark" : "light";
  return choice;
}

function setDocumentTheme(theme: ResolvedTheme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", THEME_COLOR[theme]);
}

/**
 * Sets `data-theme`, `color-scheme` and the theme-color meta for the choice.
 * While the choice is "system", follows OS changes live.
 */
export function applyTheme(choice: ThemeChoice): void {
  const query = window.matchMedia(DARK_QUERY);

  stopFollowingSystem?.();
  stopFollowingSystem = null;

  setDocumentTheme(resolve(choice, query));

  if (choice === "system") {
    const onChange = () => setDocumentTheme(resolve("system", query));
    query.addEventListener("change", onChange);
    stopFollowingSystem = () => query.removeEventListener("change", onChange);
  }
}
