import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/collaboration/yjs-setup", () => ({ discardCollaborations: vi.fn() }));
vi.mock("@/lib/api", () => {
  class ApiError extends Error {
    status: number;
    code: string | undefined;
    constructor(message: string, status: number, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  return {
    ApiError,
    api: {
      projects: { get: vi.fn() },
      files: { get: vi.fn(), upload: vi.fn(), move: vi.fn(), duplicate: vi.fn() },
    },
  };
});

import { api, ApiError } from "@/lib/api";
import { discardCollaborations } from "@/lib/collaboration/yjs-setup";
import { useProjectStore } from "./projectStore";

const file = (path: string) => ({ path, isDirectory: false }) as never;
const project = (files: string[], mainFile = "main.typ") =>
  ({ id: "p1", files: files.map(file), mainFile }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  useProjectStore.setState({
    currentProject: project(["main.typ"]),
    activeFilePath: "main.typ",
    activeFileContent: "hello",
    shareToken: null,
    templateSlug: null,
    readOnly: false,
  });
});

describe("projectStore file operations", () => {
  it("refreshFiles keeps the active file and its content", async () => {
    vi.mocked(api.projects.get).mockResolvedValue(project(["main.typ", "b.typ"], "b.typ"));
    await useProjectStore.getState().refreshFiles();
    const s = useProjectStore.getState();
    expect(s.currentProject?.files.map((f) => f.path)).toEqual(["main.typ", "b.typ"]);
    expect(s.currentProject?.mainFile).toBe("b.typ");
    expect(s.activeFilePath).toBe("main.typ");
    expect(s.activeFileContent).toBe("hello");
  });

  it("moveFile of the active file opens the new path and discards the old collaboration", async () => {
    vi.mocked(api.files.move).mockResolvedValue({ ok: true, from: "main.typ", to: "new.typ", mainFile: "new.typ" });
    vi.mocked(api.projects.get).mockResolvedValue(project(["new.typ"], "new.typ"));
    vi.mocked(api.files.get).mockResolvedValue({ path: "new.typ", content: "moved" });
    await useProjectStore.getState().moveFile("main.typ", "new.typ");
    expect(discardCollaborations).toHaveBeenCalledWith("p1", "main.typ");
    const s = useProjectStore.getState();
    expect(s.activeFilePath).toBe("new.typ");
    expect(s.activeFileContent).toBe("moved");
  });

  it("uploadFiles retries with overwrite after confirm on 409", async () => {
    vi.mocked(api.projects.get).mockResolvedValue(project(["main.typ"]));
    vi.mocked(api.files.upload)
      .mockRejectedValueOnce(new ApiError("exists", 409))
      .mockResolvedValueOnce({ ok: true, path: "d/a.txt", size: 1 });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("window", { confirm });
    const f = new File(["x"], "a.txt");
    await useProjectStore.getState().uploadFiles("d", [f]);
    expect(confirm).toHaveBeenCalledWith("Replace d/a.txt?");
    expect(api.files.upload).toHaveBeenLastCalledWith("p1", "d/a.txt", f, { overwrite: true });
  });

  it("uploadFiles skips the file when the replace is declined", async () => {
    vi.mocked(api.projects.get).mockResolvedValue(project(["main.typ"]));
    vi.mocked(api.files.upload).mockRejectedValueOnce(new ApiError("exists", 409));
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm });
    await useProjectStore.getState().uploadFiles("", [new File(["x"], "a.txt")]);
    expect(api.files.upload).toHaveBeenCalledTimes(1);
  });
});
