import { PanelResizeHandle } from "react-resizable-panels";
import { cx } from "@/components/ui/cx";

interface Props {
  /** "vertical" divides side-by-side panels; "horizontal" stacked ones. */
  orientation: "vertical" | "horizontal";
  /** Accessible name, e.g. "Resize file tree". */
  label: string;
  /** Hidden handles must also be disabled, or their hit area stays live. */
  hidden?: boolean;
  /** "line" is a 1 px hairline; "gutter" is an 8 px see-through gap with a hover/drag indicator. */
  variant?: "line" | "gutter";
}

/**
 * A 1 px hairline divider. The pointer hit area is 12 px (5.5 px either side
 * of the line); the library makes it focusable and arrow-key operable, and
 * the global :focus-visible ring marks keyboard focus.
 */
export function ResizeHandle({ orientation, label, hidden = false, variant = "line" }: Props) {
  if (variant === "gutter") {
    const vertical = orientation === "vertical";
    return (
      <PanelResizeHandle
        aria-label={label}
        hitAreaMargins={{ coarse: 15, fine: 5.5 }}
        disabled={hidden}
        className={cx(
          "group relative shrink-0 bg-transparent",
          vertical ? "w-2" : "h-2",
          hidden && "hidden",
        )}
      >
        <div
          aria-hidden
          className={cx(
            "absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-transparent",
            vertical ? "h-8 w-0.5" : "h-0.5 w-8",
            "group-data-[resize-handle-state=hover]:bg-control group-data-[resize-handle-state=drag]:bg-accent group-focus-visible:bg-accent",
          )}
        />
      </PanelResizeHandle>
    );
  }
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
