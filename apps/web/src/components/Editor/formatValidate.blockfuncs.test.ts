import { beforeAll, describe, expect, it } from "vitest";
import { BLOCK_FUNCS, BLOCK_WHEN_BLOCK_TRUE } from "./formatValidate";

/**
 * D-057(a): a known-answer test that pins the validator's block-call list to
 * the real compiler (the Typst CLI's HTML export, as in
 * formatCommands.render.fuzz.test.ts). For every block call, `A #f(…) B`
 * renders A and B in separate paragraphs; for a sample of inline calls, B
 * shares A's paragraph.
 *
 * Dropped from D-057(a)'s list: `path`. In Typst 0.15 `path` is the file-path
 * type, not a shape: `A #path("i.svg") B` renders one paragraph (the path's
 * repr inline), so it extends the paragraph like any other call.
 *
 * D-059(d)'s additions (rotate, scale, move, skew, repeat, title, layout,
 * place.flush, polygon.regular) all render as blocks, in HTML and paged
 * output alike, so none is dropped.
 */

// apps/web has no @types/node: Node built-ins are loaded through a variable specifier.
interface Readable {
  on(event: "data", cb: (chunk: Uint8Array) => void): void;
}
interface Child {
  stdin: { end(data: string): void; on(event: "error", cb: (e: Error) => void): void };
  stdout: Readable;
  stderr: Readable;
  on(event: "close", cb: (code: number | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
}
interface NodeApi {
  existsSync(file: string): boolean;
  mkdtempSync(prefix: string): string;
  writeFileSync(file: string, data: string): void;
  tmpdir(): string;
  spawn(cmd: string, args: string[], opts: { stdio: ["pipe", "pipe", "pipe"] }): Child;
}
async function nodeApi(): Promise<NodeApi> {
  const fsName = "node:fs";
  const osName = "node:os";
  const cpName = "node:child_process";
  const fs = (await import(/* @vite-ignore */ fsName)) as Pick<NodeApi, "existsSync" | "mkdtempSync" | "writeFileSync">;
  const os = (await import(/* @vite-ignore */ osName)) as Pick<NodeApi, "tmpdir">;
  const cp = (await import(/* @vite-ignore */ cpName)) as Pick<NodeApi, "spawn">;
  return {
    existsSync: fs.existsSync,
    mkdtempSync: fs.mkdtempSync,
    writeFileSync: fs.writeFileSync,
    tmpdir: os.tmpdir,
    spawn: cp.spawn,
  };
}
const env: Record<string, string | undefined> =
  (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

let node: NodeApi;
let typstBin: string;
let dir: string;

function findTypst(): string {
  const fromEnv = env.TYPST_BIN;
  if (fromEnv) {
    if (!node.existsSync(fromEnv)) throw new Error(`TYPST_BIN is set to ${fromEnv}, but no file exists there`);
    return fromEnv;
  }
  for (const d of (env.PATH ?? "").split(":")) {
    if (d && node.existsSync(`${d}/typst`)) return `${d}/typst`;
  }
  throw new Error("The Typst CLI was not found: set TYPST_BIN or put `typst` on PATH (D-057(a) pins the block list against it).");
}

function concat(chunks: Uint8Array[]): string {
  let len = 0;
  for (const c of chunks) len += c.length;
  const all = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  return new TextDecoder().decode(all);
}

let serial = 0;
/** Compiles `body` in the temp root to HTML; returns the body markup or throws on an error. */
function compile(body: string): Promise<string> {
  const file = `${dir}/case-${serial++}.typ`;
  node.writeFileSync(file, body);
  return new Promise((resolve, reject) => {
    const args = ["compile", "--root", dir, "--features", "html", "--format", "html", "--ignore-system-fonts", file, "-"];
    const child = node.spawn(typstBin, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", (e) => reject(e));
    child.on("close", (code) => {
      const errors = concat(err)
        .split("\n")
        .filter((l) => l.startsWith("error"));
      if (code !== 0 || errors.length > 0) reject(new Error(`${JSON.stringify(body)}: exit ${code}; ${errors.join("; ")}`));
      const html = concat(out);
      const start = html.indexOf("<body>");
      const end = html.lastIndexOf("</body>");
      resolve(start >= 0 && end > start ? html.slice(start + 6, end) : "");
    });
    child.stdin.on("error", () => {}); // typst may exit before reading stdin (EPIPE)
    child.stdin.end("");
  });
}

/** Do the markers ALPHA and OMEGA sit in one `<p>` element? */
function sameParagraph(html: string): boolean {
  return /<p>(?:(?!<\/?p>)[\s\S])*ALPHA(?:(?!<\/?p>)[\s\S])*OMEGA(?:(?!<\/?p>)[\s\S])*<\/p>/.test(html);
}

/** A valid call for every block-list entry (the call after `#`). */
const BLOCK_CALLS: Record<string, string> = {
  figure: "figure[x]",
  table: "table[x]",
  grid: "grid[x]",
  block: "block[x]",
  align: "align(center)[x]",
  place: "place(top)[x]",
  v: "v(1em)",
  pagebreak: "pagebreak()",
  colbreak: "colbreak()",
  columns: "columns(2)[x]",
  image: 'image("i.svg")',
  outline: "outline()",
  bibliography: 'bibliography("r.bib")',
  heading: "heading[x]",
  par: "par[x]",
  parbreak: "parbreak()",
  list: "list[x]",
  enum: "enum[x]",
  terms: "terms(([a], [b]))",
  stack: "stack[x][y]",
  pad: "pad(x: 1em)[x]",
  rect: "rect(width: 1cm, height: 1cm)",
  square: "square()",
  circle: "circle()",
  ellipse: "ellipse()",
  line: "line(length: 1cm)",
  polygon: "polygon((0pt, 0pt), (1pt, 1pt), (0pt, 1pt))",
  curve: "curve(curve.move((0pt, 0pt)), curve.line((1pt, 1pt)))",
  // D-059(d)
  rotate: "rotate(10deg)[x]",
  scale: "scale(50%)[x]",
  move: "move(dx: 1pt)[x]",
  skew: "skew(ax: 10deg)[x]",
  repeat: "repeat[.]",
  title: "title[x]",
  layout: "layout(size => [x])",
  "place.flush": "place.flush()",
  "polygon.regular": "polygon.regular(vertices: 3, size: 1cm)",
  raw: 'raw(block: true, "x")',
  "math.equation": "math.equation(block: true)[x]",
  quote: "quote(block: true)[x]",
};

/** Inline calls: [preamble, call]. */
const INLINE_CALLS: Array<[string, string]> = [
  ["", "lorem(5)"],
  ["", "box[x]"],
  ["", "footnote[A note.]"],
  ["", "strong[x]"],
  ["", "h(1em)"],
  ["", "text(red)[x]"],
  ["", 'link("https://example.org")[x]'],
  ["#let tag(x) = [(#x)]\n", "tag[draft]"],
  ["", "datetime(year: 2024, month: 1, day: 1).display()"],
  ["", 'raw("x")'],
  ["", "math.equation[x]"],
  ["", "quote[x]"],
  ["", 'path("i.svg")'],
];

beforeAll(async () => {
  node = await nodeApi();
  typstBin = findTypst();
  dir = node.mkdtempSync(`${node.tmpdir()}/blockfuncs-`);
  node.writeFileSync(`${dir}/i.svg`, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  node.writeFileSync(`${dir}/r.bib`, "@book{k, title={T}, author={X}, year={2000}}\n");
});

describe("D-057(a): the block-call list agrees with the compiler", () => {
  const entries = [...BLOCK_FUNCS, ...BLOCK_WHEN_BLOCK_TRUE];

  it("every block-list entry has a known-answer call", () => {
    expect(entries.filter((e) => !(e in BLOCK_CALLS))).toEqual([]);
  });

  for (const name of entries) {
    it(`A #${name}(…) B renders A and B in separate paragraphs`, async () => {
      const html = await compile(`ALPHA #${BLOCK_CALLS[name]} OMEGA\n`);
      expect(html).toContain("ALPHA");
      expect(html).toContain("OMEGA");
      expect(sameParagraph(html), html).toBe(false);
    }, 20000);
  }

  for (const [pre, call] of INLINE_CALLS) {
    it(`A #${call} B renders one paragraph`, async () => {
      const html = await compile(`${pre}ALPHA #${call} OMEGA\n`);
      expect(sameParagraph(html), html).toBe(true);
    }, 20000);
  }
});

describe("D-059(c): std-qualified calls", () => {
  it("the Normal text result for a heading before #std.box keeps Title its own paragraph", async () => {
    // formatValidate.i7.test.ts pins the command's result; this compiles it.
    const html = await compile("Title\n\n#std.box[\n- a\n- b\n] after.\n");
    expect(html).toContain("<p>Title</p>");
  }, 20000);

  for (const call of ["std.figure[x]", "std.align(center)[x]", "std.place.flush()"]) {
    it(`A #${call} B renders A and B in separate paragraphs`, async () => {
      const html = await compile(`ALPHA #${call} OMEGA\n`);
      expect(sameParagraph(html), html).toBe(false);
    }, 20000);
  }
});
