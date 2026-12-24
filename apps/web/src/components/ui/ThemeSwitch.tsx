import { useSyncExternalStore } from "react";
import { paletteChoice, themeChoice } from "@/lib/theme";
import { SegmentedControl } from "./SegmentedControl";

interface Props {
  /** Accessible group name; not shown. */
  label?: string;
}

/** Light / Dark / System. */
export function ThemeSwitch({ label = "Theme" }: Props) {
  return (
    <SegmentedControl
      hugLabels
      label={label}
      options={themeChoice.options}
      value={useSyncExternalStore(themeChoice.subscribe, themeChoice.get)}
      onChange={themeChoice.set}
    />
  );
}

/** Paper / Slate. */
export function PaletteSwitch({ label = "Theme" }: Props) {
  return (
    <SegmentedControl
      hugLabels
      label={label}
      options={paletteChoice.options}
      value={useSyncExternalStore(paletteChoice.subscribe, paletteChoice.get)}
      onChange={paletteChoice.set}
    />
  );
}
