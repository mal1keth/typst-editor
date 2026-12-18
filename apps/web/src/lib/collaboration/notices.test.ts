import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearCollabNotices,
  dismissCollabNotice,
  getCollabNotices,
  hasUnsavedNoticeText,
  markNoticeDownloaded,
  postNotice,
  removeNotices,
  subscribeCollabNotices,
  updateNotice,
} from "./notices";

const base = {
  projectId: "p",
  filePath: "a.typ",
  shareToken: null,
  reason: "",
  text: null,
  recoveryAt: null,
} as const;

afterEach(() => clearCollabNotices());

describe("notice store", () => {
  it("posts with increasing ids and replaces the array on change", () => {
    const before = getCollabNotices();
    expect(getCollabNotices()).toBe(before);
    const a = postNotice({ ...base, kind: "stopped" });
    const b = postNotice({ ...base, kind: "saveFailed" });
    expect(b.id).toBeGreaterThan(a.id);
    expect(a.downloaded).toBe(false);
    const after = getCollabNotices();
    expect(after).not.toBe(before);
    expect(getCollabNotices()).toBe(after);
    expect(after.map((n) => n.kind)).toEqual(["stopped", "saveFailed"]);
  });

  it("updates, removes, dismisses and clears", () => {
    const a = postNotice({ ...base, kind: "saveFailed", reason: "r1" });
    const b = postNotice({ ...base, kind: "pending" });
    updateNotice(a.id, { reason: "r2" });
    expect(getCollabNotices()[0].reason).toBe("r2");
    removeNotices((n) => n.kind === "pending");
    expect(getCollabNotices().map((n) => n.id)).toEqual([a.id]);
    dismissCollabNotice(a.id);
    expect(getCollabNotices()).toEqual([]);
    const snapshot = getCollabNotices();
    dismissCollabNotice(b.id);
    expect(getCollabNotices()).toBe(snapshot);
    postNotice({ ...base, kind: "pending" });
    clearCollabNotices();
    expect(getCollabNotices()).toEqual([]);
  });

  it("calls listeners synchronously on each change, until unsubscribed", () => {
    const listener = vi.fn();
    const off = subscribeCollabNotices(listener);
    const n = postNotice({ ...base, kind: "stopped", text: "t" });
    expect(listener).toHaveBeenCalledTimes(1);
    markNoticeDownloaded(n.id);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    clearCollabNotices();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("hasUnsavedNoticeText is true only for text not yet downloaded", () => {
    expect(hasUnsavedNoticeText()).toBe(false);
    postNotice({ ...base, kind: "pending" });
    expect(hasUnsavedNoticeText()).toBe(false);
    const n = postNotice({ ...base, kind: "stopped", text: "t" });
    expect(hasUnsavedNoticeText()).toBe(true);
    markNoticeDownloaded(n.id);
    expect(getCollabNotices().find((x) => x.id === n.id)?.downloaded).toBe(true);
    expect(hasUnsavedNoticeText()).toBe(false);
  });
});
