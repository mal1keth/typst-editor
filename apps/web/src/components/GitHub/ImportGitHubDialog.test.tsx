import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ImportGitHubDialog } from "./ImportGitHubDialog";

let root: Root;
let host: HTMLElement;
const onStarted = vi.fn();
const text = () => host.textContent!;
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent!.includes(label))!;
const click = (label: string) => act(async () => button(label).click());
/** The search, or the name once a repository is chosen. */
const lastInput = () => [...host.querySelectorAll("input")].at(-1)!;
const fill = (value: string) =>
  act(async () => {
    const input = lastInput();
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });

const repo = (name: string, isPrivate: boolean) => ({ fullName: `Org/${name}`, owner: "Org", name, private: isPrivate, defaultBranch: "trunk" });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api.github, "repos").mockResolvedValue([repo("Thesis", true), repo("site", false)] as never);
  vi.spyOn(api.github, "checkRepo").mockResolvedValue({ hasTypFiles: true, typFiles: ["a.typ", "b.typ"], totalFiles: 5, defaultBranch: "trunk" });
  vi.spyOn(api.github, "import").mockResolvedValue({ projectId: "p9", projectName: "My thesis" } as never);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<ImportGitHubDialog onClose={() => {}} onStarted={onStarted} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  onStarted.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ImportGitHubDialog", () => {
  it("searches the repositories whatever the case", async () => {
    expect(text()).toContain("Org/Thesis");
    expect(button("Org/Thesis").textContent).toContain("private");
    expect(button("Org/site").textContent).not.toContain("private");
    await fill("tHES");
    expect(button("Org/site")).toBeUndefined();
    await fill("zzz");
    expect(text()).toContain("No repositories found.");
  });

  it("checks the chosen repository and imports it under the given name", async () => {
    await click("Org/Thesis");
    expect(vi.mocked(api.github.checkRepo).mock.calls).toEqual([["Org/Thesis", "trunk"]]);
    expect(text()).toContain("5 files total, 2 .typ files");
    expect(text()).toContain("Typst files: a.typ, b.typ");
    expect(lastInput().value).toBe("Thesis");
    await fill(" ");
    expect(button("Import Repository").disabled).toBe(true);
    await fill("My thesis");
    await click("Import Repository");
    expect(vi.mocked(api.github.import).mock.calls).toEqual([["Org/Thesis", "trunk", "My thesis"]]);
    expect(onStarted).toHaveBeenCalledWith({ id: "p9", name: "My thesis", repo: "Org/Thesis", error: null });
  });

  it("checks and imports another branch when one is chosen", async () => {
    vi.spyOn(api.github, "branches").mockResolvedValue(["trunk", "größe/v2"]);
    let late!: (check: object) => void;
    vi.mocked(api.github.checkRepo).mockReturnValueOnce(new Promise((resolve) => (late = resolve)) as never);
    await click("Org/Thesis");
    await click("Change branch");
    await click("größe/v2");
    expect(vi.mocked(api.github.checkRepo).mock.calls[1]).toEqual(["Org/Thesis", "größe/v2"]);
    await act(async () => late({ hasTypFiles: true, typFiles: ["old.typ"], totalFiles: 9 }));
    expect(text()).toContain("5 files total");
    await click("Import Repository");
    expect(vi.mocked(api.github.import).mock.calls).toEqual([["Org/Thesis", "größe/v2", "Thesis"]]);
  });

  it("warns about a repository without Typst files, and shows errors until the next try", async () => {
    vi.mocked(api.github.checkRepo).mockResolvedValueOnce({ hasTypFiles: false, typFiles: [], totalFiles: 1, defaultBranch: "trunk" });
    vi.mocked(api.github.import).mockRejectedValueOnce(new Error("Too large"));
    await click("Org/site");
    expect(text()).toContain("This repository has no .typ files.");
    expect(text()).not.toContain("Typst files:");
    await click("Import Repository");
    expect(text()).toContain("Too large");
    expect(button("Import Repository").disabled).toBe(false);
    await click("Back to repo list");
    expect(api.github.repos).toHaveBeenCalledTimes(2);
    vi.mocked(api.github.checkRepo).mockRejectedValueOnce(new Error("No access"));
    await click("Org/Thesis");
    expect(text()).not.toContain("Too large");
    expect(text()).toContain("No access");
    expect(text()).not.toContain("files total");
  });
});
