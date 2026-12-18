import { memo, type MouseEvent } from "react";
import { useAuthStore } from "@/stores/authStore";
import { Button } from "@/components/ui/Button";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { PaletteSwitch } from "@/components/ui/PaletteSwitch";
import { ThemeSwitch } from "@/components/ui/ThemeSwitch";
import { cx } from "@/components/ui/cx";
import { ErrorsButton } from "./ErrorsButton";
import { FilePaneToggle } from "./FilePaneToggle";
import { ToolbarMenu, menuItemClasses } from "./ToolbarMenu";

type CompileMode = 'live' | 'manual';

interface Props {
  projectName: string;
  githubLinked: boolean;
  errorCount: number;
  showingCompilerOutput: boolean;
  showingHistory?: boolean;
  showingGitHub?: boolean;
  compileMode: CompileMode;
  compiling: boolean;
  readOnly?: boolean;
  /** Anonymous share-link session — hide owner-only actions (Share, GitHub, History) */
  isShared?: boolean;
  autoPullStatus?: string | null;
  onBack: () => void;
  onShare: () => void;
  onGitHub: () => void;
  onExportPdf: () => void;
  /** Download the whole project as a .zip; the control shows only when set. */
  onDownloadZip?: () => void;
  exportingPdf: boolean;
  onCompilerOutput: () => void;
  onCompileModeChange: (mode: CompileMode) => void;
  onCompile: () => void;
  onHistory?: () => void;
  filePaneCollapsed: boolean;
  onToggleFilePane: () => void;
}

const compileModes = [
  { value: "live", label: "Live" },
  { value: "manual", label: "Manual" },
] as const;

const shortcut = `${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+Enter`;

/** A plain left click; modified clicks keep the link's default (new tab etc.). */
function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * Editor toolbar: 48 px, the file pane toggle, back link and document name on
 * the left, status and actions on the right. One primary action, Download
 * PDF. Below 1024 px the secondary actions move into the More menu, which
 * always holds the theme.
 */
export const Toolbar = memo(function Toolbar({
  projectName,
  githubLinked,
  errorCount,
  showingCompilerOutput,
  showingHistory = false,
  showingGitHub = false,
  compileMode,
  compiling,
  readOnly,
  isShared,
  autoPullStatus,
  onBack,
  onShare,
  onGitHub,
  onExportPdf,
  onDownloadZip,
  exportingPdf,
  onCompilerOutput,
  onCompileModeChange,
  onCompile,
  onHistory,
  filePaneCollapsed,
  onToggleFilePane,
}: Props) {
  const isGuest = useAuthStore((s) => !!s.user?.isGuest);
  const backLabel = readOnly || isShared ? "Back" : "Your documents";
  const showHistory = !!onHistory && !isShared;
  // Guests cannot share or use GitHub (the server refuses both).
  const showShareAndGitHub = !isShared && !isGuest;

  const githubLabel = (
    <>
      GitHub
      {githubLinked && (
        <>
          <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
          <span className="sr-only">(linked)</span>
        </>
      )}
    </>
  );

  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline bg-ground px-2 sm:px-3">
      <FilePaneToggle collapsed={filePaneCollapsed} onToggle={onToggleFilePane} />
      <a
        href="/"
        onClick={(event) => {
          if (!isPlainClick(event)) return;
          event.preventDefault();
          onBack();
        }}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control px-2 text-[13px] font-medium whitespace-nowrap text-muted hover:bg-ink/[.06] hover:text-ink pointer-coarse:h-11"
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12.5 4.5 7 10l5.5 5.5" />
        </svg>
        <span className="sr-only md:not-sr-only">{backLabel}</span>
      </a>

      <h1 className="min-w-0 truncate font-serif text-[17px] leading-6 font-semibold text-ink">
        {projectName}
      </h1>
      {readOnly && (
        <span className="shrink-0 rounded-control border border-warning/50 px-1.5 text-[13px] leading-5 font-medium text-warning">
          Read-only
        </span>
      )}
      {/* Only the GitHub auto-pull reports here. Compiles stay silent: in Live
          mode the preview just updates, and in Manual mode the Compile
          button's own loading state is the indication. */}
      <span role="status" className="sr-only shrink-0 text-[13px] leading-5 text-success lg:not-sr-only">
        {autoPullStatus ?? ""}
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {compileMode === 'manual' && (
          <div className="hidden sm:flex">
            <Button
              variant="secondary"
              onClick={onCompile}
              loading={compiling}
              title={`Compile (${shortcut})`}
            >
              Compile
            </Button>
          </div>
        )}
        <div className="hidden lg:flex">
          <SegmentedControl
            label="Compile"
            options={compileModes}
            value={compileMode}
            onChange={onCompileModeChange}
          />
        </div>
        <ErrorsButton count={errorCount} showing={showingCompilerOutput} onToggle={onCompilerOutput} />
        <div className="hidden items-center gap-1.5 lg:flex">
          {showHistory && (
            <Button
              variant="ghost"
              aria-pressed={showingHistory}
              onClick={onHistory}
              className={cx(showingHistory && "bg-ink/[.08]")}
            >
              History
            </Button>
          )}
          {showShareAndGitHub && (
            <>
              <Button
                variant="ghost"
                aria-pressed={showingGitHub}
                onClick={onGitHub}
                className={cx(showingGitHub && "bg-ink/[.08]")}
              >
                {githubLabel}
              </Button>
              <Button variant="secondary" onClick={onShare}>
                Share
              </Button>
            </>
          )}
        </div>
        {onDownloadZip && (
          <div className="hidden lg:flex">
            <Button
              variant="secondary"
              onClick={onDownloadZip}
              aria-label="Download project as .zip"
              title="Download project as .zip"
            >
              .zip
            </Button>
          </div>
        )}
        <Button variant="primary" onClick={onExportPdf} loading={exportingPdf} aria-label="Download PDF">
          <span className="sm:hidden">PDF</span>
          <span className="hidden sm:inline">Download PDF</span>
        </Button>
        <ToolbarMenu>
          {(close) => (
            <div className="flex flex-col gap-1">
              {compileMode === 'manual' && (
                <div className="flex flex-col sm:hidden">
                  <button
                    type="button"
                    className={menuItemClasses}
                    onClick={() => {
                      onCompile();
                      close();
                    }}
                  >
                    Compile now
                  </button>
                </div>
              )}
              <div className="flex flex-col gap-1 lg:hidden">
                <div className="px-3 pt-1 pb-2">
                  {/* The group's legend already names it for screen readers. */}
                  <p aria-hidden="true" className="mb-1.5 text-[13px] font-medium text-ink">Compile</p>
                  <SegmentedControl
                    label="Compile"
                    options={compileModes}
                    value={compileMode}
                    onChange={onCompileModeChange}
                    className="w-full"
                  />
                </div>
                {showHistory && (
                  <button
                    type="button"
                    aria-pressed={showingHistory}
                    className={menuItemClasses}
                    onClick={() => {
                      onHistory?.();
                      close();
                    }}
                  >
                    History
                  </button>
                )}
                {showShareAndGitHub && (
                  <>
                    <button
                      type="button"
                      aria-pressed={showingGitHub}
                      className={menuItemClasses}
                      onClick={() => {
                        onGitHub();
                        close();
                      }}
                    >
                      {githubLabel}
                    </button>
                    <button
                      type="button"
                      className={menuItemClasses}
                      onClick={() => {
                        onShare();
                        close();
                      }}
                    >
                      Share
                    </button>
                  </>
                )}
                <div aria-hidden="true" className="my-1 h-px bg-hairline" />
              </div>
              <div className="px-3 pt-1 pb-1">
                <p aria-hidden="true" className="mb-1.5 text-[13px] font-medium text-ink">Theme</p>
                <PaletteSwitch />
                <p aria-hidden="true" className="mt-3 mb-1.5 text-[13px] font-medium text-ink">Mode</p>
                <ThemeSwitch label="Mode" />
              </div>
            </div>
          )}
        </ToolbarMenu>
      </div>
    </header>
  );
});
