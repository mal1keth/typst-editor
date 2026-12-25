import { useId } from "react";
import { cx } from "./cx";

interface SegmentedControlProps<T extends string> {
  /** Accessible group name; not shown. */
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  /** Options as wide as their labels instead of equal shares. */
  hugLabels?: boolean;
  className?: string;
}

/**
 * A small set of exclusive options as a native radio group: 32 px tall in
 * editor chrome; on touch screens each option is 44 px (46 px with the border).
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  hugLabels = false,
  className,
}: SegmentedControlProps<T>) {
  const name = useId();
  return (
    <fieldset
      className={cx(
        "inline-flex h-8 items-stretch gap-0.5 rounded-control border border-control p-0.5",
        "pointer-coarse:h-[46px] pointer-coarse:p-0",
        className,
      )}
    >
      <legend className="sr-only">{label}</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className={cx(
            "inline-flex cursor-pointer items-center rounded-[calc(var(--radius-control)-2px)] px-2.5 text-[13px] text-muted select-none",
            !hugLabels && "flex-1 justify-center whitespace-nowrap",
            "hover:text-ink pointer-coarse:px-3.5",
            "has-checked:bg-ink/[.08] has-checked:text-ink",
            "has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent",
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            // The chosen one again: no change event, but it can mean something (Panes, while the preview has its own window).
            onClick={() => value === option.value && onChange(value)}
            className="sr-only"
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}
