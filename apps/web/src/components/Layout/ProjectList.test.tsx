// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, type LatexImport } from "@/lib/api";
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

async function importLatex(report: string[]) {
  const file = new File(["x"], "paper.tex");
  const send = vi
    .spyOn(api.projects, "importLatex")
    .mockResolvedValue({ id: "p1", name: "On x", report } as unknown as LatexImport);
  const input = host.querySelector<HTMLInputElement>('input[aria-label="LaTeX file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(send).toHaveBeenCalledWith(file, undefined);
}

it("opens a LaTeX document that converted whole", async () => {
  await importLatex([]);
  expect(onOpenProject).toHaveBeenCalledWith("p1");
});

it("lists what was not converted before the document opens", async () => {
  await importLatex(["The command `\\strange` (main.tex, line 7)", "The environment `tikzpicture`"]);
  expect(onOpenProject).not.toHaveBeenCalled();
  expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "The command \\strange (main.tex, line 7)",
    "The environment tikzpicture",
  ]);
  const open = [...host.querySelectorAll("button")].find((b) => b.textContent === "Open document")!;
  await act(async () => open.click());
  expect(onOpenProject).toHaveBeenCalledWith("p1");
});
