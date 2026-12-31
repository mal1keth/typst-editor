import { useEffect, useRef, useState, type FormEvent } from "react";
import type { GithubPushPreview } from "@/lib/api";
import { HistoryDiffView } from "@/components/History/HistoryDiffView";
import { Button } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";
import { Field } from "@/components/ui/Field";

const KINDS = { create: "new", modify: "changed", delete: "deleted" };

interface Props {
  preview: GithubPushPreview;
  branch: string;
  message: string;
  onMessage: (message: string) => void;
  error: string | null;
  pushing: boolean;
  onPush: () => void;
  onClose: () => void;
}

/** What a push sends, file by file, before it is sent. */
export function PushDialog({ preview, branch, message, onMessage, error, pushing, onPush, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState(preview.files[0].path);
  useEffect(() => {
    ref.current!.showModal();
    ref.current!.querySelector("input")!.focus();
  }, []);

  const { files, skipped } = preview;
  const shown = files.find((f) => f.path === path)!;
  const compared = !!shown.unifiedDiff || shown.tooLarge;
  const onlyEndings = shown.diffType === "modify" && !!shown.unifiedDiff && !shown.unifiedDiff.includes("@@");
  const count = `${files.length} file${files.length === 1 ? "" : "s"}`;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (message.trim() && !pushing) onPush();
  };

  return (
    <dialog
      ref={ref}
      aria-label={`Push to ${branch}`}
      onClose={onClose}
      onCancel={(e) => pushing && e.preventDefault()}
      className="m-auto h-[85dvh] w-full max-w-5xl rounded-card border border-raised-edge bg-raised p-4 text-ink shadow-raised backdrop:bg-black/50"
    >
      <form noValidate onSubmit={submit} className="flex h-full flex-col gap-3">
        <h2 className="text-[15px] font-semibold [overflow-wrap:anywhere]">
          Push {count} to {branch}
        </h2>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-control border border-hairline sm:flex-row">
          <ul
            aria-label="Files"
            className="max-h-[35%] shrink-0 overflow-auto border-b border-hairline sm:max-h-none sm:w-64 sm:border-r sm:border-b-0"
          >
            {files.map((f) => (
              <li key={f.path}>
                <button
                  type="button"
                  aria-current={f.path === path}
                  onClick={() => setPath(f.path)}
                  className={cx(
                    "flex w-full items-baseline justify-between gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-ink/[.06]",
                    f.path === path && "bg-ink/[.08]",
                  )}
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">{f.path}</span>
                  <span className="shrink-0 text-xs text-muted">{KINDS[f.diffType]}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="min-h-0 min-w-0 flex-1">
            <HistoryDiffView
              filePath={path}
              diffType={compared ? shown.diffType : null}
              unifiedDiff={shown.unifiedDiff}
              loading={false}
              tooLarge={shown.tooLarge}
            />
          </div>
        </div>
        {onlyEndings && <p className="text-[13px] text-muted">Only the line endings of this file change.</p>}
        {files.length > 100 && <p className="text-[13px] text-muted">Only the first 100 files are compared here. All are pushed.</p>}
        {skipped.length > 0 && (
          <p className="text-[13px] text-warning [overflow-wrap:anywhere]">Too large for GitHub, not pushed: {skipped.join(", ")}</p>
        )}
        <Field
          label="Commit message"
          size="sm"
          value={message}
          error={error ?? undefined}
          onChange={(e) => onMessage(e.target.value)}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={pushing}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" loading={pushing} disabled={!message.trim()}>
            Push
          </Button>
        </div>
      </form>
    </dialog>
  );
}
