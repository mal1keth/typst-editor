import { Button, type ButtonSize } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

interface Props {
  count: number;
  /** Whether the compiler output panel is open. */
  showing: boolean;
  onToggle: () => void;
  /** sm (32 px) in the editor toolbar; lg (44 px) on the public template strip. */
  size?: ButtonSize;
  className?: string;
}

/** Opens and closes the compiler output; shows the error count when there are errors. */
export function ErrorsButton({ count, showing, onToggle, size = "sm", className }: Props) {
  return (
    <Button
      variant="secondary"
      size={size}
      aria-pressed={showing}
      onClick={onToggle}
      className={cx(showing && "bg-ink/[.08]", className)}
    >
      Errors
      {count > 0 && <span className="nums font-semibold text-danger">({count})</span>}
    </Button>
  );
}
