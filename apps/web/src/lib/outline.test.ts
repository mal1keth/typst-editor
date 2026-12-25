import { expect, it } from "vitest";
import { createOutline } from "./outline";

const outline = (files: Record<string, string>, active = "main.typ") =>
  createOutline()(new Map(Object.entries(files)), "main.typ", active).map((h) => `${h.path}:${h.from} ${"=".repeat(h.level)} ${h.title}`);

it("lists real headings only, with their plain text", () => {
  const main = '= A *bold* `raw` #emph[word] $x$ // note\n== Label <l>\n// = no\n```\n= no\n```\na = b\n#let s = "= no"\n=no\n';
  expect(outline({ "main.typ": main })).toEqual(["main.typ:0 = A bold raw word x", "main.typ:41 == Label"]);
});

it("follows includes in reading order, once each, and stops at loops", () => {
  const files = {
    "main.typ": '= One\n#include "ch/a.typ"\n#include "missing.typ"\n= Last',
    "ch/a.typ": '== A\n#include "../b.typ"\n#include "/main.typ"',
    "b.typ": "=== B",
  };
  expect(outline(files)).toEqual(["main.typ:0 = One", "ch/a.typ:0 == A", "b.typ:0 === B", "main.typ:49 = Last"]);
});

it("shows the open file alone when the main file doesn't include it", () => {
  expect(outline({ "main.typ": "= One", "notes.typ": "= Notes" }, "notes.typ")).toEqual(["notes.typ:0 = Notes"]);
});
