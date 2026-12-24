import "@/test/dom";
import { expect, it } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { typstLanguage } from "./editorTheme";
import { typstCompletions } from "./typstComplete";

const project = () => ({
  paths: ["main.typ", "refs.bib", "chapters/one.typ", "chapters/two.typ", "img/a.png", "data.csv"],
  active: "chapters/one.typ",
});

/** The labels offered at "|", or null when nothing pops up. */
function offered(marked: string): string[] | null {
  const pos = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = EditorState.create({ doc, extensions: typstLanguage() });
  ensureSyntaxTree(state, doc.length, 5000);
  const result = typstCompletions(new CompletionContext(state, pos, false), project);
  if (!result || !result.options.length) return null;
  const typed = doc.slice(result.from, pos);
  return result.options.map((o) => o.label).filter((l) => l.startsWith(typed));
}

it.each([
  "plain fig|",
  "She said \"im|",
  "the image(\"im|",
  "`#fig|`",
  "```typ\n#fig|\n```",
  "// #fig|",
  "// #include \"|",
  "`#include \"|`",
  "/* @fo| */ <fox>",
  "#let fi|",
  "#let f(fi|) = 1",
  "#for fi|",
  "#calc.fi|",
  "#figure(ca|: [x])",
  "$ al| $",
  "me@fo| <fox>",
  "see @|",
])("nothing pops up in %s", (doc) => expect(offered(doc)).toBeNull());

it.each<[string, string[]]>([
  ["a #figu| b", ["figure"]],
  ["#{ hea| }", ["heading"]],
  ["#let x = imag|", ["image"]],
  ["#show headi|", ["heading"]],
  ["#figure(capt|)", ["caption"]],
  ["#set text(fon|)", ["font"]],
  ["#figure(imag|)", ["image"]],
  ["#let datum = 1\n#dat|", ["datum", "datetime"]],
  ["$ #ali| $", ["align"]],
  ["= A <intro>\nsee @in|", ["intro"]],
  ["= A <intro>\nsee @|", ["intro"]],
  ["#include \"|", ["../main.typ", "two.typ"]],
  ["#include \"t|\"", ["two.typ"]],
  ["#import \"../|", ["../main.typ"]],
  ["#figure(\n  image(\"|", ["../img/a.png"]],
  ["#bibliography(\"|\")", ["../refs.bib"]],
])("%s offers %j", (doc, want) => expect(offered(doc)).toEqual(want));
