import "@/test/dom";
import { expect, it } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { typstLanguage } from "./editorTheme";
import { typstCompletions } from "./typstComplete";

const project = {
  paths: ["main.typ", "refs.bib", "chapters/one.typ", "chapters/two.typ", "img/a.png", "data.csv"],
  active: "chapters/one.typ",
};

/** Types the text before "|" key by key into the middle of a document, as the live parser sees it. */
function typed(marked: string) {
  const [before, after] = marked.split("|") as [string, string];
  const view = new EditorView({
    state: EditorState.create({ doc: `= Start\n\n${after}\n\nlater *b* #emph[c]\n`, extensions: typstLanguage() }),
    parent: document.body,
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  let pos = 9;
  for (const ch of before) view.dispatch({ changes: { from: pos++, insert: ch } });
  return { view, result: typstCompletions(new CompletionContext(view.state, pos, false), project), pos };
}

/** The labels offered at "|", or null when nothing pops up. */
function offered(marked: string): string[] | null {
  const { view, result, pos } = typed(marked);
  if (!result || !result.options.length) return null;
  const prefix = view.state.sliceDoc(result.from, pos);
  return result.options.map((o) => o.label).filter((l) => l.startsWith(prefix));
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
  "#let (a, fi|) = x",
  "#for (k, fi|) in d {}",
  "#import \"two.typ\": fi|",
  "\\@in| <intro>",
  "#image(\"img/a.png\") for fi|",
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
  ["$ #ali| $", ["align"]],
  ["= A <intro>\nsee @in|", ["intro"]],
  ["= A <intro>\nsee @|", ["intro"]],
  ["#include \"|", ["../main.typ", "two.typ"]],
  ["#include \"t|\"", ["two.typ"]],
  ["#import \"../|", ["../main.typ"]],
  ["#figure(\n  image(\"|", ["../img/a.png"]],
  ['#image("../im|, alt: "x")', ["../img/a.png"]],
  ["#bibliography(\"|\")", ["../refs.bib"]],
])("%s offers %j", (doc, want) => expect(offered(doc)).toEqual(want));

it("replaces the whole path when the cursor is inside one", () => {
  const { view, result } = typed('#image("../im|g/a.png")');
  expect(view.state.sliceDoc(result!.from, result!.to)).toBe("../img/a.png");
  const unclosed = typed('#image("../im|, alt: "x")');
  expect(unclosed.result!.to).toBe(unclosed.pos);
});
