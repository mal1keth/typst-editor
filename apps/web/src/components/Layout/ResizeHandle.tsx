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
        hitAreaMargins={{ coarse: 15, fine: 2 }}
        disabled={hidden}
        className={cx(
          "group shrink-0 bg-transparent focus-visible:outline-hidden",
          hidden ? "hidden" : "flex items-center justify-center",
          vertical ? "w-2" : "h-2",
        )}
      >
        <span
          aria-hidden="true"
          className={cx(
            "rounded-full bg-hairline group-data-[resize-handle-state=hover]:bg-control group-data-[resize-handle-state=drag]:bg-accent group-focus-visible:bg-accent",
            vertical
              ? "h-8 w-0.5 group-focus-visible:h-12 group-focus-visible:w-1"
              : "h-0.5 w-8 group-focus-visible:h-1 group-focus-visible:w-12",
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
