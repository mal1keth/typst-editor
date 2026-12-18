// Generates jsdiff-vectors.json with the real diff@8.0.3 package (apps/server's dependency).
// Run: node rust-server/tests/fixtures/gen-jsdiff-vectors.mjs
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const req = createRequire(join(here, "../../../apps/server/package.json"));
const { createPatch } = await import(pathToFileURL(req.resolve("diff")).href);

const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";
const base = lines(20);
const rep = (arr, i, v) => arr.map((x, j) => (j === i ? v : x));
const L = base.split("\n").slice(0, 20);
const cases = [];
const add = (name, o, n, file = "main.typ") => cases.push({ name, file, old: o, new: n });

add("identical", base, base);
add("both empty", "", "");
add("empty to text", "", "hello\nworld\n");
add("text to empty", "hello\nworld\n", "");
add("empty to text no final newline", "", "hello");
add("text no final newline to empty", "hello", "");
add("insert at start", base, "inserted\n" + base);
add("insert in middle", base, L.slice(0, 10).join("\n") + "\nmiddle\n" + L.slice(10).join("\n"));
add("insert at end", base, base + "tail\n");
add("delete at start", base, L.slice(1).join("\n"));
add("delete in middle", base, [...L.slice(0, 9), ...L.slice(10)].join("\n"));
add("delete at end", base, L.slice(0, 19).join("\n") + "\n");
add("replace at start", base, rep(L, 0, "FIRST").join("\n"));
add("replace in middle", base, rep(L, 9, "MIDDLE").join("\n"));
add("replace at end", base, rep(L, 18, "LAST").join("\n") + "\n");
add("two distant changes", base, rep(rep(L, 2, "A"), 17, "B").join("\n"));
add("two close changes merge", base, rep(rep(L, 8, "A"), 11, "B").join("\n"));
add("two changes six lines apart", base, rep(rep(L, 5, "A"), 12, "B").join("\n"));
add("two changes seven lines apart", base, rep(rep(L, 5, "A"), 13, "B").join("\n"));
add("missing final newline on old", "a\nb\nc", "a\nb\nc\n");
add("missing final newline on new", "a\nb\nc\n", "a\nb\nc");
add("missing final newline on both, changed", "a\nb\nc", "a\nB\nc");
add("missing final newline on both, same last line changed", "a\nb\nc", "a\nb\nd");
add("single line no newline", "x", "y");
add("single line newline", "x\n", "y\n");
add("only newlines", "\n\n\n", "\n\n");
add("blank lines inserted", "a\nb\n", "a\n\n\nb\n");
add("CRLF both", "a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n");
add("CRLF to LF", "a\r\nb\r\nc\r\n", "a\nb\nc\n");
add("LF to CRLF", "a\nb\nc\n", "a\r\nb\r\nc\r\n");
add("CRLF missing final newline", "a\r\nb\r\nc", "a\r\nb\r\nc\r\n");
add("lone CR", "a\rb\nc\n", "a\rb\nd\n");
add("trailing whitespace", "a \nb\n", "a\nb\n");
add("non-ASCII", "héllo\nwörld\n日本語\n", "héllo\nwörld!\n日本語\n");
add("emoji and astral", "😀\nb\n𝒳\n", "😀\nc\n𝒳\n");
add("non-ASCII file name", "a\n", "b\n", "Übung/日本.typ");
add("file name with spaces", "a\n", "b\n", "my folder/my file.typ");
add("repeated lines ambiguous 1", "a\na\na\na\n", "a\na\n");
add("repeated lines ambiguous 2", "a\nb\na\nb\na\nb\n", "b\na\nb\na\n");
add("repeated lines ambiguous 3", "x\ny\nx\ny\nx\n", "y\nx\ny\nx\ny\n");
add("repeated lines insert among duplicates", "a\na\na\n", "a\na\na\na\n");
add("repeated blocks", "{\n}\n{\n}\n{\n}\n", "{\n}\n{\nx\n}\n{\n}\n");
add("swap two lines", "one\ntwo\nthree\nfour\n", "one\nthree\ntwo\nfour\n");
add("move block", lines(12), lines(12).split("\n").slice(0, 12).filter((_, i) => i >= 4 || i < 1).concat(["line 2", "line 3", "line 4"]).join("\n") + "\n");
add("complete rewrite", lines(8), lines(8, (i) => `other ${i}`));
add("typst document", "#set page(width: 10cm)\n= Title\n\nSome text.\n\n#lorem(20)\n", "#set page(width: 12cm)\n= Title\n\nSome text here.\n\n#lorem(20)\n\n== More\n");
add("long common prefix and suffix", lines(100), lines(100).replace("line 50\n", "line fifty\n"));
add("many scattered edits", lines(60), lines(60).split("\n").map((l, i) => (i % 7 === 3 ? l + " edited" : l)).join("\n"));
add("delete whole middle", lines(30), lines(5) + lines(30).split("\n").slice(25).join("\n"));
add("create from nothing", "", lines(5), "new/file.typ");
add("delete to nothing", lines(5), "", "old/file.typ");

// seeded fuzz over a tiny alphabet: lots of ties
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const alpha = ["a", "b", "c", "", "x"];
const gen = (n, nl) => Array.from({ length: n }, () => alpha[Math.floor(rnd() * alpha.length)]).join("\n") + (nl ? "\n" : "");
for (let i = 0; i < 80; i++) {
  const o = gen(Math.floor(rnd() * 14), rnd() < 0.7);
  const n = gen(Math.floor(rnd() * 14), rnd() < 0.7);
  add(`fuzz ${i}`, o, n);
}
for (let i = 0; i < 20; i++) {
  const o = gen(30 + Math.floor(rnd() * 20), true);
  const arr = o.split("\n");
  for (let k = 0; k < 4; k++) arr[Math.floor(rnd() * arr.length)] = alpha[Math.floor(rnd() * alpha.length)];
  add(`fuzz long ${i}`, o, arr.join("\n"));
}

const out = cases.map((c) => ({ name: c.name, file: c.file, old: c.old, new: c.new, patch: createPatch(c.file, c.old, c.new, "", "", { context: 3 }) }));
writeFileSync(join(here, "jsdiff-vectors.json"), JSON.stringify(out, null, 1) + "\n");
console.log(`wrote ${out.length} vectors`);
