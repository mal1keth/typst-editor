// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, type LatexImport } from "@/lib/api";
import { useAuthStore } from "@/stores/authStore";
import { ProjectList } from "./ProjectList";

let root: Root;
let host: HTMLElement;
const onOpenProject = vi.fn();

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api.projects, "list").mockResolvedValue({ owned: [], collaborated: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <ProjectList onOpenProject={onOpenProject} />
      </MemoryRouter>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  onOpenProject.mockClear();
  vi.unstubAllGlobals();
});

async function pick(label: "LaTeX file" | "Zip file") {
  const file = new File(["x"], "paper.tex");
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  return file;
}
const importsAs = (report: string[]) =>
  vi
    .spyOn(api.projects, "importLatex")
    .mockResolvedValue({ id: "p1", name: "On x", report } as unknown as LatexImport);
const openButton = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Open document");

it("opens a LaTeX document that converted whole", async () => {
  const send = importsAs([]);
  const file = await pick("LaTeX file");
  expect(send).toHaveBeenCalledWith(file, undefined);
  expect(onOpenProject).toHaveBeenCalledWith("p1");
});

it("lists what was not converted before the document opens", async () => {
  importsAs(["The command `\\strange` (main.tex, line 7)", "The environment `tikzpicture`"]);
  // The first document moves the form on the page.
  vi.mocked(api.projects.list).mockResolvedValue({
    owned: [{ id: "p1", name: "On x", updatedAt: "2026-01-01 00:00:00" }],
    collaborated: [],
  } as never);
  await pick("LaTeX file");
  expect(onOpenProject).not.toHaveBeenCalled();
  expect([...host.querySelectorAll("[role=group] li")].map((li) => li.textContent)).toEqual([
    "The command \\strange (main.tex, line 7)",
    "The environment tikzpicture",
  ]);
  expect(document.activeElement).toBe(openButton());
  await act(async () => openButton()!.click());
  expect(onOpenProject).toHaveBeenCalledWith("p1");
});

it("replaces the report of the last import with the error of the next", async () => {
  importsAs(["The environment `tikzpicture`"]);
  await pick("LaTeX file");
  vi.mocked(api.projects.importLatex).mockRejectedValue(new ApiError("No LaTeX document found", 400));
  await pick("LaTeX file");
  expect(openButton()).toBeUndefined();
  expect(host.textContent).toContain("No LaTeX document found");
});

it("opens an imported zip, unless the user has left the page", async () => {
  const send = vi.spyOn(api.projects, "importZip").mockResolvedValue({ id: "p2" } as never);
  await pick("Zip file");
  expect(onOpenProject).toHaveBeenCalledWith("p2");
  onOpenProject.mockClear();
  let finish: (project: never) => void = () => {};
  send.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await pick("Zip file");
  await act(async () => root.render(null));
  await act(async () => finish({ id: "p3" } as never));
  expect(onOpenProject).not.toHaveBeenCalled();
});

const running = { id: "i1", name: "Thesis", repo: "o/thesis", error: null };

/** Shows the list again, to an account with GitHub. */
async function withGithub(...answers: object[][]) {
  vi.useFakeTimers();
  const imports = vi.spyOn(api.github, "imports");
  for (const answer of answers) imports.mockResolvedValueOnce(answer as never);
  await act(async () => useAuthStore.setState({ user: { isGuest: false, hasGithub: true } as never }));
  return imports;
}
const poll = () => act(async () => void (await vi.advanceTimersByTimeAsync(1500)));

it("shows a running import, and the document once it is done", async () => {
  try {
    const imports = await withGithub([running]);
    expect(host.textContent).toContain("Importing from o/thesis…");
    expect(host.textContent).not.toContain("Nothing here yet");
    imports.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
    await poll();
    expect(host.textContent).toContain("Importing from o/thesis…");
    vi.mocked(api.projects.list).mockResolvedValue({ owned: [{ id: "i1", name: "Thesis", updatedAt: "2026-01-01 00:00:00" }], collaborated: [] } as never);
    await poll();
    expect(host.textContent).not.toContain("Importing");
    expect(host.querySelector('a[href="/p/i1"]')).not.toBeNull();
    expect(onOpenProject).not.toHaveBeenCalled();
    await poll();
    expect(imports).toHaveBeenCalledTimes(3);
  } finally {
    useAuthStore.setState({ user: null });
    vi.useRealTimers();
  }
});

it("says why an import failed until that is dismissed", async () => {
  try {
    await withGithub([running], [{ ...running, error: "No access" }]);
    const dismiss = vi.spyOn(api.github, "dismissImport").mockResolvedValue({ ok: true });
    await poll();
    expect(host.textContent).toContain("Import of o/thesis failed: No access");
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Dismiss")!.click());
    expect(dismiss).toHaveBeenCalledWith("i1");
    expect(host.textContent).not.toContain("o/thesis");
  } finally {
    useAuthStore.setState({ user: null });
    vi.useRealTimers();
  }
});

it("opens the document of the import started here when it is done", async () => {
  try {
    const imports = await withGithub([]);
    vi.spyOn(api.github, "repos").mockResolvedValue([{ fullName: "o/thesis", name: "thesis", owner: "o", private: false, defaultBranch: "main" }]);
    vi.spyOn(api.github, "checkRepo").mockResolvedValue({ hasTypFiles: true, typFiles: ["a.typ"], totalFiles: 1, defaultBranch: "main" });
    vi.spyOn(api.github, "import").mockResolvedValue({ ok: true, projectId: "i1", projectName: "Thesis" });
    for (const label of ["Import from GitHub", "o/thesis", "Import Repository"])
      await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
    expect(host.textContent).toContain("Importing from o/thesis…");
    expect(onOpenProject).not.toHaveBeenCalled();
    // Failed, and dismissed in another tab: there is nothing to open.
    imports.mockResolvedValueOnce([]);
    await poll();
    expect(host.textContent).not.toContain("Importing");
    expect(onOpenProject).not.toHaveBeenCalled();

    for (const label of ["Import from GitHub", "o/thesis", "Import Repository"])
      await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
    vi.mocked(api.projects.list).mockResolvedValue({ owned: [{ id: "i1", name: "Thesis", updatedAt: "2026-01-01 00:00:00" }], collaborated: [] } as never);
    imports.mockResolvedValueOnce([]);
    await poll();
    expect(onOpenProject).toHaveBeenCalledWith("i1");
  } finally {
    useAuthStore.setState({ user: null });
    vi.useRealTimers();
  }
});
