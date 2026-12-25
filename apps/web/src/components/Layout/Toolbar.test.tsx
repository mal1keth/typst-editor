// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "@/stores/authStore";
import { Toolbar } from "./Toolbar";

let root: Root;
let host: HTMLElement;
const more = () => host.querySelector<HTMLElement>('button[aria-label="More"]')!;
const panel = () => document.getElementById(more().getAttribute("aria-controls")!)!;
const rows = () => [...panel().querySelectorAll("button")];
const actions = { onCompile: vi.fn(), onHistory: vi.fn(), onGitHub: vi.fn(), onShare: vi.fn() };

const render = (props: Partial<Parameters<typeof Toolbar>[0]> = {}) =>
  act(async () =>
    root.render(
      <Toolbar
        projectName="Doc"
        githubLinked
        errorCount={0}
        showingCompilerOutput={false}
        showingHistory
        compileMode="manual"
        compiling={false}
        exportingPdf={false}
        filePaneCollapsed={false}
        onBack={() => {}}
        onExportPdf={() => {}}
        onCompilerOutput={() => {}}
        onCompileModeChange={() => {}}
        onToggleFilePane={() => {}}
        {...actions}
        {...props}
      />,
    ),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAuthStore.setState({ user: null });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Toolbar's More menu", () => {
  it("runs a row's action and closes, with the focus back on its button", async () => {
    await render();
    expect(rows().map((r) => [r.textContent, r.getAttribute("aria-pressed")])).toEqual([
      ["Compile now", null],
      ["History", "true"],
      ["GitHub(linked)", "false"],
      ["Share", null],
    ]);
    const callbacks = Object.values(actions);
    for (let i = 0; i < 4; i++) {
      await act(async () => more().click());
      expect(panel().hidden).toBe(false);
      await act(async () => rows()[i]!.click());
      expect(callbacks.map((c) => c.mock.calls.length)).toEqual(callbacks.map((_, k) => (k <= i ? 1 : 0)));
      expect(panel().hidden).toBe(true);
      expect(document.activeElement).toBe(more());
    }
  });

  it("leaves out what the visitor can't use", async () => {
    await render({ isShared: true, compileMode: "live" });
    expect(rows()).toEqual([]);
    await render({ onHistory: undefined, compileMode: "live" });
    expect(rows().map((r) => r.textContent)).toEqual(["GitHub(linked)", "Share"]);
    await act(async () => useAuthStore.setState({ user: { isGuest: true } as never }));
    await render({ compileMode: "live" });
    expect(rows().map((r) => r.textContent)).toEqual(["History"]);
  });
});
