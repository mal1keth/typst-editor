import { useId } from "react";
import { buttonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";
import { useDisclosure } from "@/hooks/useDisclosure";
import type { ZoomFit } from "./zoom";

interface Props {
  zoom: number;
  onZoom: (to: number | ZoomFit) => void;
  className: string;
}

const mod = navigator.platform.includes("Mac") ? "⌘" : "Ctrl+";

const options: { label: string; to: number | ZoomFit; hint?: string }[] = [
  { label: "Fit width", to: 1, hint: `${mod}0` },
  { label: "Fit height", to: "height" },
  { label: "Fit page", to: "page" },
  ...[50, 75, 150, 200, 300].map((percent) => ({ label: `${percent}%`, to: percent / 100 })),
];

/** The zoom shown, as a button that opens the fits and fixed sizes. */
export function ZoomMenu({ zoom, onZoom, className }: Props) {
  const { open, toggle, close, rootRef, buttonRef, onBlur } = useDisclosure();
  const panelId = useId();
  return (
    <div ref={rootRef} className="relative" onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        aria-label={`Zoom, ${Math.round(zoom * 100)}%`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={toggle}
        className={cx(className, "nums min-w-[3.25rem]")}
      >
        {Math.round(zoom * 100)}%
      </button>
      <div
        id={panelId}
        hidden={!open}
        className="absolute right-0 bottom-full mb-1.5 max-h-[60vh] w-40 overflow-y-auto rounded-card border border-raised-edge bg-raised p-1 shadow-raised"
      >
        {options.map(({ label, to, hint }) => (
          <button
            key={label}
            type="button"
            onClick={() => {
              onZoom(to);
              close();
            }}
            className={cx(buttonClasses({ variant: "ghost" }), "w-full justify-between!")}
          >
            {label}
            {hint && <span className="text-subtle pointer-coarse:hidden">{hint}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
