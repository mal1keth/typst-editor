import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Collaborator } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  sharesList: vi.fn(),
  sharesRevoke: vi.fn(),
  sharesCreate: vi.fn(),
  collabList: vi.fn(),
  collabRemove: vi.fn(),
  pdfGet: vi.fn(),
  pdfStore: vi.fn(),
  pdfRemove: vi.fn(),
  makePdf: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: {
    shares: { list: mocks.sharesList, revoke: mocks.sharesRevoke, create: mocks.sharesCreate },
    collaborators: { list: mocks.collabList, remove: mocks.collabRemove },
    pdfLink: { get: mocks.pdfGet, store: mocks.pdfStore, remove: mocks.pdfRemove },
  },
}));

import { ShareDialog } from "./ShareDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const person = (over: Partial<Collaborator> = {}): Collaborator => ({
  userId: "u 1",
  displayName: "Ada Lovelace",
  avatarUrl: null,
  githubLogin: "ada",
  permission: "write",
  addedViaShareLink: "link-1",
  createdAt: "2026-01-01T00:00:00Z",
  ...over,
});

let container: HTMLElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(<ShareDialog projectId="p1" makePdf={mocks.makePdf} onClose={() => {}} />);
  });
}

async function click(label: string) {
  const b = [...container.querySelectorAll("button")].find((x) => x.textContent === label);
  if (!b) throw new Error(`no button ${label}`);
  await act(async () => {
    b.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.sharesList.mockResolvedValue([]);
  mocks.sharesRevoke.mockResolvedValue({ ok: true });
  mocks.collabRemove.mockResolvedValue({ ok: true });
  mocks.pdfGet.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ShareDialog people with access", () => {
  it("renders rows", async () => {
    mocks.collabList.mockResolvedValue([person()]);
    await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("People with access");
    expect(text).toContain("Ada Lovelace");
    expect(text).toContain("@ada");
    expect(text).toContain("write");
    expect(text).toContain("Joined through a link");
  });

  it("shows the empty text", async () => {
    mocks.collabList.mockResolvedValue([]);
    await mount();
    expect(container.textContent).toContain("Only you have access.");
  });

  it("confirms, removes and reloads both lists", async () => {
    mocks.collabList.mockResolvedValue([person()]);
    await mount();
    await click("Remove");
    expect(mocks.collabRemove).not.toHaveBeenCalled();
    await click("Confirm remove");
    expect(mocks.collabRemove).toHaveBeenCalledWith("p1", "u 1");
    expect(mocks.collabList).toHaveBeenCalledTimes(2);
    expect(mocks.sharesList).toHaveBeenCalledTimes(2);
  });

  it("shows the error when remove fails", async () => {
    mocks.collabList.mockResolvedValue([person()]);
    mocks.collabRemove.mockRejectedValue(new Error("Forbidden"));
    await mount();
    await click("Remove");
    await click("Confirm remove");
    expect(container.textContent).toContain("Forbidden");
  });

  it("hides the section when the list fails", async () => {
    mocks.collabList.mockRejectedValue(new Error("Not found"));
    await mount();
    expect(container.textContent).not.toContain("People with access");
  });

  it("warns on link revoke and reloads people", async () => {
    mocks.collabList.mockResolvedValue([]);
    mocks.sharesList.mockResolvedValue([
      { id: "s1", token: "t", permission: "read", useCount: 0, isActive: true },
    ]);
    await mount();
    await click("Revoke");
    expect(container.textContent).toContain("People who joined through this link lose access.");
    await click("Confirm revoke");
    expect(mocks.sharesRevoke).toHaveBeenCalledWith("p1", "s1");
    expect(mocks.collabList).toHaveBeenCalledTimes(2);
  });

  it("warns on remove when the person's link is still active", async () => {
    mocks.collabList.mockResolvedValue([person()]);
    mocks.sharesList.mockResolvedValue([
      { id: "link-1", token: "t", permission: "write", useCount: 1, isActive: true },
    ]);
    await mount();
    expect(container.textContent).not.toContain("still active");
    await click("Remove");
    expect(container.textContent).toContain(
      "They joined through a link that is still active: anyone with it can still open the project. Revoke the link to stop that.",
    );
  });

  it("does not warn on remove when the link is gone", async () => {
    mocks.collabList.mockResolvedValue([person()]);
    mocks.sharesList.mockResolvedValue([
      { id: "other", token: "t", permission: "write", useCount: 1, isActive: true },
    ]);
    await mount();
    await click("Remove");
    expect(container.textContent).not.toContain("still active");
  });
  it("offers Remove and Remove and revoke the link, with the count of others", async () => {
    mocks.collabList.mockResolvedValue([
      person(),
      person({ userId: "u2", displayName: "Bob" }),
      person({ userId: "u3", displayName: "Cy" }),
      person({ userId: "u4", displayName: "Di", addedViaShareLink: "other" }),
    ]);
    mocks.sharesList.mockResolvedValue([
      { id: "link-1", token: "t", permission: "write", useCount: 3, isActive: true },
    ]);
    await mount();
    await click("Remove");
    expect(container.textContent).toContain("Revoking it also removes 2 other people who joined through it.");
    await click("Remove");
    expect(mocks.collabRemove).toHaveBeenCalledWith("p1", "u 1");
    expect(mocks.sharesRevoke).not.toHaveBeenCalled();
  });

  it("says person for one other and revokes the link after removing", async () => {
    mocks.collabList.mockResolvedValue([person(), person({ userId: "u2", displayName: "Bob" })]);
    mocks.sharesList.mockResolvedValue([
      { id: "link-1", token: "t", permission: "write", useCount: 2, isActive: true },
    ]);
    await mount();
    await click("Remove");
    expect(container.textContent).toContain("Revoking it also removes 1 other person who joined through it.");
    await click("Remove and revoke the link");
    expect(mocks.collabRemove).toHaveBeenCalledWith("p1", "u 1");
    expect(mocks.sharesRevoke).toHaveBeenCalledWith("p1", "link-1");
    expect(mocks.collabList).toHaveBeenCalledTimes(2);
    expect(mocks.sharesList).toHaveBeenCalledTimes(2);
  });

  it("omits the count sentence when nobody else joined through the link", async () => {
    mocks.collabList.mockResolvedValue([person()]);
    mocks.sharesList.mockResolvedValue([
      { id: "link-1", token: "t", permission: "write", useCount: 1, isActive: true },
    ]);
    await mount();
    await click("Remove");
    expect(container.textContent).not.toContain("Revoking it also removes");
  });
});

describe("ShareDialog links", () => {
  const links = [
    { id: "s1", token: "t1", permission: "read", useCount: 3, isActive: true },
    { id: "s2", token: "t2", permission: "write", useCount: 0, isActive: true },
    { id: "s3", token: "t3", permission: "read", useCount: 1, isActive: false },
  ];

  it("makes a link with the chosen permission and lists the active ones", async () => {
    mocks.collabList.mockResolvedValue([]);
    await mount();
    expect(container.textContent).not.toContain("Active links");
    mocks.sharesList.mockResolvedValue(links);
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "write";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await click("Generate Link");
    expect(mocks.sharesCreate.mock.calls).toEqual([["p1", "write"]]);
    expect(container.textContent).toContain("Active linksreadUsed 3xCopyRevokewriteUsed 0xCopyRevoke");
    expect(container.textContent).not.toContain("Used 1x");
  });

  it("says when making a link failed, until the next try", async () => {
    mocks.collabList.mockResolvedValue([]);
    await mount();
    mocks.sharesCreate.mockRejectedValueOnce(new Error("Too many links"));
    await click("Generate Link");
    expect(container.textContent).toContain("Too many links");
    mocks.sharesCreate.mockRejectedValueOnce("offline");
    await click("Generate Link");
    expect(container.textContent).not.toContain("Too many links");
    expect(container.textContent).toContain("Could not create the link.");
    await click("Generate Link");
    expect(container.textContent).not.toContain("Could not create the link.");
  });

  it("copies a link and says so for 2 seconds", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mocks.collabList.mockResolvedValue([]);
    mocks.sharesList.mockResolvedValue(links);
    await mount();
    await click("Copy");
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/s/t1`);
    expect(container.textContent).toContain("Copied!");
    await act(async () => void vi.advanceTimersByTime(1999));
    expect(container.textContent).toContain("Copied!");
    await act(async () => void vi.advanceTimersByTime(1));
    expect(container.textContent).not.toContain("Copied!");
  });

  it("asks about one link or person at a time, until cancelled, and says when revoking failed", async () => {
    mocks.collabList.mockResolvedValue([person({ addedViaShareLink: null })]);
    mocks.sharesList.mockResolvedValue(links);
    await mount();
    await click("Revoke");
    expect(container.textContent!.match(/Confirm/g)).toHaveLength(1);
    await click("Remove");
    expect(container.textContent!.match(/Confirm/g)).toHaveLength(1);
    expect(container.textContent).toContain("Confirm remove");
    await click("Cancel");
    expect(container.textContent).not.toContain("Confirm");
    mocks.sharesRevoke.mockRejectedValueOnce("offline");
    await click("Revoke");
    await click("Confirm revoke");
    expect(container.textContent).toContain("Could not revoke the link.");
    expect(container.textContent).not.toContain("Confirm");
  });
});

describe("ShareDialog PDF link", () => {
  const link = { token: "tok", updatedAt: "2026-12-25T10:00:00.000Z" };
  const text = () => container.textContent ?? "";

  beforeEach(() => mocks.collabList.mockResolvedValue([]));

  it("is hidden when the person can't manage it", async () => {
    await mount();
    expect(text()).not.toContain("Link to the PDF only");
  });

  it("says when it could not be loaded", async () => {
    mocks.pdfGet.mockRejectedValue(Object.assign(new Error("x"), { status: 500 }));
    await mount();
    expect(text()).toContain("Could not load the PDF link.");
  });

  it("shows that someone else removed the link when an update fails", async () => {
    mocks.pdfGet.mockResolvedValueOnce(link).mockResolvedValue(null);
    mocks.makePdf.mockResolvedValue(new Blob(["%PDF-1.7"]));
    mocks.pdfStore.mockRejectedValue(new Error("This PDF link was removed"));
    await mount();
    await click("Update PDF");
    expect(text()).toContain("This PDF link was removed");
    expect(text()).toContain("Create PDF link");
  });

  it("keeps the link in reach when the connection drops during an update", async () => {
    mocks.pdfGet.mockResolvedValueOnce(link).mockRejectedValue(new Error("offline"));
    mocks.makePdf.mockRejectedValue(new Error("offline"));
    await mount();
    await click("Update PDF");
    expect(text()).toContain("offline");
    expect(text()).toContain("Remove PDF link");
  });

  it("creates, copies, updates and removes the link", async () => {
    const pdf = new Blob(["%PDF-1.7"]);
    const writeText = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mocks.pdfGet.mockResolvedValue(null);
    mocks.makePdf.mockResolvedValue(pdf);
    mocks.pdfStore.mockResolvedValue(link);
    mocks.pdfRemove.mockResolvedValue({ ok: true });
    await mount();
    await click("Create PDF link");
    expect(mocks.pdfStore).toHaveBeenCalledWith("p1", "POST", pdf);
    expect(text()).toContain("Last updated");
    expect(text()).toContain("2026");
    await click("Copy PDF link");
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/pdf/tok`);
    await click("Update PDF");
    expect(mocks.pdfStore).toHaveBeenLastCalledWith("p1", "PUT", pdf);
    await click("Remove PDF link");
    expect(mocks.pdfRemove).not.toHaveBeenCalled();
    await click("Confirm: stop this link for good");
    expect(mocks.pdfRemove).toHaveBeenCalledWith("p1");
    expect(text()).toContain("Create PDF link");
  });

  it("says why there is no new PDF, and uploads nothing", async () => {
    mocks.pdfGet.mockResolvedValue(link);
    await mount();
    mocks.makePdf.mockRejectedValueOnce(new Error("unknown variable: x"));
    await click("Update PDF");
    expect(text()).toContain("unknown variable: x");
    mocks.makePdf.mockResolvedValueOnce({ size: 10 * 1024 * 1024 + 1 });
    await click("Update PDF");
    expect(text()).toContain("over 10 MB");
    expect(mocks.pdfStore).not.toHaveBeenCalled();
    expect(text()).toContain("Copy PDF link");
  });
});
