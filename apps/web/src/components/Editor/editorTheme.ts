/*
 * Paper theme for the code editor.
 *
 * Every colour is a token from styles/tokens.css read through var(--…), so a
 * light/dark switch (data-theme on <html>) recolours the editor with no
 * rebuild. Values follow the spec's "Code editor theme" paragraph
 * (docs/superpowers/specs/2026-12-03-templates-and-paper-redesign-design.md).
 *
 * Selected text: the editor uses the browser's native selection, painted in
 * --selection. Comments, keywords and syntax errors (--syntax-comment,
 * --syntax-keyword, --danger) fall under 4.5:1 on --selection in dark mode,
 * so when selected they switch to --ink; strings, functions and labels keep
 * their colour (at least 4.8:1 on --selection in both modes).
 */
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { HighlightStyle, Language, LanguageSupport, syntaxHighlighting } from "@codemirror/language";
import { styleTags, tags as t } from "@lezer/highlight";
import { typst, typstHighlight, TypstParser } from "codemirror-lang-typst";

const ink = "var(--ink)";
const inkWhenSelected = { "&::selection": { color: ink } };

export const paperTheme: Extension = EditorView.theme({
  "&": {
    backgroundColor: "var(--surface)",
    color: ink,
    fontSize: "13px",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
  },
  ".cm-content": { caretColor: ink },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: ink },

  // Native selection (no drawSelection) plus the drawn layer, in case it is
  // ever enabled.
  ".cm-content ::selection": { backgroundColor: "var(--selection)" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--selection)",
  },

  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--ink) 4%, transparent)" },

  ".cm-gutters": {
    backgroundColor: "var(--surface)",
    color: "var(--subtle)",
    borderRight: "1px solid var(--hairline)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--ink) 4%, transparent)",
    color: ink,
  },

  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--selection)", color: ink },
  "&.cm-focused .cm-nonmatchingBracket": { backgroundColor: "transparent", color: "var(--danger)" },
});

/*
 * Every tag codemirror-lang-typst emits (its `typstHighlight` styleTags), plus
 * the function tag added in typstLanguage() below, mapped to a token. Tags not
 * listed in an accent group are ink, so nothing falls back to a hard-coded or
 * browser default colour.
 */
export const paperHighlight: Extension = syntaxHighlighting(
  HighlightStyle.define([
    // Markup and code that reads as plain text: ink.
    {
      tag: [
        t.content, t.contentSeparator, t.escape, t.quote, t.list, t.definitionOperator,
        t.monospace, t.annotation, t.variableName, t.special(t.variableName), t.special(t.string),
        t.number, t.integer, t.float, t.bool, t.literal,
        t.brace, t.bracket, t.paren, t.separator, t.punctuation,
        t.arithmeticOperator, t.typeOperator, t.updateOperator, t.compareOperator, t.controlOperator,
      ],
      color: ink,
    },
    { tag: t.heading, color: ink, fontWeight: "700" },
    { tag: t.strong, color: ink, fontWeight: "700" },
    { tag: t.emphasis, color: ink, fontStyle: "italic" },
    { tag: t.link, color: ink, textDecoration: "underline" },

    {
      tag: [t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword],
      color: "var(--syntax-keyword)",
      ...inkWhenSelected,
    },
    { tag: t.string, color: "var(--syntax-string)" },
    { tag: [t.comment, t.documentMeta], color: "var(--syntax-comment)", ...inkWhenSelected },
    { tag: [t.function(t.variableName), t.labelName], color: "var(--syntax-fn)" },
    { tag: t.invalid, color: "var(--danger)", ...inkWhenSelected },
  ]),
);

/*
 * codemirror-lang-typst's typst() bundles its own highlight style, with fixed
 * colours (black headings, pink keywords, purple labels) that would mix with
 * paperHighlight. This builds the same language without that style.
 *
 * It also tags the callee of a call and the target of a set rule as a
 * function; the package leaves every identifier a plain variableName. The
 * Ident rules replace the package's Ident rule in the parser's tag source
 * instead of being added with NodeSet.extend, because @lezer/highlight's
 * merge puts the package's context-free rule ahead of contextual ones, so
 * they would never match.
 */
type TagSource = typeof typstHighlight;
// TypstParser's constructor takes the tag source; its typings mark it internal.
const TypstParserCtor = TypstParser as unknown as new (highlighting: TagSource) => TypstParser;

const identTags: TagSource = styleTags({
  "FuncCall/Ident SetRule/Ident": t.function(t.variableName),
  Ident: t.variableName,
});

export function typstLanguage(): LanguageSupport {
  const parser = new TypstParserCtor((type) =>
    type.name === "Ident" ? identTags(type) : typstHighlight(type),
  );
  // Language data (comment tokens) exactly as the package defines it.
  const data = typst().language.data;
  return new LanguageSupport(new Language(data, parser, [parser.updateListener()], "typst"));
}
