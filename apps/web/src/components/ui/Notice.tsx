import { forwardRef, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type NoticeTone = "info" | "success" | "warning" | "danger";

export interface NoticeProps extends HTMLAttributes<HTMLDivElement> {
  tone?: NoticeTone;
  children: ReactNode;
}

const tones: Record<NoticeTone, { border: string; dot: string }> = {
  info: { border: "border-hairline", dot: "bg-subtle" },
  success: { border: "border-success/50", dot: "bg-success" },
  warning: { border: "border-warning/50", dot: "bg-warning" },
  danger: { border: "border-danger/50", dot: "bg-danger" },
};

/** Inline status message, announced politely to screen readers. */
export const Notice = forwardRef<HTMLDivElement, NoticeProps>(function Notice(
  { tone = "info", className, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      role="status"
      aria-live="polite"
      className={cx(
        "flex items-start gap-2.5 rounded-card border bg-surface px-3 py-2.5 text-[13px] leading-5 text-ink",
        tones[tone].border,
        className,
      )}
      {...rest}
    >
      <span
        aria-hidden="true"
        className={cx("mt-1.5 size-2 shrink-0 rounded-full", tones[tone].dot)}
      />
      <div className="min-w-0">{children}</div>
    </div>
  );
});

/** The look of a link or button in a Notice's sentence. */
export const noticeActionClasses = "rounded-control font-medium text-accent underline underline-offset-2 inactive:cursor-not-allowed inactive:opacity-50";

export function NoticeButton(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={noticeActionClasses} {...props} />;
}
