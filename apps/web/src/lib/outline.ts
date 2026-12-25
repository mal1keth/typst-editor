import { parseTypst, type TNode } from "@/components/Editor/typstSyntax";

export interface OutlineItem {
  path: string;
  /** Where the heading starts in its file. */
  from: number;
  level: number;
  title: string;
}

type Entry = Omit<OutlineItem, "path"> | { include: string };

/** Node kinds whose source reads as the heading's text; the rest is markup, code or comments. */
const READABLE = /^(Text|Space|SmartQuote|Shorthand|Escape|Link|Math(Text|Ident|Shorthand))$/;

function entries(text: string): Entry[] {
  const out: Entry[] = [];
  const source = (n: TNode) => text.slice(n.from, n.to);
  const readable = (n: TNode): string => (READABLE.test(n.kind) ? source(n) : n.children.map(readable).join(""));
  const walk = (n: TNode) => {
    if (n.kind === "Heading") {
      out.push({ from: n.from, level: n.children[0]!.to - n.from, title: readable(n).trim() });
      return;
    }
    const included = n.kind === "ModuleInclude" && n.children.find((c) => c.kind === "Str");
    if (included) out.push({ include: source(included).slice(1, -1) });
    n.children.forEach(walk);
  };
  walk(parseTypst(text));
  return out;
}

/** The project path `target` names when written in the file `from`. */
function resolvePath(from: string, target: string): string {
  const parts = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/**
 * The document's headings in reading order: those of `main` with its includes followed, or of `active` alone when
 * `main` doesn't include it. Unchanged files are not parsed again.
 */
export function createOutline() {
  const parsed = new Map<string, { text: string; entries: Entry[] }>();
  return (texts: ReadonlyMap<string, string>, main: string, active: string | null): OutlineItem[] => {
    const seen = new Set<string>();
    const visit = (path: string): OutlineItem[] => {
      const text = texts.get(path);
      if (text === undefined || seen.has(path)) return [];
      seen.add(path);
      let file = parsed.get(path);
      if (file?.text !== text) parsed.set(path, (file = { text, entries: entries(text) }));
      return file.entries.flatMap((e) => ("include" in e ? visit(resolvePath(path, e.include)) : [{ path, ...e }]));
    };
    const items = visit(main);
    return !active?.endsWith(".typ") || seen.has(active) ? items : visit(active);
  };
}
