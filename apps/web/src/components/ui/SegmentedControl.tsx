import { useId } from "react";
import { cx } from "./cx";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string> {
  /** Accessible group name; not shown. */
  label: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

/**
 * A small set of exclusive options as a native radio group, styled like
 * ThemeSwitch: 32 px tall in editor chrome, 44 px options on touch screens.
 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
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
            "inline-flex flex-1 cursor-pointer items-center justify-center rounded-[calc(var(--radius-control)-2px)] px-2.5 text-[13px] whitespace-nowrap text-muted select-none",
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
            className="sr-only"
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}
