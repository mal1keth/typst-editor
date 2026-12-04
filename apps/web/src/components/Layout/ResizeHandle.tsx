import { PanelResizeHandle } from "react-resizable-panels";
import { cx } from "@/components/ui/cx";

interface Props {
  /** "vertical" divides side-by-side panels; "horizontal" stacked ones. */
  orientation: "vertical" | "horizontal";
  /** Accessible name, e.g. "Resize file tree". */
  label: string;
  /** Hidden handles must also be disabled, or their hit area stays live. */
  hidden?: boolean;
}

/**
 * A 1 px hairline divider. The pointer hit area is 12 px (5.5 px either side
 * of the line); the library makes it focusable and arrow-key operable, and
 * the global :focus-visible ring marks keyboard focus.
 */
export function ResizeHandle({ orientation, label, hidden = false }: Props) {
  return (
    <PanelResizeHandle
      aria-label={label}
      hitAreaMargins={{ coarse: 15, fine: 5.5 }}
      disabled={hidden}
      className={cx(
        "shrink-0 bg-hairline",
        orientation === "vertical" ? "w-px" : "h-px",
        "data-[resize-handle-state=hover]:bg-control data-[resize-handle-state=drag]:bg-accent",
        hidden && "hidden",
      )}
    />
  );
}
