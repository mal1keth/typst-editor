import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({
  api: { files: { get: vi.fn(), delete: vi.fn() }, projects: { get: vi.fn() } },
  ApiError: class extends Error {
    status = 404;
  },
}));

import { api, ApiError } from "@/lib/api";
import { useProjectStore } from "./projectStore";

const get = api.files.get as unknown as ReturnType<typeof vi.fn>;

interface Deferred {
  resolve: (content: string) => void;
  reject: (e: unknown) => void;
}

/** Makes `files.get(_, path)` return a promise the test settles by hand. */
function defer(): Record<string, Deferred> {
  const byPath: Record<string, Deferred> = {};
  get.mockImplementation(
    (_id: string, path: string) =>
      new Promise((resolve, reject) => {
        byPath[path] = { resolve: (content) => resolve({ content }), reject };
      }),
  );
  return byPath;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  get.mockReset();
  useProjectStore.setState({
    currentProject: { id: "p1", name: "P", mainFile: "a", files: [] } as never,
    shareToken: null,
    templateSlug: null,
    activeFilePath: "a",
    activeFileContent: "A",
    openSeq: 0,
  } as never);
});

describe("projectStore latest open wins", () => {
  it("openFileInstant after a pending openFile keeps the instant file", async () => {
    const d = defer();
    const pending = useProjectStore.getState().openFile("b");
    await tick();
    useProjectStore.getState().openFileInstant("c", "C");
    d.b.resolve("B");
    await pending;
    const s = useProjectStore.getState();
    expect(s.activeFilePath).toBe("c");
    expect(s.activeFileContent).toBe("C");
  });

  it("an earlier openFile resolving after a later one is dropped", async () => {
    const d = defer();
    const b = useProjectStore.getState().openFile("b");
    const c = useProjectStore.getState().openFile("c");
    await tick();
    d.c.resolve("C");
    await c;
    d.b.resolve("B");
    await b;
    const s = useProjectStore.getState();
    expect(s.activeFilePath).toBe("c");
    expect(s.activeFileContent).toBe("C");
  });

  it("a late rejection of an earlier open does not override the latest", async () => {
    const d = defer();
    const b = useProjectStore.getState().openFile("b");
    const c = useProjectStore.getState().openFile("c");
    await tick();
    d.c.resolve("C");
    await c;
    d.b.reject(new Error("boom"));
    await b;
    const s = useProjectStore.getState();
    expect(s.activeFilePath).toBe("c");
    expect(s.activeFileContent).toBe("C");
  });

  it("deleting the open file leaves one opened meanwhile alone", async () => {
    const d = defer();
    let deleted!: () => void;
    vi.mocked(api.files.delete).mockReturnValue(new Promise((resolve) => (deleted = () => resolve({} as never))));
    const deleting = useProjectStore.getState().deleteFile("a");
    const b = useProjectStore.getState().openFile("b");
    deleted();
    await deleting;
    d.b.resolve("B");
    await b;
    expect(useProjectStore.getState()).toMatchObject({ activeFilePath: "b", activeFileContent: "B" });
  });

  it("closes a file that is gone, and reads the file list again", async () => {
    get.mockRejectedValue(new ApiError("File not found", 404));
    vi.mocked(api.projects.get).mockResolvedValue({ files: [{ path: "c" }], mainFile: "a" } as never);
    await useProjectStore.getState().openFile("b");
    expect(useProjectStore.getState()).toMatchObject({ activeFilePath: null, currentProject: { files: [{ path: "c" }] } });
  });

  it("openSeq increases by one per open call", async () => {
    const d = defer();
    const start = (useProjectStore.getState() as unknown as { openSeq: number }).openSeq;
    const seq = () => (useProjectStore.getState() as unknown as { openSeq: number }).openSeq;
    expect(start).toBe(0);
    const b = useProjectStore.getState().openFile("b");
    expect(seq()).toBe(1);
    useProjectStore.getState().openFileInstant("c", "C");
    expect(seq()).toBe(2);
    const e = useProjectStore.getState().openFile("e");
    expect(seq()).toBe(3);
    await tick();
    d.b.resolve("B");
    d.e.resolve("E");
    await Promise.all([b, e]);
  });
});
