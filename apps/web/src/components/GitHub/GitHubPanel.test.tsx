import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  repos: vi.fn(),
  pullPreview: vi.fn(),
  pull: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: {
    github: {
      status: mocks.status,
      repos: mocks.repos,
      pullPreview: mocks.pullPreview,
      pull: mocks.pull,
      push: mocks.push,
      link: vi.fn(),
      unlink: vi.fn(),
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

async function click(label: string) {
  const b = [...container.querySelectorAll("button")].find((x) => x.textContent === label);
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

beforeEach(() => {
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
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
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
    expect(mocks.pull).toHaveBeenCalledWith("p1", { remoteSha: "sha2", local: "tok0" });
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
    expect(mocks.pull).toHaveBeenCalledWith("p1", { remoteSha: "sha2", local: "tok1" });
  });

  it("asks a generic confirmation when the server has no preview route", async () => {
    mocks.pullPreview.mockRejectedValue(Object.assign(new Error("Not found"), { status: 404 }));
    await mount();
    await click("Pull");
    expect(container.textContent).toContain("Pulling replaces your files with the GitHub version.");
    await click("Pull and replace");
    expect(mocks.pull).toHaveBeenCalledTimes(1);
    expect(mocks.pull.mock.calls[0]).toEqual(["p1", undefined]);
    expect(mocks.pull.mock.calls[0].length).toBe(2);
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
    await setInput(container.querySelector('input[placeholder="Commit message…"]')!, "msg");
    await click("Push");
    const branch = container.querySelector<HTMLInputElement>('input[aria-label="New branch name"]')!;
    expect(branch.value).toMatch(/^typst-editor\/\d{4}-\d{2}-\d{2}-\d{4}$/);
    await setInput(branch, "typst-editor/x");
    await click("Push to new branch");
    expect(mocks.push).toHaveBeenLastCalledWith("p1", "msg", {
      newBranch: "typst-editor/x",
      openPullRequest: true,
    });
    expect(container.textContent).toContain("Pull request #3");
  });
});
