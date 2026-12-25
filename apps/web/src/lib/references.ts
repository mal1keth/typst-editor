/** D-030(f): blank out comments and raw text so labels inside them are ignored. */
function blankNonMarkup(text: string): string {
  return text.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|```[\s\S]*?(?:```|$)|`[^`\n]*`/g, " ");
}

const NAME = "[\\p{L}\\p{M}\\p{N}_][\\p{L}\\p{M}\\p{N}_\\-.:]*";
const LABEL = new RegExp(`<(${NAME})>`, "gu");
/** What Typst reads as one name after `@`; a dot or colon at the end would be read as text. */
const AFTER_AT = new RegExp(`^${NAME}(?<![.:])$`, "u");

const unique = (matches: Iterable<RegExpExecArray>) => [...new Set([...matches].map((m) => m[1]!))];

export function findLabels(text: string): string[] {
  return unique(blankNonMarkup(text).matchAll(LABEL));
}

function findEntries(path: string, text: string): string[] {
  if (path.endsWith(".bib")) return unique(text.matchAll(/^[ \t]*@(?!(?:string|comment|preamble)\b)\w+\s*[{(]\s*([^\s,{}()]+)\s*,/gim));
  if (!/\.ya?ml$/.test(path)) return [];
  // Hayagriva: the top-level keys whose own keys include a type.
  return text.split(/^(?=[^\s#])/m).flatMap((entry) => {
    const [, quoted, plain] = /^(?:["'](.+?)["']|(.+?)):(?=\s)/.exec(entry) ?? [];
    const indent = /\n([ \t]+)[^\s#]/.exec(entry)?.[1];
    return indent && entry.includes(`\n${indent}type:`) ? [quoted ?? plain ?? ""] : [];
  });
}

/** What `@` can name in a project file: a document's labels or a bibliography's entries. */
export function findReferences(path: string, text: string): string[] {
  return path.endsWith(".typ") ? findLabels(text) : findEntries(path, text.replace(/\r\n?/g, "\n")).filter((name) => AFTER_AT.test(name));
}
