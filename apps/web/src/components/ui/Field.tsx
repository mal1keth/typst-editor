import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export interface FieldProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  /** Visible label. */
  label: string;
  /** Shown under the field in danger colour; marks the input invalid. */
  error?: string;
  /** Helper text shown under the field. */
  hint?: string;
  /** "lg" (default) is 48 px for public pages; "sm" is 40 px for dialogs. */
  size?: "sm" | "lg";
  /** Classes for the wrapper around label, input and messages. */
  wrapperClassName?: string;
  /**
   * A control inside the field's right edge, such as a show-password button.
   * Give the input matching right padding through `className`.
   */
  trailing?: ReactNode;
}

const sizes = {
  // 16 px text on small screens stops mobile browsers zooming on focus.
  sm: "h-10 text-base sm:text-sm",
  lg: "h-12 text-base",
} as const;

export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field(
  {
    label,
    error,
    hint,
    size = "lg",
    wrapperClassName,
    trailing,
    id,
    className,
    "aria-describedby": describedBy,
    ...rest
  },
  ref,
) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedByIds =
    [describedBy, hintId, errorId].filter(Boolean).join(" ") || undefined;

  const input = (
    <input
      ref={ref}
      id={inputId}
      aria-invalid={error ? true : undefined}
      aria-describedby={describedByIds}
      className={cx(
        "w-full rounded-control border bg-surface px-3 text-ink placeholder:text-subtle",
        "disabled:cursor-not-allowed disabled:opacity-60",
        error ? "border-danger" : "border-control",
        sizes[size],
        className,
      )}
      {...rest}
    />
  );

  return (
    <div className={cx("flex flex-col gap-1.5", wrapperClassName)}>
      <label htmlFor={inputId} className="text-[13px] font-medium text-ink">
        {label}
      </label>
      {trailing ? (
        <div className="relative">
          {input}
          <div className="absolute inset-y-0 right-1 flex items-center">{trailing}</div>
        </div>
      ) : (
        input
      )}
      {hint && (
        <p id={hintId} className="text-[13px] text-subtle">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="text-[13px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
});
