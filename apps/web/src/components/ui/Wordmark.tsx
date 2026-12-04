import { Link, useInRouterContext } from "react-router";
import { cx } from "./cx";

export interface WordmarkProps {
  className?: string;
}

/**
 * Serif "Typst Editor", linking home. Uses a router <Link> when rendered
 * inside a router and a plain <a> otherwise.
 */
export function Wordmark({ className }: WordmarkProps) {
  const inRouter = useInRouterContext();
  const classes = cx(
    "font-serif text-[19px] leading-none font-semibold tracking-[-0.01em] text-ink",
    className,
  );

  return inRouter ? (
    <Link to="/" className={classes}>
      Typst Editor
    </Link>
  ) : (
    <a href="/" className={classes}>
      Typst Editor
    </a>
  );
}
