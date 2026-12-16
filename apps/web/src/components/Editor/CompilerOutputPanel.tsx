import { memo } from "react";
import type { CompilerDiagnostic } from "@/hooks/useTypstCompiler";
import { Button, iconButtonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";

interface Props {
  diagnostics: CompilerDiagnostic[];
  currentError: string | null;
  onClear: () => void;
  onClose: () => void;
}

export const CompilerOutputPanel = memo(function CompilerOutputPanel({ diagnostics, currentError, onClear, onClose }: Props) {
  return (
    <section aria-label="Compiler output" className="flex h-full flex-col bg-surface">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-hairline pr-1 pl-3">
        <h2 className="text-[13px] leading-5 font-medium text-ink">Compiler output</h2>
        <div className="flex items-center gap-1">
          <Button variant="ghost" onClick={onClear}>
            Clear
          </Button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close compiler output"
            className={iconButtonClasses()}
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
              <path d="m5.5 5.5 9 9m0-9-9 9" />
            </svg>
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-auto p-3 font-mono text-[13px] leading-5 text-ink">
        {currentError && (
          <div className="mb-2 rounded-control border border-danger/50 p-2">
            <p className="mb-1 font-sans font-semibold text-danger">Error</p>
            <pre className="whitespace-pre-wrap">{currentError}</pre>
          </div>
        )}
        {diagnostics.length === 0 && !currentError && (
          <p className="font-sans text-subtle">No compiler output</p>
        )}
        {diagnostics.map((d, i) => (
          <div key={`${d.timestamp}-${i}`} className="mb-1 px-2 py-1">
            <span className="nums mr-2 text-[12px] text-subtle">
              {new Date(d.timestamp).toLocaleTimeString()}
            </span>
            <span
              className={cx(
                "mr-2 font-sans font-semibold",
                d.severity === "error" ? "text-danger" : "text-warning",
              )}
            >
              {d.severity === "error" ? "Error" : "Warning"}
            </span>
            {d.message}
          </div>
        ))}
      </div>
    </section>
  );
});
