import "@/test/dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { JumpTarget } from "@/lib/jump";
import { useProjectStore } from "@/stores/projectStore";
import { useSourceJump } from "./useSourceJump";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type Result = ReturnType<typeof useSourceJump>;

const roots: Root[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
});

async function setup() {
  useProjectStore.setState({
    currentProject: { id: "p1", name: "P", mainFile: "a", files: [] } as never,
    shareToken: null,
    templateSlug: null,
    activeFilePath: "a",
    activeFileContent: "A",
  } as never);
  let answer!: (t: JumpTarget | null) => void;
  const jumpFromClick = vi.fn(
    () =>
      new Promise<JumpTarget | null>((r) => {
        answer = r;
      }),
  );
  const handleOpenFile = vi.fn();
  const locateCursor = vi.fn(async () => []);
  const allFiles = [{ path: "a" }, { path: "b" }, { path: "c" }];
  const out: { current: Result | null } = { current: null };
  function Probe() {
    out.current = useSourceJump({
      jumpFromClick,
      locateCursor,
      allFiles,
      activeFilePath: "a",
      handleOpenFile,
      narrow: false,
      showHistory: false,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  await act(async () => root.render(createElement(Probe)));
  return { out, handleOpenFile, answer: (t: JumpTarget | null) => answer(t) };
}

const target: JumpTarget = { kind: "file", path: "b", offset: 3, compiledText: "BB" } as JumpTarget;

describe("useSourceJump open race", () => {
  it("control: with no open in between, the answer opens the file once", async () => {
    const h = await setup();
    await act(async () => h.out.current!.onPageClick!({ page: 0, x: 1, y: 2 } as never, "mouse", 1));
    await act(async () => h.answer(target));
    expect(h.handleOpenFile).toHaveBeenCalledTimes(1);
    expect(h.handleOpenFile).toHaveBeenCalledWith("b", "BB");
  });

  it("opens a file that is still loading with the compiled text", async () => {
    const h = await setup();
    useProjectStore.setState({ activeFilePath: "a", activeFileContent: null });
    await act(async () => h.out.current!.jumpToSource({ path: "a", offset: 0, compiledText: "AA", focus: false }));
    expect(h.handleOpenFile).toHaveBeenCalledWith("a", "AA");
  });

  it("drops the answer when openFileInstant ran in between", async () => {
    const h = await setup();
    await act(async () => h.out.current!.onPageClick!({ page: 0, x: 1, y: 2 } as never, "mouse", 1));
    act(() => useProjectStore.getState().openFileInstant("c", "C"));
    await act(async () => h.answer(target));
    expect(h.handleOpenFile).not.toHaveBeenCalled();
    expect(h.out.current!.jumpTo).toBeNull();
  });

  it("drops the answer when openFile ran in between", async () => {
    const h = await setup();
    await act(async () => h.out.current!.onPageClick!({ page: 0, x: 1, y: 2 } as never, "mouse", 1));
    await act(async () => {
      await useProjectStore.getState().openFile("c");
    });
    await act(async () => h.answer(target));
    expect(h.handleOpenFile).not.toHaveBeenCalled();
    expect(h.out.current!.jumpTo).toBeNull();
  });
});
