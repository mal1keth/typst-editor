// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, type LatexImport } from "@/lib/api";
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
