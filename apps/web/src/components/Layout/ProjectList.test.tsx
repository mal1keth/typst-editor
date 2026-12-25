// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, type LatexImport, type ProjectWithRole } from "@/lib/api";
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
const importsAs = (report: string[], documents: string[] = []) =>
  vi
    .spyOn(api.projects, "importLatex")
    .mockResolvedValue({ id: "p1", name: "On x", report, documents } as unknown as LatexImport);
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

it("imports the other documents of a zip one by one, and goes on after a failure", async () => {
  const send = importsAs([], ["a/main.tex", "b/main.tex", "c.tex"]);
  const file = await pick("LaTeX file");
  expect(onOpenProject).not.toHaveBeenCalled();
  const items = () => [...host.querySelectorAll("[role=group] li")].map((li) => li.textContent);
  const press = (label: string) =>
    act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());

  const list = vi.mocked(api.projects.list);
  list.mockClear();
  send.mockResolvedValueOnce({ id: "p2", name: "On x (a/main)", report: ["x"], documents: [] } as never);
  await press("Import this one too");
  expect(send).toHaveBeenLastCalledWith(file, undefined, "a/main.tex");
  expect(items()[0]).toMatch(/^a\/main\.tex Imported as “On x \(a\/main\)”\. Its import-report\.md/);
  expect(list).toHaveBeenCalledTimes(1);

  let fail: (error: Error) => void = () => {};
  send.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
  send.mockResolvedValueOnce({ id: "p4", name: "Notes (c)", report: [], documents: [] } as never);
  await press("Import all");
  const status = () => host.querySelector("[role=group] [role=status]")!;
  expect([status().textContent, document.activeElement]).toEqual(["Importing 1 of 2… Keep this page open.", status()]);
  // One at a time.
  await press("Import this one too");
  expect(send).toHaveBeenCalledTimes(3);
  await act(async () => fail(new ApiError("The LaTeX source is too large to convert", 400)));
  expect(send.mock.calls.slice(2).map((c) => c[2])).toEqual(["b/main.tex", "c.tex"]);
  expect(status().textContent).toBe("1 of 2 imported. Failed: b/main.tex.");
  expect(items().slice(1)).toEqual([
    "b/main.tex Could not be imported. The LaTeX source is too large to convert Import this one too",
    "c.tex Imported as “Notes (c)”. ",
  ]);
  expect(list).toHaveBeenCalledTimes(3);
});

it("stops importing the other documents at a limit, and when the page is left", async () => {
  const send = importsAs([], ["a.tex", "b.tex"]);
  await pick("LaTeX file");
  const all = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Import all")!;
  send.mockRejectedValueOnce(new ApiError("Too much data written recently", 429));
  await act(async () => all().click());
  expect(send).toHaveBeenCalledTimes(2);

  let done: (project: never) => void = () => {};
  send.mockReturnValueOnce(new Promise((resolve) => (done = resolve)));
  await act(async () => all().click());
  await act(async () => root.unmount());
  await act(async () => done({ id: "p2", name: "On x (a)", report: [], documents: [] } as never));
  expect(send).toHaveBeenCalledTimes(3);
});

it("goes on with the other documents after the only project is deleted", async () => {
  const owned: ProjectWithRole[] = [{ id: "p1", name: "On x" } as ProjectWithRole];
  vi.mocked(api.projects.list).mockImplementation(async () => ({ owned: [...owned], collaborated: [] }));
  vi.spyOn(api.projects, "delete").mockResolvedValue({ ok: true } as never);
  vi.stubGlobal("confirm", () => true);
  const send = importsAs([], ["a.tex", "b.tex"]);
  await pick("LaTeX file");
  const press = (label: string) =>
    act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
  owned.length = 0;
  await press("Delete");
  expect(openButton()).toBeUndefined();
  send.mockImplementation(async (_file, _name, path) => {
    owned.push({ id: path, name: path } as ProjectWithRole);
    return { id: path, name: path, report: [], documents: [] } as never;
  });
  await press("Import all");
  expect(host.querySelector("[role=group] [role=status]")!.textContent).toBe("2 of 2 imported.");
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
