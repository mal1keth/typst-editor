import { iconButtonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";
import {
  FILE_PANE_ID,
  FILE_PANE_TOGGLE_ID,
  filePaneAriaKeyShortcuts,
  filePaneShortcutLabel,
  isMacPlatform,
} from "./filePane";

interface Props {
  collapsed: boolean;
  onToggle: () => void;
  className?: string;
}

/** Shows and hides the file pane; the same icon and place in both states. */
export function FilePaneToggle({ collapsed, onToggle, className }: Props) {
  const isMac = isMacPlatform();
  return (
    <button
      type="button"
      id={FILE_PANE_TOGGLE_ID}
      onClick={onToggle}
      className={cx(iconButtonClasses(), className)}
      aria-label="Files"
      aria-expanded={!collapsed}
      aria-controls={FILE_PANE_ID}
      aria-keyshortcuts={filePaneAriaKeyShortcuts(isMac)}
      title={`${collapsed ? "Show" : "Hide"} files (${filePaneShortcutLabel(isMac)})`}
    >
      <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="4" width="14" height="12" rx="2" />
        <path d="M8 4v12" />
      </svg>
    </button>
  );
}
