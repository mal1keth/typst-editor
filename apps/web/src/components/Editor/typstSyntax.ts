// @ts-expect-error alias resolved by vite/vitest; no type declarations for the bare specifier
import { TypstWasmParser } from "typst-syntax-wasm";

export interface TNode {
  kind: string;
  from: number;
  to: number;
  error: string | null;
  children: TNode[];
}

interface RawNode {
  kind: number;
  length: number;
  error?: { message: string } | null;
  children?: RawNode[];
}

interface ParserLike {
  tree(): RawNode;
  free(): void;
}

let kindNames: Map<number, string> | null = null;

function getKindNames(): Map<number, string> {
  if (!kindNames) {
    const pairs = (
      TypstWasmParser as unknown as {
        get_node_types(): [string, number][];
      }
    ).get_node_types();
    kindNames = new Map(pairs.map(([name, id]) => [id, name]));
  }
  return kindNames;
}

function convert(raw: RawNode, from: number, names: Map<number, string>): TNode {
  const children: TNode[] = [];
  let pos = from;
  for (const c of raw.children ?? []) {
    children.push(convert(c, pos, names));
    pos += c.length;
  }
  return {
    kind: names.get(raw.kind) ?? `Unknown${raw.kind}`,
    from,
    to: from + raw.length,
    error: raw.error?.message ?? null,
    children,
  };
}

/** Parse with Typst's own parser. Offsets are absolute UTF-16 units. */
export function parseTypst(text: string): TNode {
  const names = getKindNames();
  const parser = new (TypstWasmParser as unknown as new (t: string) => ParserLike)(text);
  try {
    return convert(parser.tree(), 0, names);
  } finally {
    parser.free();
  }
}

function walk(node: TNode, fn: (n: TNode) => void): void {
  fn(node);
  for (const c of node.children) walk(c, fn);
}

export function collectErrors(root: TNode): { from: number; to: number; message: string }[] {
  const out: { from: number; to: number; message: string }[] = [];
  walk(root, (n) => {
    if (n.error !== null) out.push({ from: n.from, to: n.to, message: n.error });
  });
  return out;
}

export function collectComments(root: TNode): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  walk(root, (n) => {
    if (n.kind === "LineComment" || n.kind === "BlockComment") out.push({ from: n.from, to: n.to });
  });
  return out;
}

export interface Leaf {
  from: number;
  to: number;
  kind: string;
  path: string;
}

export function leaves(root: TNode): Leaf[] {
  const out: Leaf[] = [];
  const rec = (n: TNode, ancestors: string[]) => {
    if (n.children.length === 0) {
      out.push({ from: n.from, to: n.to, kind: n.kind, path: ancestors.join("/") });
      return;
    }
    const next = n === root ? ancestors : [...ancestors, n.kind];
    for (const c of n.children) rec(c, next);
  };
  rec(root, []);
  return out;
}

/** root ... deepest node with node.from <= from && to <= node.to. */
export function pathTo(root: TNode, from: number, to: number): TNode[] {
  const path: TNode[] = [];
  let cur: TNode | undefined = root;
  while (cur && cur.from <= from && to <= cur.to) {
    path.push(cur);
    cur = cur.children.find((c) => c.from <= from && to <= c.to);
  }
  return path;
}
