import type { CollabNotice } from "@/lib/collaboration/yjs-setup";

export const OUT_OF_DATE_REASON = "This page is out of date. Reload it to keep editing.";
export const KEEP_EDITS =
  " Your unsaved edits are only in this page: download them to keep them.";

export function recoveryWhen(at: number): string {
  return new Date(at).toLocaleString();
}

export function noticeMessage(n: CollabNotice): string {
  const share = n.shareToken !== null;
  const r = n.reason;
  const keep = n.text !== null ? KEEP_EDITS : "";
  switch (n.kind) {
    case "pending":
      return "Edits made while offline are not saved yet. They are saved when the connection returns; keep this page open.";
    case "saveFailed":
      return `The server could not save this file${r ? ` (${r})` : ""}. Your edits are kept and saving is retried.`;
    case "restoredOver":
      return share
        ? "Your offline changes replaced a newer version of this file. The project's owner can find the newer version in History."
        : "Your offline changes replaced a newer version of this file. The newer version is kept in the project's History.";
    case "coRestored":
      return share
        ? "Another writer's offline changes replaced this file's text. The project's owner can find the replaced text in History."
        : "Another writer's offline changes replaced this file's text. The replaced text is kept in the project's History.";
    case "stopped":
      return (
        (r === OUT_OF_DATE_REASON
          ? OUT_OF_DATE_REASON
          : r === "Unauthorized"
            ? "You no longer have access to this file. Sign in again or ask the owner for access."
            : r === "This file was deleted"
              ? "This file was deleted."
              : `The server closed this file${r ? `: ${r}` : ""}.`) + keep
      );
    case "tooLarge":
      return (r || "This document is too large to sync.") + keep;
    case "tooLargeToMerge":
      return "This change was too large to merge live. Download your version to keep it, then reload to see the shared document.";
    case "httpStale":
      return "This file changed elsewhere while this tab could not reach the live document, so your edits were not saved." + keep;
    case "readOnly":
      return "This link now only allows viewing, so your unsaved changes could not be saved. Download them to keep them.";
    case "recovery":
      return `When the server last stopped, it kept a copy of unsaved edits to this file (${recoveryWhen(n.recoveryAt ?? 0)}). Compare it with the current text before using it.`;
  }
}

export function noticeTone(n: CollabNotice): "info" | "warning" | "danger" {
  switch (n.kind) {
    case "pending":
      return "info";
    case "stopped":
    case "tooLarge":
    case "tooLargeToMerge":
    case "httpStale":
    case "readOnly":
      return "danger";
    default:
      return "warning";
  }
}
