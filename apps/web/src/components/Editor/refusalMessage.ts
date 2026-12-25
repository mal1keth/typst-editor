import { REFUSAL_MESSAGE } from "./formatResult";

/**
 * D-058(i): turn the internal reason of a refusal (from `refusal(...)` in formatCommands.ts and `fail(...)` in
 * formatValidate.ts) into a short plain message saying why and, where possible, what to do. Matching is by pattern;
 * an unknown reason gets the generic message.
 */
export type RefusalCategory = "code" | "label" | "marker" | "maths" | "reference" | "nothing" | "character" | "structure" | "unknown";

export const CATEGORY_MESSAGES: Record<RefusalCategory, string> = {
  code: "That's code, not text, so it can't be formatted.",
  label: "Labels can't be formatted.",
  marker: "Select the text, not the list or heading marker.",
  maths: "In maths, a word is read as a variable. Select single letters or an expression.",
  reference: "A reference can't go inside maths, raw text or code. Move out of it.",
  nothing: "Select some text first.",
  character: "That would split a character. Select whole letters.",
  structure: "That would change the layout around it, so it wasn't applied.",
  unknown: REFUSAL_MESSAGE,
};

// Order matters: the first match wins.
const RULES: [RegExp, RefusalCategory][] = [
  [/^a reference can't go inside /, "reference"],
  [/^maths identifier /, "maths"],
  [/splits a character/, "character"],
  [/code statement|not in markup/, "code"],
  [/^a rule /, "structure"],
  [/\blabel\b/, "label"],
  [/only a marker|is a list item|is a heading/, "marker"],
  [/blank line|only whitespace/, "nothing"],
  [
    /^(the selection splits |the selection's |the line is part of |the line holds a content block|the lines are inside raw|new syntax error|syntax error in the edit|the edit is after an unclosed|the edit changes comments|line text changed|the fence is not|a .+ block |block structure changed|text outside the edit changed|line is not a |wrong heading level|wrapper |not inline raw|not an inline equation|the call does not end|wrong function|content block does not cover|no wrapper node|unsupported marker )/,
    "structure",
  ],
];

export function refusalCategory(reason: string): RefusalCategory {
  for (const [re, cat] of RULES) if (re.test(reason)) return cat;
  return "unknown";
}

// `command` is accepted for future per-command wording; the category already carries the message.
export function refusalMessage(reason: string, command?: string): string {
  void command;
  return CATEGORY_MESSAGES[refusalCategory(reason)];
}
