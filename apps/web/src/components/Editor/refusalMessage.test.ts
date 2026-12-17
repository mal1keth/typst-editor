import { describe, expect, it } from "vitest";
import { CATEGORY_MESSAGES, refusalCategory, refusalMessage, type RefusalCategory } from "./refusalMessage";
import { REFUSAL_MESSAGE } from "./formatResult";

const TABLE: [string, RefusalCategory][] = [
  // formatCommands.ts: inline targets
  ["the cursor is on a blank line", "nothing"],
  ["the selection holds only whitespace", "nothing"],
  ["the selection holds only a marker", "marker"],
  ["a label is inside the selection", "label"],
  ["the selection is a label", "label"],
  ["a label follows the selection", "label"],
  ["the selection touches a code statement", "code"],
  ["the selection splits a Strong", "structure"],
  ["the selection splits text that a show rule replaces", "structure"],
  ["the selection splits a character", "character"],
  // formatCommands.ts: lines and refusal(...)
  ["the line holds a code statement", "code"],
  ["the line is part of a raw block, figure or equation", "structure"],
  ["the line holds a content block's bracket", "structure"],
  ["the line holds a label", "label"],
  ["the line is a list item", "marker"],
  ["the line is a heading", "marker"],
  ["the lines are inside raw text", "structure"],
  ["unsupported marker *", "structure"],
  // formatValidate.ts
  ["new syntax error: unclosed delimiter", "structure"],
  ["syntax error in the edit: expected expression", "structure"],
  ["the edit is after an unclosed content block", "structure"],
  ["the edit changes comments", "structure"],
  ["a reference can't go inside maths", "reference"],
  ["a reference can't go inside raw text", "reference"],
  ["a reference can't go inside a code string", "reference"],
  ['maths identifier "hello" is not one character', "maths"],
  ["the selection's ListMarker changed meaning", "structure"],
  ["line text changed", "structure"],
  ["the fence is not one raw block", "structure"],
  ["the edit changes a code statement or a label", "code"],
  ["a p block now joins text of two blocks", "structure"],
  ["a heading block became p", "structure"],
  ["a figure block was split", "structure"],
  ["block structure changed: [p] -> [p, p]", "structure"],
  ["text outside the edit changed at 12", "structure"],
  ["text outside the edit changed meaning at 12", "structure"],
  ["line is not a heading", "structure"],
  ["wrong heading level", "structure"],
  ["wrapper is not in markup", "code"],
  ["wrapper has no delimiters", "structure"],
  ["not inline raw", "structure"],
  ["not an inline equation", "structure"],
  ["wrapper content does not cover the selection", "structure"],
  ["function call is not in markup", "code"],
  ["the call does not end at its closing bracket", "structure"],
  ["wrong function", "structure"],
  ["content block does not cover the selection", "structure"],
  ["no wrapper node (minimal diff)", "structure"],
  ["wrong function (minimal diff)", "structure"],
];

describe("refusalMessage", () => {
  it.each(TABLE)("%s -> %s", (reason, cat) => {
    expect(refusalCategory(reason)).toBe(cat);
    expect(refusalMessage(reason, "bold")).toBe(CATEGORY_MESSAGES[cat]);
  });

  it("falls back to the generic message", () => {
    expect(refusalMessage("something new")).toBe(REFUSAL_MESSAGE);
    expect(refusalMessage("no candidate")).toBe(REFUSAL_MESSAGE);
    expect(refusalMessage("")).toBe(REFUSAL_MESSAGE);
  });

  it("keeps messages short", () => {
    for (const m of Object.values(CATEGORY_MESSAGES)) expect(m.length).toBeLessThanOrEqual(80);
  });
});
