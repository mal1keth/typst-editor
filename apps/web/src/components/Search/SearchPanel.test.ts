import { SearchQuery } from "@codemirror/search";
import { expect, it } from "vitest";
import { searchTexts } from "./SearchPanel";

const files = new Map([
  ["main.typ", "= Cats\r\nA cat and a Cat.\nconcat"],
  ["b.typ", "nothing"],
  ["c.typ", "x cat"],
]);
const search = (search: string, options = {}) =>
  searchTexts(files, new SearchQuery({ search, literal: true, ...options })).map((f) => [f.path, ...f.matches.map((m) => `${m.line} ${m.parts.join("|")}`)]);

it("finds matches in every file, with their lines", () => {
  expect(search("cat")).toEqual([["main.typ", "1 = |Cat|s", "2 A |cat| and a Cat.", "2 A cat and a |Cat|.", "3 con|cat|"], ["c.typ", "1 x |cat|"]]);
  expect(search("cat", { caseSensitive: true, wholeWord: true })).toEqual([["main.typ", "2 A |cat| and a Cat."], ["c.typ", "1 x |cat|"]]);
  expect(search("^\\w+$", { regexp: true })).toEqual([["main.typ", "3 |concat|"], ["b.typ", "1 |nothing|"]]);
});

it("gives offsets that match the text it returns, and stops at 500", () => {
  const [main] = searchTexts(files, new SearchQuery({ search: "concat" }));
  expect(main!.text.slice(main!.matches[0]!.from)).toBe("concat");
  const many = searchTexts(new Map([["a", "x".repeat(400)], ["b", "x".repeat(400)]]), new SearchQuery({ search: "x" }));
  expect(many.map((f) => f.matches.length)).toEqual([400, 100]);
});
