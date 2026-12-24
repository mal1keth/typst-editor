import { useState } from "react";
import { Notice } from "@/components/ui/Notice";
import { downloadText } from "@/lib/download";
import {
  discardRecovery,
  dismissCollabNotice,
  markNoticeDownloaded,
  requestRecoveryText,
  type CollabNotice,
} from "@/lib/collaboration/yjs-setup";
import { OUT_OF_DATE_REASON, noticeMessage, noticeTone } from "./noticeText";

const button = "rounded-control font-medium text-accent underline underline-offset-2";

export function CollabNoticeView({
  notice: n,
  inline,
  className,
  onShowHistory,
}: {
  notice: CollabNotice;
  inline: boolean;
  className?: string;
  onShowHistory?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recoveryCall = async (
    call: typeof requestRecoveryText,
    onText?: (text: string) => void,
  ) => {
    setBusy(true);
    setError(null);
    try {
      const reply = await call(n.projectId, n.filePath, n.shareToken, n.recoveryAt!);
      if ("text" in reply) onText?.(reply.text);
      else if ("gone" in reply) dismissCollabNotice(n.id);
      else setError(reply.error);
    } finally {
      setBusy(false);
    }
  };

  const buttons: { label: string; onClick: () => void; disabled?: boolean }[] = [];
  if (n.kind === "stopped" && n.reason === OUT_OF_DATE_REASON) {
    buttons.push({ label: "Reload", onClick: () => window.location.reload() });
  }
  if (n.text !== null) {
    const text = n.text;
    buttons.push({
      label: "Download your version",
      onClick: () => {
        downloadText(n.filePath, text, "yours");
        markNoticeDownloaded(n.id);
      },
    });
  }
  if ((n.kind === "restoredOver" || n.kind === "coRestored") && inline && onShowHistory) {
    buttons.push({ label: "Show History", onClick: onShowHistory });
  }
  if (n.kind === "recovery") {
    buttons.push({
      label: "Download the copy",
      disabled: busy,
      onClick: () =>
        void recoveryCall(requestRecoveryText, (text) => downloadText(n.filePath, text, "recovered")),
    });
    buttons.push({
      label: "Discard the copy",
      disabled: busy,
      onClick: () => {
        if (!window.confirm("Delete the server's copy of these edits? This cannot be undone.")) return;
        void recoveryCall(discardRecovery);
      },
    });
  }
  buttons.push({ label: "Dismiss", onClick: () => dismissCollabNotice(n.id) });

  return (
    <Notice tone={noticeTone(n)} className={className}>
      {!inline && <span className="font-medium">{n.filePath}</span>}
      {!inline && " "}
      {noticeMessage(n)}
      {error !== null && ` Could not get the copy (${error}). Try again.`}{" "}
      {buttons.map((b, i) => (
        <span key={b.label}>
          {i > 0 && " "}
          <button type="button" onClick={b.onClick} disabled={b.disabled} className={button}>
            {b.label}
          </button>
        </span>
      ))}
    </Notice>
  );
}
