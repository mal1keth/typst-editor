import { Button } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

interface Props {
  count: number;
  /** Whether the compiler output panel is open. */
  showing: boolean;
  onToggle: () => void;
  className?: string;
}

/** Opens and closes the compiler output; shows the error count when there are errors. */
export function ErrorsButton({ count, showing, onToggle, className }: Props) {
  return (
    <Button
      variant="secondary"
      aria-pressed={showing}
      onClick={onToggle}
      className={cx(showing && "bg-ink/[.08]", className)}
    >
      Errors
      {count > 0 && <span className="nums font-semibold text-danger">({count})</span>}
    </Button>
  );
}
