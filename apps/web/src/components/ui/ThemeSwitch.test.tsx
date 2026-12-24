// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dark = false;
const systemListeners = new Set<() => void>();
const setSystemDark = (value: boolean) => {
  dark = value;
  systemListeners.forEach((l) => l());
};

let root: Root;
let host: HTMLElement;
const html = document.documentElement;
const meta = () => document.querySelector('meta[name="theme-color"]')!.getAttribute("content");
const radio = (value: string) => host.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;
const checked = () => [...host.querySelectorAll<HTMLInputElement>("input:checked")].map((i) => i.value);
const pick = (value: string) => act(async () => radio(value).click());

/** A fresh page view: new module state, the choices applied as main.tsx does, both switches shown. */
async function open() {
  vi.resetModules();
  const { PaletteSwitch, ThemeSwitch } = await import("./ThemeSwitch");
  const theme = await import("@/lib/theme");
  theme.applyTheme(theme.themeChoice.get());
  theme.applyPalette(theme.paletteChoice.get());
  root = createRoot(host);
  await act(async () => root.render(<><PaletteSwitch /><ThemeSwitch label="Mode" /></>));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return dark;
    },
    addEventListener: (_: string, l: () => void) => systemListeners.add(l),
    removeEventListener: (_: string, l: () => void) => systemListeners.delete(l),
  }));
  dark = false;
  systemListeners.clear();
  localStorage.clear();
  document.head.innerHTML = '<meta name="theme-color" content="">';
  host = document.body.appendChild(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ThemeSwitch and PaletteSwitch", () => {
  it("start at system and Paper, and follow the system while it is chosen", async () => {
    localStorage.setItem("theme", "purple");
    await open();
    expect(checked()).toEqual(["paper", "system"]);
    expect([html.dataset.theme, html.dataset.palette, meta()]).toEqual(["light", "paper", "#f6f3ee"]);
    setSystemDark(true);
    expect([html.dataset.theme, html.style.colorScheme, meta()]).toEqual(["dark", "dark", "#1b1814"]);
    await pick("light");
    expect(systemListeners.size).toBe(0);
    expect(html.dataset.theme).toBe("light");
  });

  it("store and apply a choice, and show it on the next page view", async () => {
    await open();
    await pick("dark");
    await pick("slate");
    expect(checked()).toEqual(["slate", "dark"]);
    expect([localStorage.getItem("theme"), localStorage.getItem("palette")]).toEqual(["dark", "slate"]);
    expect([html.dataset.theme, html.dataset.palette, meta()]).toEqual(["dark", "slate", "#14181d"]);
    await act(async () => root.unmount());
    await open();
    expect(checked()).toEqual(["slate", "dark"]);
  });

  it("keep a choice for the page view when storage is blocked", async () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    await open();
    await pick("dark");
    await pick("slate");
    expect(checked()).toEqual(["slate", "dark"]);
    expect([html.dataset.theme, html.dataset.palette]).toEqual(["dark", "slate"]);
  });

  it("name their groups for screen readers", async () => {
    await open();
    expect([...host.querySelectorAll("legend")].map((l) => l.textContent)).toEqual(["Theme", "Mode"]);
    expect(new Set([...host.querySelectorAll("input")].map((i) => i.name)).size).toBe(2);
  });
});
