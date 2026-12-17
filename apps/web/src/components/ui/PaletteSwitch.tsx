import { useId, useSyncExternalStore } from "react";
import {
  PALETTES,
  getPaletteChoice,
  setPaletteChoice,
  subscribePaletteChoice,
} from "@/lib/theme";
import { cx } from "./cx";

export interface PaletteSwitchProps {
  /** Accessible group name; not shown. */
  label?: string;
  className?: string;
}

/** Paper / Slate, as a native radio group. */
export function PaletteSwitch({ label = "Theme", className }: PaletteSwitchProps) {
  const name = useId();
  const choice = useSyncExternalStore(
    subscribePaletteChoice,
    getPaletteChoice,
    () => "paper" as const,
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
      {PALETTES.map((option) => (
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
            onChange={() => setPaletteChoice(option.value)}
            className="sr-only"
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}
