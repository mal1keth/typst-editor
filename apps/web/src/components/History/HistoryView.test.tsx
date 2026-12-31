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

const kept = { tooLarge: false, before: "aa", after: "bb", interrupted: false };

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
    root.render(<HistoryView projectId="p" selectedFile="main.typ" fileFilter={null} onClearFileFilter={() => {}} onSelectFile={() => {}} onRestored={() => {}} onClose={() => {}} {...props} />);
    await settled();
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(api.history, "list").mockResolvedValue([group("g1", "Ann"), group("g2", "Bo")]);
  vi.spyOn(api.history, "forFile").mockResolvedValue([fileEntry]);
  vi.spyOn(api.history, "group").mockImplementation(async (_project, groupId) => ({
    groupId,
    entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff: groupId === "g1" ? diff : null, ...kept }],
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

  it("names everybody who typed in a group, in the list and in one file's history", async () => {
    vi.mocked(api.history.list).mockResolvedValue([{ ...group("g1", "Ann"), others: ["Bo", "Cy"] }]);
    vi.mocked(api.history.forFile).mockResolvedValue([{ ...fileEntry, others: ["Di"] }]);
    await render();
    expect(host.textContent).toContain("Ann, Bo, Cy");
    await render({ fileFilter: "main.typ" });
    expect(host.textContent).toContain("Filed, Di");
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
    await act(async () => late({ groupId: "g1", entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff: diff, ...kept }] }));
    expect(host.textContent).toContain("No diff available");
  });

  it("shows every diff of a group, a removed line of dashes too, and says what was left out", async () => {
    const patch = (hunk: string) => `Index: main.typ\n===\n--- main.typ\t\n+++ main.typ\t\n${hunk}`;
    const unifiedDiff = patch("@@ -1,1 +1,1 @@\n---\n+a\n") + patch("@@ -1,1 +1,1 @@\n-a\n+b\n");
    vi.mocked(api.history.group).mockResolvedValue({ groupId: "g1", entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff, ...kept, tooLarge: true, before: null }] });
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

  it("restores the version before a group, then shows the new entry", async () => {
    const onRestored = vi.fn();
    const revert = vi.spyOn(api.history, "revert").mockResolvedValue({ groupId: "g3", created: false });
    await render({ onRestored });
    // Somebody saved right after the restore: their group comes first, the restore's is shown.
    vi.mocked(api.history.list).mockResolvedValue([group("g4", "Di"), { ...group("g3", "Cy"), source: "revert" }, group("g1", "Ann")]);
    await click("button", "Restore the version before");
    expect(revert).toHaveBeenCalledWith("p", "main.typ", "aa");
    expect(onRestored).toHaveBeenCalledWith("main.typ", false);
    expect(api.history.group).toHaveBeenLastCalledWith("p", "g3", "main.typ");
    expect(host.textContent).toContain("Restored. To undo it, restore the version before.");

    revert.mockRejectedValue(new Error("This version is no longer in the history"));
    await click("button", "Restore this version");
    expect(revert).toHaveBeenLastCalledWith("p", "main.typ", "bb");
    expect(host.textContent).toContain("no longer in the history");
    expect(onRestored).toHaveBeenCalledOnce();
  });

  it("says what the version before is when something else changed the file in between", async () => {
    vi.mocked(api.history.group).mockResolvedValue({ groupId: "g1", entries: [{ filePath: "main.typ", diffType: "modify", unifiedDiff: diff, ...kept, interrupted: true }] });
    await render();
    expect(host.textContent).toContain("before the last part of these changes");
  });

  it("offers a deleted file's last text, found through the file's name in the timeline", async () => {
    const onSelectFile = vi.fn();
    vi.mocked(api.history.list).mockResolvedValue([group("g1", "Ann"), { ...group("g2", "Bo"), changedFiles: [{ path: "a.typ", diffType: "delete" }, { path: "gone.typ", diffType: "delete" }] }]);
    vi.mocked(api.history.group).mockResolvedValue({ groupId: "g2", entries: [{ filePath: "gone.typ", diffType: "delete", unifiedDiff: diff, ...kept, after: null }] });
    await render({ onSelectFile });
    await click("span", "Bo");
    expect(onSelectFile).toHaveBeenLastCalledWith("a.typ");
    await click("button", "−gone.typ");
    expect(onSelectFile).toHaveBeenLastCalledWith("gone.typ");
    await render({ onSelectFile, selectedFile: "gone.typ" });
    expect([...host.querySelectorAll("button")].map((b) => b.textContent).filter((t) => t?.startsWith("Restore"))).toEqual(["Restore the version before"]);
  });
});
