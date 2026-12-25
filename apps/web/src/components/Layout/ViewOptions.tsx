import { useSyncExternalStore } from "react";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import type { Choice } from "@/lib/storedChoice";
import { panesChoice, spellCheckChoice, textSizeChoice, vimChoice, wrapChoice } from "@/lib/viewChoices";

function useChoice<T extends string>(choice: Choice<T>): T {
  return useSyncExternalStore(choice.subscribe, choice.get);
}

function Segments<T extends string>({ label, choice }: { label: string; choice: Choice<T> }) {
  return (
    <>
      <p aria-hidden="true" className="mb-1.5 text-[13px] font-medium text-ink">{label}</p>
      <SegmentedControl label={label} options={choice.options} value={useChoice(choice)} onChange={choice.set} className="mb-3 w-full" />
    </>
  );
}

function Toggle({ label, choice }: { label: string; choice: Choice<"on" | "off"> }) {
  return (
    <label className="flex min-h-8 cursor-pointer items-center justify-between text-[13px] text-ink pointer-coarse:min-h-11">
      {label}
      <input
        type="checkbox"
        checked={useChoice(choice) === "on"}
        onChange={(e) => choice.set(e.target.checked ? "on" : "off")}
        className="size-4 accent-accent"
      />
    </label>
  );
}

/** How the editor looks and behaves in this browser. */
export function ViewOptions() {
  return (
    <div className="px-3 pt-1">
      {/* A narrow window shows one pane at a time and has its own switch. */}
      <div className="max-md:hidden">
        <Segments label="Panes" choice={panesChoice} />
      </div>
      <Segments label="Text size" choice={textSizeChoice} />
      <Toggle label="Wrap long lines" choice={wrapChoice} />
      <Toggle label="Spell check" choice={spellCheckChoice} />
      <Toggle label="Vim keys" choice={vimChoice} />
    </div>
  );
}
