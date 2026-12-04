import {
  forwardRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
} from "react";
import { Link, type LinkProps } from "react-router";
import { cx } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "lg";

export interface ButtonStyleProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

const base =
  "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-control font-medium select-none " +
  // Motion: transform and opacity only; hover 150 ms, press 90 ms.
  "transition-[translate,scale,opacity] duration-150 ease-ui " +
  // `interactive` / `inactive` (globals.css) also honour aria-disabled, which
  // loading buttons use instead of the native attribute.
  "interactive:active:translate-y-px interactive:active:scale-[.985] active:duration-[90ms] " +
  "inactive:not-aria-busy:cursor-not-allowed inactive:not-aria-busy:opacity-50 aria-busy:cursor-progress";

const variants: Record<ButtonVariant, string> = {
  primary: "bg-ink text-on-ink interactive:hover:bg-ink/90",
  secondary: "border border-control text-ink interactive:hover:bg-ink/[.06]",
  ghost: "text-ink interactive:hover:bg-ink/[.06]",
  danger: "border border-danger text-danger interactive:hover:bg-danger/[.08]",
};

const sizes: Record<ButtonSize, string> = {
  // Editor chrome: 32 px, 44 px on touch screens.
  sm: "h-8 px-3 text-[13px] pointer-coarse:h-11 pointer-coarse:px-4",
  // Public pages: 44 px.
  lg: "h-11 px-5 text-[15px]",
};

/** Class list for anything that should look like a Button (links included). */
export function buttonClasses({
  variant = "secondary",
  size = "sm",
}: ButtonStyleProps = {}): string {
  return `${base} ${variants[variant]} ${sizes[size]}`;
}

/**
 * Class list for an icon-only ghost button: a 32 px square, 44 px on touch
 * screens. It sets no padding, so callers never fight the size classes. Give
 * the button an aria-label.
 */
export function iconButtonClasses(): string {
  return `${base} ${variants.ghost} size-8 pointer-coarse:size-11`;
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="size-3.5 animate-spin rounded-full border-2 border-current border-r-transparent"
    />
  );
}

export interface ButtonProps
  extends ButtonStyleProps,
    ButtonHTMLAttributes<HTMLButtonElement> {
  /**
   * Keeps the label, adds a spinner, and blocks activation (clicks and form
   * submits) while staying focusable: it sets aria-disabled, not `disabled`,
   * so focus is not lost when an activated button starts loading.
   */
  loading?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  function Button(
    {
      variant,
      size,
      loading = false,
      disabled,
      type = "button",
      className,
      children,
      onClick,
      ...rest
    },
    ref,
  ) {
    const busy = loading && !disabled;
    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled}
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        className={cx(buttonClasses({ variant, size }), className)}
        {...rest}
        onClick={(event) => {
          if (busy) {
            // Also cancels the submit a type="submit" button would trigger.
            event.preventDefault();
            return;
          }
          onClick?.(event);
        }}
      >
        {loading && <Spinner />}
        {children}
      </button>
    );
  },
);

type AnchorButtonLinkProps = ButtonStyleProps &
  AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; to?: never };
type RouterButtonLinkProps = ButtonStyleProps & LinkProps & { href?: never };

/**
 * A link that looks like a Button. Pass `href` for a plain <a>, or `to` for a
 * react-router <Link> (which must render inside a router).
 */
export type ButtonLinkProps = AnchorButtonLinkProps | RouterButtonLinkProps;

export const ButtonLink = forwardRef<HTMLAnchorElement, ButtonLinkProps>(
  function ButtonLink(props, ref) {
    if (props.to !== undefined) {
      const { variant, size, className, ...rest } = props;
      return (
        <Link
          ref={ref}
          className={cx(buttonClasses({ variant, size }), className)}
          {...rest}
        />
      );
    }
    const { variant, size, className, ...rest } = props;
    return (
      <a
        ref={ref}
        className={cx(buttonClasses({ variant, size }), className)}
        {...rest}
      />
    );
  },
);
