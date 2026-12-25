import { expect, it } from "vitest";
import { findReferences } from "./references";

it("finds the labels of a document", () => {
  expect(findReferences("a.typ", "= A <a>\n// <no>\n`<no>` <b> <a>")).toEqual(["a", "b"]);
});

it("finds the entries of a bibliography", () => {
  const bib = '@string{x = "y"}\n@article{knuth84,\n  title = {a, b},\n}\n  @Book( doe:2020 , title = "@misc{no, }")\n@comment{no, z}';
  expect(findReferences("refs.bib", bib)).toEqual(["knuth84", "doe:2020"]);
  // Typst would read only part of these after an @.
  expect(findReferences("refs.bib", "@misc{conf/foo, a={b}}\n@misc{a+b,}\n@misc{end:,}")).toEqual([]);
  const yaml = 'harry:\n  type: Book\n  title: Harry\n# no: x\nnet-work:\n  title: "a: b"\n  type: Web\n"doe:2020":\n  type: Web\nroe:2021:\n  type: Web\n';
  expect(findReferences("refs.yml", yaml)).toEqual(["harry", "net-work", "doe:2020", "roe:2021"]);
  expect(findReferences("ci.yml", "on: push\njobs:\n  a: b\nservices:\n  db:\n    type: x")).toEqual([]);
});
