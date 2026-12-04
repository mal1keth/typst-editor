import { useId, useSyncExternalStore } from "react";
import {
  getThemeChoice,
  setThemeChoice,
  subscribeThemeChoice,
  type ThemeChoice,
} from "@/lib/theme";
import { cx } from "./cx";

const options: { value: ThemeChoice; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

export interface ThemeSwitchProps {
  /** Accessible group name; not shown. */
  label?: string;
  className?: string;
}

/** Light / Dark / System, as a native radio group. */
export function ThemeSwitch({ label = "Theme", className }: ThemeSwitchProps) {
  const name = useId();
  const choice = useSyncExternalStore(
    subscribeThemeChoice,
    getThemeChoice,
    () => "system" as const,
  );

  return (
    <fieldset
      className={cx(
        // 32 px tall; on touch screens each option is 44 px (46 px with the
        // border). The options stretch to fill.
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
            "hover:text-ink pointer-coarse:px-3.5",
            "has-checked:bg-ink/[.08] has-checked:text-ink",
            "has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent",
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={choice === option.value}
            onChange={() => setThemeChoice(option.value)}
            className="sr-only"
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}
