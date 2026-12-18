import type { TransactionSpec } from "@codemirror/state";

export interface FormatRefusal {
  refused: true;
  reason: string;
}

/** null = nothing to do; refusal = no valid markup possible; spec = dispatch it. */
export type FormatResult = TransactionSpec | FormatRefusal | null;

export function isRefusal(r: FormatResult): r is FormatRefusal {
  return r !== null && (r as FormatRefusal).refused === true;
}

export const REFUSAL_MESSAGE = "Can't format this selection here.";
