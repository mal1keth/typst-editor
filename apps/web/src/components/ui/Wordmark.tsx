import { forwardRef, type AnchorHTMLAttributes } from "react";
import { Link, useInRouterContext } from "react-router";
import { cx } from "./cx";

export type WordmarkProps = Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  "href" | "children"
>;

/**
 * Serif "Typst Editor", linking home. Uses a router <Link> when rendered
 * inside a router and a plain <a> otherwise.
 */
export const Wordmark = forwardRef<HTMLAnchorElement, WordmarkProps>(
  function Wordmark({ className, ...rest }, ref) {
    const inRouter = useInRouterContext();
    const classes = cx(
      "font-serif text-[19px] leading-none font-semibold tracking-[-0.01em] text-ink",
      className,
    );

    return inRouter ? (
      <Link ref={ref} to="/" className={classes} {...rest}>
        Typst Editor
      </Link>
    ) : (
      <a ref={ref} href="/" className={classes} {...rest}>
        Typst Editor
      </a>
    );
  },
);
