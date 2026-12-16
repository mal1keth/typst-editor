/**
 * Light / dark / system theme choice.
 *
 * The choice is stored in localStorage under "theme". CSS only ever keys on
 * `data-theme="light|dark"` on <html>, so "system" is resolved here to one of
 * the two and kept in step with the OS setting while it is chosen.
 *
 * The palette (Paper or Slate) is a second, independent choice stored under
 * "palette" and applied as `data-palette` on <html>.
 *
 * index.html runs a tiny inline copy of applyTheme's first half before the
 * stylesheet paints; keep the two in step (storage keys, values, colours).
 */

export type ThemeChoice = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";
export type PaletteChoice = "paper" | "slate";

export const PALETTES: readonly { value: PaletteChoice; label: string }[] = [
  { value: "paper", label: "Paper" },
  { value: "slate", label: "Slate" },
];

const STORAGE_KEY = "theme";
const PALETTE_KEY = "palette";
const THEME_COLOR: Record<PaletteChoice, Record<ResolvedTheme, string>> = {
  paper: { light: "#f6f3ee", dark: "#1b1814" },
  slate: { light: "#eef0f3", dark: "#16191d" },
};
const DARK_QUERY = "(prefers-color-scheme: dark)";

// Choice made in this page view. It wins over storage, which may be
// unavailable or hold an older value if the last write failed.
let pageChoice: ThemeChoice | null = null;
let pagePalette: PaletteChoice | null = null;
const paletteListeners = new Set<() => void>();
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

function currentPalette(): PaletteChoice {
  const value = document.documentElement.dataset.palette;
  return value === "slate" ? "slate" : "paper";
}

function setThemeColorMeta(theme: ResolvedTheme): void {
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", THEME_COLOR[currentPalette()][theme]);
}

function setDocumentTheme(theme: ResolvedTheme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  setThemeColorMeta(theme);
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

function isPaletteChoice(value: unknown): value is PaletteChoice {
  return value === "paper" || value === "slate";
}

export function getPaletteChoice(): PaletteChoice {
  if (pagePalette) return pagePalette;
  try {
    const stored = localStorage.getItem(PALETTE_KEY);
    if (isPaletteChoice(stored)) return stored;
  } catch {
    // localStorage can throw (privacy modes, blocked storage).
  }
  return "paper";
}

/** Stores the palette, applies it, and notifies subscribers. */
export function setPaletteChoice(choice: PaletteChoice): void {
  pagePalette = choice;
  try {
    localStorage.setItem(PALETTE_KEY, choice);
  } catch {
    // Still apply for this page view when storage is unavailable.
  }
  applyPalette(choice);
  paletteListeners.forEach((listener) => listener());
}

/** For useSyncExternalStore: called after every setPaletteChoice. */
export function subscribePaletteChoice(listener: () => void): () => void {
  paletteListeners.add(listener);
  return () => {
    paletteListeners.delete(listener);
  };
}

/** Sets `data-palette` and refreshes the theme-color meta for the current mode. */
export function applyPalette(choice: PaletteChoice): void {
  const root = document.documentElement;
  root.dataset.palette = choice;
  setThemeColorMeta(root.dataset.theme === "dark" ? "dark" : "light");
}
