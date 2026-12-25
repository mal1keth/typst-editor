import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type ProjectWithFiles } from "@/lib/api";
import { useProjectStore } from "./projectStore";

const project = (id: string) => ({ id, name: id, mainFile: "main.typ", files: [] }) as unknown as ProjectWithFiles;
const file = (content: string) => ({ path: "main.typ", content });
const store = () => useProjectStore.getState();
const initial = store();

beforeEach(() => {
  useProjectStore.setState(initial, true);
  vi.spyOn(api.projects, "get").mockImplementation(async () => project("own"));
  vi.spyOn(api.files, "get").mockImplementation(async () => file("own\r\ntext"));
  vi.spyOn(api.shared, "project").mockImplementation(async () => ({ ...project("shared"), permission: "write" }));
  vi.spyOn(api.shared, "fileGet").mockImplementation(async () => file("shared"));
  vi.spyOn(api.templates, "project").mockImplementation(
    async () => ({ ...project("tpl"), permission: "read" }) as Awaited<ReturnType<typeof api.templates.project>>,
  );
  vi.spyOn(api.templates, "fileGet").mockImplementation(async () => file("template"));
});
afterEach(() => vi.restoreAllMocks());

describe("projectStore sources", () => {
  it.each([
    ["the visitor's own project", ["own"], "own", "own\ntext", false, "own||"],
    ["a share link that allows writing", ["shared", "tok"], "shared", "shared", false, "shared|tok|"],
    ["a template", ["tpl", undefined, "slug"], "tpl", "template", true, "tpl||slug"],
  ] as const)("loads %s and opens its main file", async (_name, args, id, content, readOnly, loadedKey) => {
    await store().loadProject(args[0], args[1], args[2]);
    expect(store()).toMatchObject({ readOnly, loadedKey, activeFilePath: "main.typ", activeFileContent: content, loadingProject: false });
    expect(store().currentProject?.id).toBe(id);
    const calls = () => [api.projects.get, api.shared.project, api.templates.project].map((f) => vi.mocked(f).mock.calls.length);
    const loaded = calls();
    await store().refreshFiles();
    expect(calls()).toEqual(loaded.map((n) => n * 2));
  });

  it("keeps a share link read-only until it is known to allow writing", async () => {
    vi.mocked(api.shared.project).mockResolvedValue({ ...project("shared"), permission: "read" });
    const loading = store().loadProject("shared", "tok");
    expect(store()).toMatchObject({ readOnly: true, loadingProject: true, currentProject: null });
    await loading;
    expect(store().readOnly).toBe(true);
  });

  it("reports a failed load and never shows an unreadable file as empty", async () => {
    vi.mocked(api.files.get).mockRejectedValue(new Error("gone"));
    await store().loadProject("own");
    expect(store()).toMatchObject({ activeFilePath: "main.typ", activeFileContent: null, openFailures: 1, loadError: null });
    const error = new ApiError("No access", 403);
    vi.mocked(api.projects.get).mockRejectedValue(error);
    await store().loadProject("own");
    expect(store()).toMatchObject({ loadError: error, loadingProject: false, currentProject: null });
  });

  it("changes nothing in a read-only project", async () => {
    const put = vi.spyOn(api.files, "put");
    await store().loadProject("tpl", undefined, "slug");
    await store().saveFile("main.typ", "x");
    expect(put).not.toHaveBeenCalled();
  });
});
