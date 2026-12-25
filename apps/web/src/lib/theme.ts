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

import { storedChoice } from "./storedChoice";

export type ThemeChoice = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";
export type PaletteChoice = "paper" | "slate";

export const themeChoice = storedChoice<ThemeChoice>(
  "theme",
  "system",
  [
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
    { value: "system", label: "System" },
  ],
  applyTheme,
);

export const paletteChoice = storedChoice<PaletteChoice>(
  "palette",
  "paper",
  [
    { value: "paper", label: "Paper" },
    { value: "slate", label: "Slate" },
  ],
  applyPalette,
);

const THEME_COLOR: Record<PaletteChoice, Record<ResolvedTheme, string>> = {
  paper: { light: "#f6f3ee", dark: "#1b1814" },
  slate: { light: "#eef0f3", dark: "#14181d" },
};
const DARK_QUERY = "(prefers-color-scheme: dark)";

let stopFollowingSystem: (() => void) | null = null;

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

/** Sets `data-palette` and refreshes the theme-color meta for the current mode. */
export function applyPalette(choice: PaletteChoice): void {
  const root = document.documentElement;
  root.dataset.palette = choice;
  setThemeColorMeta(root.dataset.theme === "dark" ? "dark" : "light");
}
