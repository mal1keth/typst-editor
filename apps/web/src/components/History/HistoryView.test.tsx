// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type HistoryFileEntry, type HistoryGroup } from "@/lib/api";
import { HistoryView } from "./HistoryView";

const group = (groupId: string, displayName: string): HistoryGroup => ({
  groupId,
  userId: null,
  displayName,
  avatarUrl: null,
  source: "edit",
  summary: null,
  changedFiles: [{ path: "main.typ", diffType: "modify" }],
  createdAt: "2026-12-01 10:00:00",
  lastEditAt: "2026-12-01 10:00:00",
});
const fileEntry: HistoryFileEntry = {
  groupId: "f1",
  userId: null,
  displayName: "Filed",
  avatarUrl: null,
  source: "file_create",
  diffType: "create",
  createdAt: "2026-12-02 10:00:00",
};
const diff = "--- a\n+++ b\n@@ -1,2 +1,2 @@\n same\n-old\n+new\n\\ No newline at end of file";

let root: Root;
let host: HTMLElement;
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const click = (tag: string, text: string) =>
  act(async () => {
    [...host.querySelectorAll<HTMLElement>(tag)].find((el) => el.textContent === text)!.click();
    await settled();
  });
const render = (props: Partial<Parameters<typeof HistoryView>[0]> = {}) =>
  act(async () => {
    root.render(<HistoryView projectId="p" selectedFile="main.typ" fileFilter={null} onClearFileFilter={() => {}} onClose={() => {}} {...props} />);
    await settled();
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api.history, "list").mockResolvedValue([group("g1", "Ann"), group("g2", "Bo")]);
  vi.spyOn(api.history, "forFile").mockResolvedValue([fileEntry]);
  vi.spyOn(api.history, "group").mockImplementation(async (_project, groupId) => ({
    groupId,
    entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff: groupId === "g1" ? diff : null, tooLarge: false }],
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("HistoryView", () => {
  it("lists every group, selects the first and shows its diff with line numbers", async () => {
    await render();
    expect(host.textContent).toContain("Ann");
    expect(host.textContent).toContain("Bo");
    expect(api.history.group).toHaveBeenLastCalledWith("p", "g1", "main.typ");
    const rows = [...host.querySelectorAll(".font-mono > div")].map((row) =>
      [...row.querySelectorAll("span")].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([[], ["1", "1", " ", "same"], ["2", "", "-", "old"], ["", "2", "+", "new"]]);
  });

  it("loads the diff of a clicked group", async () => {
    await render();
    await click("span", "Bo");
    expect(api.history.group).toHaveBeenLastCalledWith("p", "g2", "main.typ");
    expect(host.textContent).toContain("No diff available");
  });

  it("ignores the answer for a group that is no longer selected", async () => {
    let late!: (detail: Awaited<ReturnType<typeof api.history.group>>) => void;
    vi.mocked(api.history.group).mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    await render();
    expect(host.textContent).toContain("Loading…");
    await click("span", "Bo");
    await act(async () => late({ groupId: "g1", entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff: diff, tooLarge: false }] }));
    expect(host.textContent).toContain("No diff available");
  });

  it("shows every diff of a group, a removed line of dashes too, and says what was left out", async () => {
    const patch = (hunk: string) => `Index: main.typ\n===\n--- main.typ\t\n+++ main.typ\t\n${hunk}`;
    const unifiedDiff = patch("@@ -1,1 +1,1 @@\n---\n+a\n") + patch("@@ -1,1 +1,1 @@\n-a\n+b\n");
    vi.mocked(api.history.group).mockResolvedValue({ groupId: "g1", entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff, tooLarge: true }] });
    await render();
    const rows = [...host.querySelectorAll(".font-mono > div")].map((row) => row.textContent);
    expect(rows).toEqual(["@@ -1,1 +1,1 @@", "1---", "1+a", "@@ -1,1 +1,1 @@", "1-a", "1+b"]);
    expect(host.textContent).toContain("Some of these changes are too large to show");
  });

  it("shows one file's history, and all of it again when the filter is cleared", async () => {
    const onClearFileFilter = vi.fn();
    await render({ fileFilter: "main.typ", onClearFileFilter });
    expect(api.history.forFile).toHaveBeenCalledWith("p", "main.typ");
    expect(host.textContent).toContain("History for main.typ");
    expect(host.textContent).toContain("New File");
    expect(api.history.group).toHaveBeenLastCalledWith("p", "f1", "main.typ");
    await click("button", "Show all");
    expect(onClearFileFilter).toHaveBeenCalledOnce();
    await render({ fileFilter: null, onClearFileFilter });
    expect(host.textContent).toContain("Edit History");
    expect(host.textContent).toContain("Ann");
    expect(api.history.list).toHaveBeenCalledOnce();
  });
});
