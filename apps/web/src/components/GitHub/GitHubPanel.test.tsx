import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  repos: vi.fn(),
  branches: vi.fn(),
  pullPreview: vi.fn(),
  pull: vi.fn(),
  push: vi.fn(),
  pushPreview: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: {
    github: {
      status: mocks.status,
      repos: mocks.repos,
      branches: mocks.branches,
      pullPreview: mocks.pullPreview,
      pull: mocks.pull,
      push: mocks.push,
      pushPreview: mocks.pushPreview,
      link: mocks.link,
      unlink: mocks.unlink,
    },
  },
}));

import { GitHubPanel } from "./GitHubPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const onPullComplete = vi.fn();
const onBeforePush = vi.fn();

async function mount() {
  await act(async () => {
    root.render(<GitHubPanel
        projectId="p1"
        onClose={() => {}}
        onPullComplete={onPullComplete}
        onBeforePush={onBeforePush}
      />);
  });
}

const button = (label: string) => [...container.querySelectorAll("button")].find((x) => x.textContent === label)!;

async function click(label: string) {
  const b = button(label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => {
    b.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function setInput(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

const message = () => dialog()!.querySelector("input")!;
const dialog = () => container.querySelector("dialog");

/** Opens the push dialog and writes the message. */
async function review(text: string) {
  await click("Push…");
  await setInput(message(), text);
}

beforeEach(() => {
  window.HTMLDialogElement.prototype.showModal = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  onPullComplete.mockReset();
  onBeforePush.mockReset();
  onBeforePush.mockResolvedValue(undefined);
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.status.mockResolvedValue({
    linked: true,
    repoFullName: "o/r",
    branch: "main",
    inSync: false,
  });
  mocks.pull.mockResolvedValue({ ok: true, commitSha: "sha2", fileCount: 2 });
  mocks.pushPreview.mockResolvedValue({ files: [{ path: "a.typ", diffType: "modify", unifiedDiff: "@@ -1 +1 @@\n-old\n+new\n", tooLarge: false }], skipped: [] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("GitHubPanel pull", () => {
  it("pulls at once when nothing is unpushed", async () => {
    mocks.pullPreview.mockResolvedValue({
      remoteSha: "sha2",
      localSha: "sha1",
      localToken: "tok0",
      unpushed: [],
    });
    await mount();
    await click("Pull");
    expect(mocks.pull).toHaveBeenCalledWith("p1", expect.objectContaining({ remoteSha: "sha2", localToken: "tok0" }), undefined);
    expect(onPullComplete).toHaveBeenCalled();
  });

  it("saves pending editor text before asking for the preview", async () => {
    const order: string[] = [];
    onBeforePush.mockImplementation(async () => {
      order.push("save");
    });
    mocks.pullPreview.mockImplementation(async () => {
      order.push("preview");
      return { remoteSha: "sha2", localSha: "sha1", localToken: "t", unpushed: [] };
    });
    await mount();
    await click("Pull");
    expect(order).toEqual(["save", "preview"]);
  });

  it("re-runs the preview and shows the server message after a 409 from pull", async () => {
    mocks.pullPreview.mockResolvedValue({
      remoteSha: "sha2",
      localSha: "sha1",
      localToken: "tok0",
      unpushed: [],
    });
    mocks.pull.mockRejectedValueOnce(
      Object.assign(new Error("Your files changed since the preview"), { status: 409 })
    );
    await mount();
    await click("Pull");
    expect(mocks.pullPreview).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Your files changed since the preview");
  });

  it("lists unpushed files and pulls only after confirming", async () => {
    mocks.pullPreview.mockResolvedValue({
      remoteSha: "sha2",
      localSha: "sha1",
      localToken: "tok1",
      unpushed: [
        { path: "main.typ", action: "update" },
        { path: "old.typ", action: "delete" },
      ],
    });
    await mount();
    await click("Pull");
    expect(container.textContent).toContain("not on GitHub");
    expect(container.textContent).toContain("main.typ (replaced)");
    expect(container.textContent).toContain("old.typ (removed)");
    await click("Cancel");
    expect(mocks.pull).not.toHaveBeenCalled();
    await click("Pull");
    await click("Pull and replace");
    expect(mocks.pull).toHaveBeenCalledWith("p1", expect.objectContaining({ remoteSha: "sha2", localToken: "tok1" }), undefined);
  });

  it("switches the branch, and asks first when that replaces something", async () => {
    const seen = { remoteSha: "s", localSha: "l", localToken: "t", unpushed: [] as object[] };
    mocks.branches.mockResolvedValue(["main", "feat/x"]);
    mocks.pullPreview.mockResolvedValueOnce(seen);
    await mount();
    await click("Change branch");
    await click("main");
    expect(mocks.pullPreview).not.toHaveBeenCalled();
    await click("Change branch");
    await click("feat/x");
    expect(mocks.branches).toHaveBeenCalledWith("o/r", 1);
    expect(mocks.pullPreview).toHaveBeenLastCalledWith("p1", "feat/x");
    expect(mocks.pull).toHaveBeenLastCalledWith("p1", seen, "feat/x");

    const asked = { ...seen, unpushed: [{ path: "a.typ", action: "update" }] };
    mocks.pullPreview.mockResolvedValue(asked);
    mocks.pull.mockClear();
    await click("Change branch");
    await click("feat/x");
    expect(container.textContent).toContain("Switching to feat/x replaces them");
    expect(mocks.pull).not.toHaveBeenCalled();
    mocks.pull.mockRejectedValueOnce(Object.assign(new Error("Your files changed since the preview"), { status: 409 }));
    await click("Switch and replace");
    expect(mocks.pullPreview).toHaveBeenLastCalledWith("p1", "feat/x");
    await click("Switch and replace");
    expect(mocks.pull.mock.calls).toEqual([["p1", asked, "feat/x"], ["p1", asked, "feat/x"]]);
  });

  it("reads the link again when another tab switched it", async () => {
    mocks.pullPreview.mockResolvedValue({ remoteSha: "s", localToken: "t", unpushed: [] });
    mocks.pull.mockRejectedValueOnce(Object.assign(new Error("switched meanwhile"), { status: 412 }));
    await mount();
    mocks.status.mockResolvedValue({ linked: true, repoFullName: "o/r", branch: "other", inSync: true });
    await click("Pull");
    expect(container.textContent).toContain("switched meanwhile");
    expect(container.textContent).toContain("Branch: other");
  });

  it("offers no other branch while a pull runs", async () => {
    mocks.branches.mockResolvedValue(["main", "feat/x"]);
    mocks.pullPreview.mockReturnValue(new Promise(() => {}));
    await mount();
    await click("Change branch");
    expect(button("feat/x")).toBeDefined();
    await click("Pull");
    expect(button("feat/x")).toBeUndefined();
  });
});

describe("GitHubPanel push", () => {
  it("offers a new branch after a 409 and shows the pull request", async () => {
    mocks.push
      .mockRejectedValueOnce(
        Object.assign(new Error("Remote has new commits. Pull first."), { status: 409 }),
      )
      .mockResolvedValueOnce({
        ok: true,
        commitSha: "c1",
        changedFiles: 1,
        deletedFiles: 0,
        branch: "typst-editor/x",
        pullRequestUrl: "https://github.com/o/r/pull/3",
        pullRequestNumber: 3,
      });
    await mount();
    await review("msg");
    await click("Push");
    expect(dialog()).toBeNull();
    const branch = container.querySelector<HTMLInputElement>('input[aria-label="New branch name"]')!;
    expect(branch.value).toMatch(/^typst-editor\/\d{4}-\d{2}-\d{2}-\d{4}$/);
    await setInput(branch, "typst-editor/x");
    await click("Push to new branch");
    expect(mocks.push).toHaveBeenLastCalledWith("p1", "main", "msg", {
      newBranch: "typst-editor/x",
      openPullRequest: true,
    });
    expect(container.textContent).toContain("Pull request #3");
  });

  it("pushes on Enter, clears the message and leaves the form usable after a failure", async () => {
    await mount();
    await click("Push…");
    expect(button("Push").disabled).toBe(true);
    const enter = () => act(async () => void dialog()!.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    await enter();
    expect(mocks.push).not.toHaveBeenCalled();
    await setInput(message(), " msg ");
    mocks.push.mockRejectedValueOnce(new Error("GitHub is down"));
    await click("Push");
    expect(container.textContent).toContain("GitHub is down");
    let finish!: (result: object) => void;
    mocks.push.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await enter();
    await enter();
    expect(container.textContent).not.toContain("GitHub is down");
    expect(button("Push…").getAttribute("aria-busy")).toBe("true");
    expect(button("Cancel").disabled).toBe(true);
    const escape = new window.Event("cancel", { cancelable: true });
    await act(async () => void dialog()!.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(button("Pull").disabled).toBe(true);
    await act(async () => finish({}));
    const pushed = mocks.push.mock.calls.map(([project, branch, message, options]) => [project, branch, message, options]);
    expect(pushed).toEqual([["p1", "main", "msg", undefined], ["p1", "main", "msg", undefined]]);
    // Once more before the comparison.
    expect(onBeforePush).toHaveBeenCalledTimes(3);
    expect(mocks.status).toHaveBeenCalledTimes(3);
    expect(dialog()).toBeNull();
    await click("Push…");
    expect(message().value).toBe("");
  });

  it("shows what is new, changed and deleted, each with its difference", async () => {
    const file = (path: string, diffType: string, unifiedDiff: string | null, tooLarge = false) => ({ path, diffType, unifiedDiff, tooLarge });
    mocks.pushPreview.mockResolvedValueOnce({
      files: [
        file("a.typ", "modify", "@@ -1 +1 @@\n-old\n+new\n"),
        file("b/pic.png", "create", null),
        file("c.csv", "create", null, true),
        file("d.typ", "delete", "@@ -1 +0,0 @@\n-gone\n"),
        file("e.typ", "modify", "--- e.typ\n+++ e.typ\n"),
      ],
      skipped: ["video.mp4"],
    });
    await mount();
    await click("Push…");
    const text = () => dialog()!.textContent!;
    const pick = (path: string) =>
      act(async () => [...dialog()!.querySelectorAll("li button")].find((b) => b.textContent!.startsWith(path))!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect([...dialog()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["a.typchanged", "b/pic.pngnew", "c.csvnew", "d.typdeleted", "e.typchanged"]);
    expect(text()).toContain("Push 5 files to main");
    expect(text()).toContain("not pushed: video.mp4");
    expect(text()).toContain("-old");
    await pick("b/pic.png");
    expect(text()).toContain("No diff available");
    await pick("c.csv");
    expect(text()).toContain("This change is too large to show");
    await pick("d.typ");
    expect(text()).toContain("-gone");
    expect(text()).not.toContain("Only the line endings");
    await pick("e.typ");
    expect(text()).toContain("Only the line endings of this file change.");
    await click("Cancel");
    expect(dialog()).toBeNull();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("says when there is nothing to push, and why the changes can't be listed", async () => {
    mocks.pushPreview.mockResolvedValueOnce({ files: [], skipped: [] });
    await mount();
    await click("Push…");
    expect(container.textContent).toContain("Nothing to push");
    mocks.pushPreview.mockResolvedValueOnce({ files: [], skipped: ["video.mp4"] });
    await click("Push…");
    expect(container.textContent).toContain("Too large for GitHub: video.mp4");
    mocks.pushPreview.mockRejectedValueOnce(new Error("Could not list the changes: boom"));
    await click("Push…");
    expect(container.textContent).toContain("Could not list the changes: boom");
    expect(container.textContent).not.toContain("Nothing to push");
    expect(dialog()).toBeNull();
  });

  it("closes the new-branch form on Cancel, and when pulling first", async () => {
    mocks.push.mockRejectedValue(Object.assign(new Error(""), { status: 409 }));
    mocks.pullPreview.mockResolvedValue({ remoteSha: "s", localToken: "t", unpushed: [{ path: "a.typ", action: "replace" }] });
    await mount();
    await review("msg");
    await click("Push");
    expect(dialog()).toBeNull();
    expect(container.textContent).toContain("GitHub has new commits since your last pull.");
    expect(container.textContent).toContain("Open a pull request into main");
    await click("Cancel");
    expect(container.querySelector('input[aria-label="New branch name"]')).toBeNull();
    await click("Push…");
    await click("Push");
    await click("Pull first");
    expect(container.querySelector('input[aria-label="New branch name"]')).toBeNull();
    expect(container.textContent).toContain("1 file has changes that are not on GitHub.");
    await click("Cancel");
    expect(container.textContent).not.toContain("not on GitHub.");
    expect(mocks.pull).not.toHaveBeenCalled();
  });
});

describe("GitHubPanel link", () => {
  it("links the chosen repository, pulls it, and unlinks it after asking", async () => {
    mocks.status.mockResolvedValueOnce({ linked: false });
    mocks.repos.mockResolvedValue([{ fullName: "o/r" }, { fullName: "o/s", defaultBranch: "trunk" }]);
    mocks.pullPreview.mockResolvedValue({ remoteSha: "s", localToken: "t", unpushed: [] });
    await mount();
    expect(button("Link & Pull")).toBeUndefined();
    await click("o/r");
    await click("Choose another");
    await click("o/s");
    await click("Link & Pull");
    expect(mocks.link.mock.calls).toEqual([["p1", "o/s", "trunk"]]);
    expect(mocks.pull).toHaveBeenCalledTimes(1);
    expect(onPullComplete).toHaveBeenCalledTimes(1);
    expect(button("Pull").disabled).toBe(false);
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    await click("Unlink from GitHub");
    expect(mocks.unlink).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    mocks.unlink.mockRejectedValueOnce(new Error("no"));
    await click("Unlink from GitHub");
    expect(container.textContent).toContain("no");
    mocks.status.mockResolvedValue({ linked: false });
    await click("Unlink from GitHub");
    expect(button("Link & Pull")).toBeDefined();
  });

  it("offers a retry when GitHub can't be asked", async () => {
    mocks.status.mockResolvedValueOnce({ linked: true, repoFullName: "o/r", branch: "main", error: "No access" });
    await mount();
    expect(container.textContent).toContain("No access");
    expect(button("Pull")).toBeUndefined();
    await click("Retry");
    expect(container.textContent).toContain("Out of sync");
    expect(button("Pull")).toBeDefined();
  });
});
