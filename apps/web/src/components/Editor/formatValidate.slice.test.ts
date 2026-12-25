/**
 * D-055: validateEdit parses only the blocks an edit touches, one more on each side, and the paragraph breaks around
 * them (sliceRegion). Most rows are edits whose effect leaves the edited block; the others pin where the region ends.
 * Every row also has to be decided as a parse of the whole document decides it (validateEditFull).
 */
import { describe, expect, it } from "vitest";
import { sliceRegion, validateEdit, validateEditFull } from "./formatValidate";

/** Inserts `text` at each ‸ of `doc`; the region is marked with ⟨ and ⟩, or not at all when the whole document is parsed. */
function insert(doc: string, text: string) {
  const pieces = doc.replace(/[⟨⟩]/g, "").split("‸");
  const [before, after] = [pieces.join(""), pieces.join(text)];
  const from = pieces[0]!.length;
  const rest = pieces.at(-1)!.length;
  const span = { beforeFrom: from, beforeTo: before.length - rest, afterFrom: from, afterTo: after.length - rest };
  const info = { parts: [{ span, expect: { type: "insert" as const } }] };
  const marked = doc.replaceAll("‸", "");
  const region = marked.includes("⟨") ? { from: marked.indexOf("⟨"), to: marked.indexOf("⟩") - 1 } : null;
  return { edit: [before, after, info] as const, region };
}

describe("the region an edit is checked in (D-055)", () => {
  it.each([
    ["stays inside its block", "a\n\nb⟨\n\nc\n\nd‸ e\n\nf\n\n⟩g\n\nh", "x", true],
    ["an indented paragraph joins the list before it", "a\n\nb⟨\n\n- c\n\n‸d e\n\nf\n\n⟩g\n\nh", "  ", false],
    ["and the list before a comment", "a\n\nb⟨\n\n- c\n\n/* k */\n\n‸d e\n\nf\n\n⟩g\n\nh", "  ", false],
    ["a raw block swallows the end of the region", "a\n\nb\n\nc\n\nd‸ e\n\nf\n\ng\n\nh", "```", false],
    ["a raw block ends beyond the region", "a\n\nb\n\nc\n\nd‸ e\n\nf\n\ng ```x``` h\n\ni", "```", false],
    ["a comment swallows the end of the region", "a\n\nb\n\nc\n\nd‸ e\n\nf\n\ng\n\nh", "/*", false],
    ["an opened bracket pairs with a stray one beyond the region", "#box[a b]\n\n(z‸)\n\n[z]\n\na]", "[", false],
    ["a bold [ is taken from the ] it paired with", "a\n\n‸b [‸\n\nc\n\nd\n\ne ]", "*", false],
    ["a ] typed between a [ and its ]", "a [\n\nb‸\n\nc\n\nd\n\ne ]", "]", false],
    ["a ] typed far after an unpaired [", "a [\n\nb\n\nc\n\nd‸\n\ne", "]", true],
    ["brackets paired inside the region", "a\n\nb⟨\n\nc [1]\n\nd‸ e\n\nf\n\n⟩g\n\nh", "x", true],
    ["a content block with an error, far before the edit", "#box[a #let ]\n\nb\n\nc\n\nd‸ e\n\nf", "x", false],
  ])("%s", (_name, doc, text, ok) => {
    const { edit, region } = insert(doc, text);
    expect(validateEditFull(...edit).ok).toBe(ok);
    expect(validateEdit(...edit).ok).toBe(ok);
    expect(sliceRegion(...edit)).toEqual(region);
  });
});
