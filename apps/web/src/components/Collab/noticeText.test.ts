import { describe, expect, it } from "vitest";
import type { CollabNotice } from "@/lib/collaboration/yjs-setup";
import {
  KEEP_EDITS,
  OUT_OF_DATE_REASON,
  noticeMessage,
  noticeTone,
  recoveryWhen,
} from "./noticeText";

function make(p: Partial<CollabNotice>): CollabNotice {
  return {
    id: 1,
    kind: "pending",
    projectId: "p",
    filePath: "a.typ",
    shareToken: null,
    reason: "",
    text: null,
    recoveryAt: null,
    downloaded: false,
    ...p,
  };
}

describe("noticeMessage", () => {
  it("pending", () => {
    expect(noticeMessage(make({ kind: "pending" }))).toBe(
      "Edits made while offline are not saved yet. They are saved when the connection returns; keep this page open.",
    );
  });
  it("saveFailed with and without a reason", () => {
    expect(noticeMessage(make({ kind: "saveFailed", reason: "disk full" }))).toBe(
      "The server could not save this file (disk full). Your edits are kept and saving is retried.",
    );
    expect(noticeMessage(make({ kind: "saveFailed" }))).toBe(
      "The server could not save this file. Your edits are kept and saving is retried.",
    );
  });
  it("restoredOver for account and share", () => {
    expect(noticeMessage(make({ kind: "restoredOver" }))).toBe(
      "Your offline changes replaced a newer version of this file. The newer version is kept in the project's History.",
    );
    expect(noticeMessage(make({ kind: "restoredOver", shareToken: "t" }))).toBe(
      "Your offline changes replaced a newer version of this file. The project's owner can find the newer version in History.",
    );
  });
  it("coRestored for account and share", () => {
    expect(noticeMessage(make({ kind: "coRestored" }))).toBe(
      "Another writer's offline changes replaced this file's text. The replaced text is kept in the project's History.",
    );
    expect(noticeMessage(make({ kind: "coRestored", shareToken: "t" }))).toBe(
      "Another writer's offline changes replaced this file's text. The project's owner can find the replaced text in History.",
    );
  });
  it("stopped reasons", () => {
    expect(noticeMessage(make({ kind: "stopped", reason: OUT_OF_DATE_REASON }))).toBe(OUT_OF_DATE_REASON);
    expect(noticeMessage(make({ kind: "stopped", reason: "Unauthorized" }))).toBe(
      "You no longer have access to this file. Sign in again or ask the owner for access.",
    );
    expect(noticeMessage(make({ kind: "stopped", reason: "This file was deleted" }))).toBe(
      "This file was deleted.",
    );
    expect(noticeMessage(make({ kind: "stopped", reason: "boom" }))).toBe("The server closed this file: boom.");
    expect(noticeMessage(make({ kind: "stopped" }))).toBe("The server closed this file.");
  });
  it("keep suffix with and without text", () => {
    expect(noticeMessage(make({ kind: "stopped", reason: "Unauthorized", text: "x" }))).toBe(
      "You no longer have access to this file. Sign in again or ask the owner for access." + KEEP_EDITS,
    );
    expect(noticeMessage(make({ kind: "tooLarge", text: "x" }))).toBe(
      "This document is too large to sync." + KEEP_EDITS,
    );
    expect(noticeMessage(make({ kind: "tooLarge", reason: "Too big" }))).toBe("Too big");
  });
  it("tooLargeToMerge, readOnly", () => {
    expect(noticeMessage(make({ kind: "tooLargeToMerge", text: "x" }))).toBe(
      "This change was too large to merge live. Download your version to keep it, then reload to see the shared document.",
    );
    expect(noticeMessage(make({ kind: "readOnly", text: "x" }))).toBe(
      "This link now only allows viewing, so your unsaved changes could not be saved. Download them to keep them.",
    );
  });
  it("recovery", () => {
    const at = 1_700_000_000_000;
    expect(noticeMessage(make({ kind: "recovery", recoveryAt: at }))).toBe(
      `When the server last stopped, it kept a copy of unsaved edits to this file (${recoveryWhen(at)}). Compare it with the current text before using it.`,
    );
  });
});

describe("noticeTone", () => {
  it("maps kinds to tones", () => {
    expect(noticeTone(make({ kind: "pending" }))).toBe("info");
    for (const kind of ["stopped", "tooLarge", "tooLargeToMerge", "readOnly"] as const) {
      expect(noticeTone(make({ kind }))).toBe("danger");
    }
    for (const kind of ["saveFailed", "restoredOver", "coRestored", "recovery"] as const) {
      expect(noticeTone(make({ kind }))).toBe("warning");
    }
  });
});

describe("httpStale (D-321)", () => {
  const BASE =
    "This file changed elsewhere while this tab could not reach the live document, so your edits were not saved.";
  it("words the message with and without text", () => {
    expect(noticeMessage(make({ kind: "httpStale" }))).toBe(BASE);
    expect(noticeMessage(make({ kind: "httpStale", text: "x" }))).toBe(BASE + KEEP_EDITS);
  });
  it("is danger", () => {
    expect(noticeTone(make({ kind: "httpStale" }))).toBe("danger");
  });
});
