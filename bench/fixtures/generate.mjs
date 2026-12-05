#!/usr/bin/env node
// Deterministic Typst fixture generator for the typst-editor performance benchmark.
//
//   node bench/fixtures/generate.mjs [--out bench/.fixtures] [--sizes 10,100,300,1000]
//     [--kinds prose,math,tables,images,include,template] [--typst <typst 0.14.2 binary>]
//     [--calibrate] [--force] [--no-typst]
//
// Output: <out>/<kind>-<size>/ (project files as on disk + bench-manifest.json) and
// <out>/template-<slug>/. Pages are measured with the Typst 0.14.2 CLI (downloaded and
// sha256-verified by bench/native/typst-bin.mjs when no --typst is given) and the content
// amount is adjusted until the page count is within +-6 % of the target.
//
// Library use:  import { generateFixtures } from "./generate.mjs";
//   await generateFixtures({ out, sizes, kinds, typst, calibrate, force, log })  -> manifests[]
import { deflateSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTypst, FONT_DIR, REPO_ROOT, TYPST_VERSION } from "../native/typst-bin.mjs";

export const GEN_VERSION = 2;
const here = dirname(fileURLToPath(import.meta.url));
const CALIBRATION_FILE = join(here, "calibration.json");
export const DEFAULT_OUT = join(REPO_ROOT, "bench/.fixtures");
export const KINDS = ["prose", "math", "tables", "images", "include", "template"];
export const SIZES = [10, 100, 300, 1000];
const TEMPLATES = ["employee-handbook", "gst-tax-invoice", "mutual-nda"];
const TOLERANCE = 0.06; // regenerate when the page count is further than this from the target

// ---------------------------------------------------------------------------------------------
// PRNG

function seedOf(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
class Rng {
  constructor(seed) { this.s = seed >>> 0; }
  next() {
    this.s = (this.s + 0x6d2b79f5) | 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), 1 | this.s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(a, b) { return a + Math.floor(this.next() * (b - a + 1)); }
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
  chance(p) { return this.next() < p; }
}

// ---------------------------------------------------------------------------------------------
// Text generation (letters only, so nothing can be mistaken for markup or a list marker)

const FUNCTION_WORDS = ["the", "of", "and", "to", "in", "a", "is", "that", "for", "with", "as", "on", "by", "this", "are", "from", "which", "an", "be", "or", "at", "it", "not", "can", "has"];
const ONSETS = ["b", "d", "f", "g", "k", "l", "m", "n", "p", "r", "s", "t", "v", "z", "br", "tr", "st", "pl", "ch", "sh", "th", "gr", "cl", "pr", "fl", "sp", "c", "h", "w"];
const VOWELS = ["a", "e", "i", "o", "u", "a", "e", "i", "o", "ai", "ea", "ou", "io", "ia"];
const CODAS = ["", "", "", "n", "r", "s", "t", "l", "m", "nd", "st", "ng", "rt", "ct", "x"];

class TextGen {
  constructor(rng) {
    this.rng = rng;
    this.vocab = [];
    for (let i = 0; i < 1400; i++) {
      let w = "";
      const syl = rng.pick([1, 2, 2, 2, 3, 3, 4]);
      for (let k = 0; k < syl; k++) w += rng.pick(ONSETS) + rng.pick(VOWELS) + (k === syl - 1 ? rng.pick(CODAS) : rng.pick(["", "", "n", "r", "s", "l"]));
      this.vocab.push(w);
    }
  }
  word() {
    const r = this.rng;
    if (r.chance(0.32)) return r.pick(FUNCTION_WORDS);
    return this.vocab[Math.floor(this.vocab.length * Math.pow(r.next(), 2.1))];
  }
  cap(w) { return w[0].toUpperCase() + w.slice(1); }
  title() {
    const n = this.rng.int(2, 4);
    const ws = [];
    for (let i = 0; i < n; i++) { let w = this.vocab[this.rng.int(0, this.vocab.length - 1)]; ws.push(this.cap(w)); }
    return ws.join(" ");
  }
  // Returns tokens {s, plain}; plain=false when the token carries markup (never ends a candidate edit line).
  sentence(opts = {}) {
    const r = this.rng;
    const n = r.int(7, 20);
    const toks = [];
    for (let i = 0; i < n; i++) {
      let w = this.word();
      let plain = true;
      if (i === 0) w = this.cap(w);
      const x = r.next();
      if (i > 0 && i < n - 1 && !FUNCTION_WORDS.includes(w)) {
        if (x < 0.035) { w = `_${w}_`; plain = false; }
        else if (x < 0.07) { w = `*${w}*`; plain = false; }
        else if (x < 0.085 && opts.code !== false) { w = "`" + w + "`"; plain = false; }
      }
      if (i > 2 && i < n - 2 && plain && r.chance(0.08)) w += ",";
      if (opts.math && i > 1 && i < n - 1 && r.chance(opts.math)) { toks.push({ s: opts.math$(), plain: false }); }
      toks.push({ s: w, plain });
    }
    const last = toks[toks.length - 1];
    last.s += "."; 
    if (opts.footnotes && r.chance(opts.footnotes)) {
      const idx = r.int(1, n - 2);
      if (toks[idx].plain) {
        const fn = [];
        for (let i = 0; i < r.int(5, 11); i++) fn.push(this.word());
        toks[idx].s += `#footnote[${this.cap(fn.join(" "))}.]`;
        toks[idx].plain = false;
      }
    }
    if (opts.refs && opts.refs.length && r.chance(opts.refs.chance ?? 0.06)) {
      const idx = r.int(2, n - 3);
      toks.splice(idx, 0, { s: r.pick(["see", "in", "cf."]), plain: true }, { s: "@" + r.pick(opts.refs), plain: false });
    }
    return toks;
  }
  paragraph(opts = {}) {
    const toks = [];
    const n = this.rng.int(opts.min ?? 3, opts.max ?? 7);
    for (let i = 0; i < n; i++) toks.push(...this.sentence(opts));
    return toks;
  }
}

function wrap(tokens, width, indent = "") {
  const lines = [];
  let cur = "";
  let lastPlain = true;
  for (const t of tokens) {
    if (cur && (indent.length + cur.length + 1 + t.s.length > width)) {
      lines.push({ s: indent + cur, plain: lastPlain });
      cur = "";
    }
    cur = cur ? cur + " " + t.s : t.s;
    lastPlain = t.plain;
  }
  if (cur) lines.push({ s: indent + cur, plain: lastPlain });
  return lines;
}

class SrcFile {
  constructor() { this.lines = []; this.cands = []; }
  line(s = "") { this.lines.push(...s.split("\n")); return this.lines.length; }
  blank() { if (this.lines[this.lines.length - 1] !== "") this.lines.push(""); }
  para(tokens, tag) {
    const ls = wrap(tokens, 82);
    ls.forEach((l, i) => {
      this.lines.push(l.s);
      // a candidate edit line: inside the paragraph (not its last line), ends with a plain word
      if (i < ls.length - 1 && l.plain) this.cands.push({ line: this.lines.length, tag });
    });
    this.lines.push("");
  }
  list(tokenLists, marker) {
    for (const toks of tokenLists) for (const [i, l] of wrap(toks, 82, "  ").entries()) this.lines.push(i === 0 ? marker + " " + l.s.trimStart() : l.s);
    this.lines.push("");
  }
  text() { return this.lines.join("\n") + "\n"; }
  firstCand(tag) { return this.cands.find((c) => c.tag === tag)?.line; }
  lastCand(tag) { const a = this.cands.filter((c) => c.tag === tag); return a.length ? a[a.length - 1].line : undefined; }
}

// ---------------------------------------------------------------------------------------------
// Math generation (single letters / known identifiers only, so everything is valid Typst math)

class MathGen {
  constructor(rng) { this.r = rng; }
  v() { return this.r.pick(["x", "y", "z", "t", "u", "v", "w", "n", "k", "m", "s"]); }
  g() { return this.r.pick(["alpha", "beta", "gamma", "delta", "theta", "lambda", "mu", "sigma", "omega", "phi", "epsilon", "rho"]); }
  fn() { return this.r.pick(["f", "g", "h", "p", "q"]); }
  atom() {
    const r = this.r, x = r.next();
    let a = x < 0.45 ? this.v() : x < 0.65 ? this.g() : x < 0.8 ? String(r.int(1, 9)) : r.pick(["pi", "e", "a", "b", "c"]);
    const y = r.next();
    if (y < 0.18) a += "_" + r.pick(["i", "j", "k", "n", "0", "1", "2", "(i+1)", "(i j)"]);
    else if (y < 0.3) a += "^" + r.pick(["2", "3", "n", "(n+1)", "(-1)", "k"]);
    return a;
  }
  term(d) {
    const r = this.r, x = r.next();
    if (d <= 0 || x < 0.35) return this.atom();
    if (x < 0.5) return `(${this.expr(d - 1)})/(${this.expr(d - 1)})`;
    if (x < 0.58) return `sqrt(${this.expr(d - 1)})`;
    if (x < 0.68) return `${r.pick(["sin", "cos", "exp", "log", "tan"])}(${this.expr(d - 1)})`;
    if (x < 0.76) return `${this.fn()}(${this.v()})`;
    if (x < 0.84) return `(${this.expr(d - 1)})^${r.pick(["2", "3", "n", "(k+1)"])}`;
    if (x < 0.9) return `e^(${this.expr(d - 1)})`;
    if (x < 0.95) return `${this.fn()}_${r.pick(["n", "k", "i"])}(${this.v()})`;
    return `abs(${this.expr(d - 1)})`;
  }
  expr(d = 1) {
    const r = this.r, n = r.int(1, 3);
    let s = this.term(d);
    for (let i = 1; i < n; i++) s += ` ${r.pick(["+", "-", "+", "dot", "times"])} ` + this.term(d);
    return s;
  }
  inline() {
    const r = this.r, x = r.next();
    if (x < 0.2) return `$${this.v()} in ${r.pick(["RR", "NN", "ZZ", "CC"])}$`;
    if (x < 0.4) return `$${this.atom()} + ${this.atom()}$`;
    if (x < 0.55) return `$sum_(i=1)^n ${this.atom()}$`;
    if (x < 0.7) return `$${this.fn()}(${this.v()}) = ${this.expr(1)}$`;
    if (x < 0.8) return `$O(n log n)$`;
    if (x < 0.9) return `$(${this.atom()})/(${this.atom()})$`;
    return `$${this.expr(1)}$`;
  }
  display() {
    const r = this.r, x = r.next(), v = this.v();
    const lim = () => r.pick(["0", "1", "a", "b", "pi", "infinity", "-infinity", "2 pi"]);
    if (x < 0.14) return `integral_(${lim()})^(${lim()}) ${this.expr(1)} dif ${v} = ${this.expr(1)}`;
    if (x < 0.26) return `sum_(k=${r.int(0, 1)})^(${r.pick(["n", "N", "infinity"])}) ${this.expr(1)} = ${this.expr(1)}`;
    if (x < 0.32) return `product_(i=1)^(n) ${this.atom()} = ${this.expr(1)}`;
    if (x < 0.4) return `lim_(${v} -> ${r.pick(["0", "infinity", "a"])}) ${this.expr(1)} = ${this.expr(1)}`;
    if (x < 0.5) return `${this.fn()}(${v}) = (${this.expr(1)})/(${this.expr(1)}) + ${this.expr(1)}`;
    if (x < 0.62) {
      const n = r.int(2, 4), rows = [];
      for (let i = 1; i <= n; i++) rows.push(Array.from({ length: n }, (_, j) => `a_(${i} ${j + 1})`).join(", "));
      return `bold(${r.pick(["A", "B", "M"])}) = mat(${rows.join("; ")})${r.chance(0.5) ? ` , quad det(bold(A)) = ${this.expr(1)}` : ""}`;
    }
    if (x < 0.72) return `${this.fn()}(${v}) = cases(${this.expr(1)} "if" ${v} < ${r.int(0, 3)}, ${this.expr(1)} "if" ${v} >= ${r.int(0, 3)}${r.chance(0.4) ? `, ${this.expr(1)} "otherwise"` : ""})`;
    if (x < 0.8) return `(dif ${this.fn()})/(dif ${v}) = lim_(h -> 0) (${this.fn()}(${v} + h) - ${this.fn()}(${v}))/h`;
    if (x < 0.86) return `(partial ${this.v()})/(partial t) = ${this.g()} nabla^2 ${this.v()} + ${this.expr(1)}`;
    if (x < 0.92) return `vec(${this.atom()}, ${this.atom()}, ${this.atom()}) = mat(${this.atom()}, ${this.atom()}; ${this.atom()}, ${this.atom()}) vec(${this.atom()}, ${this.atom()})`;
    // aligned multi-line derivation
    const n = r.int(2, 4), parts = [`${this.fn()}(${v}) &= ${this.expr(1)}`];
    for (let i = 1; i < n; i++) parts.push(`&= ${this.expr(1)}`);
    return parts.join(" \\\n  ");
  }
}

// ---------------------------------------------------------------------------------------------
// PNG generation (zlib only)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Photo-like image: smooth colour gradients + soft blobs + uniform noise of +-noise. */
export function makePng({ w, h, seed, noise }) {
  const rng = new Rng(seed);
  const blobs = Array.from({ length: 9 }, () => ({ x: rng.next() * w, y: rng.next() * h, r: (0.08 + rng.next() * 0.25) * w, c: [rng.next() * 255, rng.next() * 255, rng.next() * 255], a: 0.3 + rng.next() * 0.5 }));
  const ph = [rng.next() * 6.28, rng.next() * 6.28, rng.next() * 6.28];
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let p = 0;
  for (let y = 0; y < h; y++) {
    raw[p++] = 1; // PNG filter "Sub": gradients compress well, the noise sets the final size
    let l0 = 0, l1 = 0, l2 = 0;
    for (let x = 0; x < w; x++) {
      const base = [0, 1, 2].map((k) => 128 + 90 * Math.sin((x / w) * (2 + k) + ph[k]) * Math.cos((y / h) * (1.5 + k) + ph[(k + 1) % 3]));
      const col = base.slice();
      for (const b of blobs) {
        const d2 = ((x - b.x) ** 2 + (y - b.y) ** 2) / (b.r * b.r);
        if (d2 < 9) { const f = b.a * Math.exp(-d2); for (let k = 0; k < 3; k++) col[k] += (b.c[k] - col[k]) * f; }
      }
      for (let k = 0; k < 3; k++) {
        const v = col[k] + (rng.next() * 2 - 1) * noise;
        const q = v < 0 ? 0 : v > 255 ? 255 : v | 0;
        const left = k === 0 ? l0 : k === 1 ? l1 : l2;
        raw[p++] = (q - left) & 255;
        if (k === 0) l0 = q; else if (k === 1) l1 = q; else l2 = q;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}
// roughly 0.3 / 0.9 / 1.8 / 3 MB (every one well under the 5 MB files-all limit)
const PNG_SPECS = [
  { w: 640, h: 480, noise: 2 },
  { w: 1000, h: 750, noise: 2 },
  { w: 1400, h: 1050, noise: 2.5 },
  { w: 1800, h: 1350, noise: 2.5 },
];
let pngCache = null;
function getPngs() {
  if (!pngCache) pngCache = PNG_SPECS.map((s, i) => ({ path: `images/photo-${i + 1}.png`, data: makePng({ ...s, seed: 1000 + i }) }));
  return pngCache;
}

// ---------------------------------------------------------------------------------------------
// Document builders. Each returns { files: [{path, content: string|Buffer}], edit: {file, startLine, endLine} }

const PREAMBLE = (title) => `#set document(title: "${title}", author: "Benchmark Fixture")
#set page(paper: "a4", numbering: "1")
#set text(lang: "en")
#set par(justify: true, leading: 0.65em)
#set heading(numbering: "1.1")
#show heading.where(level: 1): set block(above: 1.6em, below: 1em)
#show heading.where(level: 2): set block(above: 1.3em, below: 0.8em)
#show link: set text(fill: rgb("#1a4d8f"))
`;

function titlePage(f, tg, title, extra = "") {
  f.line(`#align(center)[`);
  f.line(`  #v(3em)`);
  f.line(`  #text(size: 24pt, weight: "bold")[${title}] \\`);
  f.line(`  #v(0.6em)`);
  f.line(`  #text(size: 13pt)[Benchmark Fixture Working Group] \\`);
  f.line(`  #text(size: 11pt, style: "italic")[Technical report, revision A]`);
  f.line(`]`);
  f.line(`#v(2em)`);
  f.line(`#align(center)[#heading(numbering: none, outlined: false)[Abstract]]`);
  f.blank();
  const abs = [tg.paragraph({ min: 5, max: 7, code: false }), tg.paragraph({ min: 4, max: 6, code: false })];
  for (const a of abs) f.para(a, "abstract");
  if (extra) f.line(extra);
  f.line("#pagebreak()");
  f.line("#outline(depth: 2)");
  f.line("#pagebreak()");
  f.blank();
}
function conclusion(f, tg, refs) {
  f.line("#pagebreak(weak: true)");
  f.line("= Concluding remarks <sec-concl>");
  f.blank();
  for (let i = 0; i < 3; i++) f.para(tg.paragraph({ min: 4, max: 6, refs, footnotes: 0.1 }), "conclusion");
}

function proseBlock(f, tg, rng, refs) {
  const x = rng.next();
  const o = { refs, footnotes: 0.035 };
  if (x < 0.78) f.para(tg.paragraph(o), "body");
  else if (x < 0.88) f.list(Array.from({ length: rng.int(3, 6) }, () => tg.sentence({ code: false })), "-");
  else if (x < 0.94) f.list(Array.from({ length: rng.int(3, 5) }, () => tg.sentence({ code: false })), "+");
  else {
    f.line("```");
    for (let i = 0; i < rng.int(3, 6); i++) f.line(`${"  ".repeat(rng.int(0, 2))}${tg.word()}(${tg.word()}, ${tg.word()}) -> ${tg.word()}_${tg.word()};`);
    f.line("```");
    f.blank();
  }
}

function proseSection(f, tg, rng, idx, ctx, figures, scale = 1) {
  const label = `sec-${idx + 1}`;
  f.line(`= ${tg.title()} <${label}>`);
  f.blank();
  const refs = ctx.labels.slice(-40);
  if (refs.length) refs.chance = 0.08;
  f.para(tg.paragraph({ refs, footnotes: 0.04 }), "body");
  const subs = scale < 0.6 ? 1 : rng.int(2, 3);
  for (let s = 0; s < subs; s++) {
    f.line(`== ${tg.title()}`);
    f.blank();
    const nb = Math.max(1, Math.round(rng.int(5, 8) * scale));
    for (let b = 0; b < nb; b++) {
      proseBlock(f, tg, rng, refs);
      if (figures && s === 0 && b === 2 && idx % figures.every === figures.offset) {
        const n = ctx.figs++;
        const img = figures.images[n % figures.images.length];
        f.line(`#figure(`);
        f.line(`  image("${img.path}", width: 85%),`);
        f.line(`  caption: [${tg.cap(Array.from({ length: rng.int(5, 10) }, () => tg.word()).join(" "))}.],`);
        f.line(`) <fig-${n + 1}>`);
        f.blank();
        f.para([{ s: "As", plain: true }, { s: "shown", plain: true }, { s: "in", plain: true }, { s: `@fig-${n + 1},`, plain: false }, ...tg.sentence({ code: false })], "body");
      }
    }
  }
  ctx.labels.push(label);
}

function buildProse(name, units, { images } = {}) {
  const rng = new Rng(seedOf(name)), tg = new TextGen(rng);
  const f = new SrcFile(), ctx = { labels: [], figs: 0 };
  const title = images ? "Illustrated Field Notes" : "A Long Report on Pseudo-Linguistic Structures";
  f.line(PREAMBLE(title).trimEnd());
  f.blank();
  titlePage(f, tg, title);
  const figures = images ? { images, every: 5, offset: 2 } : null;
  for (let i = 0; i < Math.ceil(units); i++) proseSection(f, tg, rng, i, ctx, figures, Math.min(1, units - i));
  conclusion(f, tg, ctx.labels.slice(-30));
  const files = [{ path: "main.typ", content: f.text() }];
  if (images) for (const im of images) files.push({ path: im.path, content: im.data });
  return { files, edit: { file: "main.typ", startLine: f.firstCand("abstract"), endLine: f.firstCand("conclusion") } };
}

function buildMath(name, units) {
  const rng = new Rng(seedOf(name)), tg = new TextGen(rng), mg = new MathGen(rng);
  const f = new SrcFile();
  f.line(PREAMBLE("Notes on Analysis and Linear Algebra").trimEnd());
  f.line(`#set math.equation(numbering: "(1)")`);
  f.line(`#let theorem(body) = block(width: 100%, inset: 9pt, fill: luma(243), radius: 2pt)[*Theorem.* #body]`);
  f.line(`#let lemma(body) = block(width: 100%, inset: 9pt, stroke: (left: 1.5pt + luma(120)))[*Lemma.* #body]`);
  f.blank();
  titlePage(f, tg, "Notes on Analysis and Linear Algebra");
  const labels = [], eqs = [];
  let eq = 0;
  const mathOpts = (extra) => ({ math: 0.07, math$: () => mg.inline(), ...extra });
  const displayEq = () => {
    const src = mg.display();
    const lab = `eq-${++eq}`;
    const ml = src.includes("\n");
    f.line(ml ? `$ ${src} $ <${lab}>` : `$ ${src} $ <${lab}>`);
    f.blank();
    eqs.push(lab);
  };
  for (let i = 0; i < Math.ceil(units); i++) {
    const label = `sec-${i + 1}`;
    f.line(`= ${tg.title()} <${label}>`);
    f.blank();
    const n = Math.max(2, Math.round(rng.int(7, 11) * Math.min(1, units - i)));
    for (let b = 0; b < n; b++) {
      const x = rng.next();
      if (x < 0.34) {
        const refs = eqs.slice(-30);
        refs.chance = 0.12;
        f.para(tg.paragraph(mathOpts({ min: 2, max: 4, refs, footnotes: 0.02 })), "body");
      } else if (x < 0.42) {
        const kind = rng.pick(["theorem", "lemma"]);
        f.line(`#${kind}[`);
        f.para([{ s: "Let", plain: true }, { s: mg.inline(), plain: false }, ...tg.sentence({ math: 0.12, math$: () => mg.inline(), code: false })].map((t) => ({ ...t })), null);
        displayEq();
        f.line("]");
        f.blank();
      } else if (x < 0.5) {
        f.line(`== ${tg.title()}`);
        f.blank();
      } else {
        displayEq();
        if (rng.chance(0.4)) f.para(tg.paragraph(mathOpts({ min: 1, max: 2 })), "body");
      }
    }
    labels.push(label);
  }
  conclusion(f, tg, labels.slice(-20));
  return { files: [{ path: "main.typ", content: f.text() }], edit: { file: "main.typ", startLine: f.firstCand("abstract"), endLine: f.firstCand("conclusion") } };
}

function buildTables(name, units) {
  const rng = new Rng(seedOf(name)), tg = new TextGen(rng);
  const f = new SrcFile();
  f.line(PREAMBLE("Quarterly Data Tables").trimEnd());
  f.line(`#set table(stroke: 0.5pt + luma(170), inset: 5pt)`);
  f.blank();
  titlePage(f, tg, "Quarterly Data Tables");
  const labels = [];
  for (let t = 0; t < units; t++) {
    const label = `sec-${t + 1}`;
    f.line(`= Dataset ${tg.title()} <${label}>`);
    f.blank();
    const refs = labels.slice(-20);
    refs.chance = 0.1;
    f.para(tg.paragraph({ min: 2, max: 3, refs }), "body");
    const rows = rng.int(85, 115);
    f.line(`#table(`);
    f.line(`  columns: (auto, 1fr, 1fr, auto, auto, 1fr),`);
    f.line(`  align: (right, left, left, right, right, left),`);
    f.line(`  fill: (_, y) => if y > 0 and calc.odd(y) { luma(244) },`);
    f.line(`  table.header([*No.*], [*Name*], [*Category*], [*Amount*], [*Change*], [*Status*]),`);
    for (let r = 1; r <= rows; r++) {
      const amount = (rng.next() * 90000).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      const change = (rng.next() * 30 - 12).toFixed(1);
      f.line(`  [${r}], [${tg.cap(tg.word())} ${tg.cap(tg.word())}], [${tg.word()}], [${amount}], [${change}%], [${rng.pick(["open", "closed", "pending", "review", "archived", "active"])}],`);
    }
    f.line(`)`);
    f.blank();
    if (rng.chance(0.6)) f.para(tg.paragraph({ min: 1, max: 3, refs }), "body");
    labels.push(label);
  }
  conclusion(f, tg, labels.slice(-20));
  return { files: [{ path: "main.typ", content: f.text() }], edit: { file: "main.typ", startLine: f.firstCand("abstract"), endLine: f.firstCand("conclusion") } };
}

function buildInclude(name, units) {
  const rng = new Rng(seedOf(name)), tg = new TextGen(rng);
  const chapters = Math.max(2, Math.round(units / 5)); // ~5 pages per chapter file
  const lib = new SrcFile();
  lib.line(`// Shared helpers imported by every chapter.`);
  lib.line(`#let accent = rgb("#1a4d8f")`);
  lib.line(`#let kw(body) = text(weight: "bold", fill: accent)[#body]`);
  lib.line(`#let note(body) = block(width: 100%, inset: 8pt, fill: luma(245), radius: 2pt, stroke: (left: 2pt + accent))[#body]`);
  lib.line(`#let callout(title, body) = block(width: 100%, inset: 9pt, stroke: 0.6pt + luma(160), radius: 3pt)[`);
  lib.line(`  #text(weight: "bold")[#title] \\`);
  lib.line(`  #body`);
  lib.line(`]`);
  lib.line(`#let term(word, def) = [#kw(word): #def]`);
  lib.line(`#let aside(body) = text(size: 9.5pt, fill: luma(80))[#body]`);
  const main = new SrcFile();
  main.line(PREAMBLE("Collected Chapters").trimEnd());
  main.blank();
  titlePage(main, tg, "Collected Chapters");
  main.line(`#import "lib.typ": *`);
  main.blank();
  const out = [];
  let ch1 = null;
  const labels = [];
  for (let c = 0; c < chapters; c++) {
    const nsec = Math.floor(((c + 1) * units) / chapters) - Math.floor((c * units) / chapters);
    const num = String(c + 1).padStart(3, "0");
    const f = new SrcFile();
    f.line(`#import "../lib.typ": *`);
    f.blank();
    f.line(`= ${tg.title()} <ch-${num}>`);
    f.blank();
    const refs = labels.slice(-30);
    refs.chance = 0.1;
    f.para(tg.paragraph({ refs, footnotes: 0.04 }), "start");
    for (let s = 0; s < Math.max(1, nsec); s++) {
      f.line(`== ${tg.title()}`);
      f.blank();
      const nb = rng.int(5, 8);
      for (let b = 0; b < nb; b++) {
        const x = rng.next();
        if (x < 0.07) { f.line(`#note[${wrap(tg.paragraph({ min: 1, max: 2, code: false }), 200)[0].s}]`); f.blank(); }
        else if (x < 0.1) { f.line(`#callout[${tg.title()}][${wrap(tg.sentence({ code: false }), 200)[0].s}]`); f.blank(); }
        else if (x < 0.14) { f.line(`#term[${tg.word()}][${wrap(tg.sentence({ code: false }), 200)[0].s}]`); f.blank(); }
        else proseBlock(f, tg, rng, refs);
      }
    }
    f.para(tg.paragraph({ min: 3, max: 5 }), "end");
    if (c === 0) ch1 = f;
    out.push({ path: `chapters/ch-${num}.typ`, content: f.text() });
    labels.push(`ch-${num}`);
    main.line(`#include "chapters/ch-${num}.typ"`);
  }
  main.blank();
  main.line("#pagebreak(weak: true)");
  main.line("= Concluding remarks");
  main.blank();
  for (let i = 0; i < 3; i++) main.para(tg.paragraph({ min: 4, max: 6, refs: labels.slice(-10) }), "conclusion");
  return {
    files: [{ path: "main.typ", content: main.text() }, { path: "lib.typ", content: lib.text() }, ...out],
    edit: { file: out[0].path, startLine: ch1.firstCand("start"), endLine: ch1.lastCand("end") ?? ch1.lastCand("body") },
    // include fixtures edit a chapter, not page 1 / the last page
    editNote: "edit target is chapter 1 (not the first/last page of the document)",
  };
}

const BUILDERS = {
  prose: (n, u) => buildProse(n, u),
  math: (n, u) => buildMath(n, u),
  tables: (n, u) => buildTables(n, u),
  images: (n, u) => buildProse(n, u, { images: getPngs() }),
  include: (n, u) => buildInclude(n, u),
};
// pages ~= c + m * units  (c: title + outline + conclusion + non-linear overhead; refined by --calibrate)
const DEFAULT_CAL = {
  prose: { c: 3, m: 2.6 },
  math: { c: 3, m: 1.0 },
  tables: { c: 3, m: 2.9 },
  images: { c: 3, m: 2.7 },
  include: { c: 3, m: 2.6 },
};
function loadCal() {
  try { return { ...DEFAULT_CAL, ...JSON.parse(readFileSync(CALIBRATION_FILE, "utf8")) }; } catch { return { ...DEFAULT_CAL }; }
}

// ---------------------------------------------------------------------------------------------
// Typst CLI helpers (one process at a time)

function typstCompile(bin, dir, main, outPattern, extra = []) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(bin, ["compile", "--ignore-system-fonts", "--font-path", FONT_DIR, "-f", "png", "--ppi", "72", ...extra, main, outPattern], { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20 });
  return { status: r.status, stderr: (r.stderr || "") + (r.error ? String(r.error) : ""), ms: Number(process.hrtime.bigint() - t0) / 1e6 };
}
function listOut(dir) { return readdirSync(dir).filter((x) => x.endsWith(".png")); }

/** Compile (layout only + 1 PNG) and return the total page count (from the {t} output template). */
function measurePages(bin, dir, main, tmp) {
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const r = typstCompile(bin, dir, main, join(tmp, "p-{p}-of-{t}.png"), ["--pages", "1"]);
  const f = listOut(tmp)[0];
  const m = f && /^p-(\d+)-of-(\d+)\.png$/.exec(f);
  return { ...r, pages: m ? Number(m[2]) : null };
}

function writeFiles(dir, files) {
  for (const f of files) {
    const p = join(dir, f.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.content);
  }
}
function appendAt(dir, file, line) {
  const p = join(dir, file);
  const lines = readFileSync(p, "utf8").split("\n");
  lines[line - 1] += "a";
  writeFileSync(p, lines.join("\n"));
}
const hasProblems = (r) => r.status !== 0 || /warning|error/i.test(r.stderr);

/** Appending "a" at the end of the given line must still compile and change page `page`. */
function editChangesPage(bin, srcDir, main, tmpRoot, file, line, page, total, baseline) {
  const dir = join(tmpRoot, "edit-copy");
  rmSync(dir, { recursive: true, force: true });
  cpSync(srcDir, dir, { recursive: true });
  rmSync(join(dir, "bench-manifest.json"), { force: true });
  appendAt(dir, file, line);
  const out = join(tmpRoot, "edit-out");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const r = typstCompile(bin, dir, main, join(out, "p-{p}.png"), ["--pages", String(page)]);
  rmSync(dir, { recursive: true, force: true });
  const f = join(out, `p-${page}.png`);
  if (hasProblems(r) || !existsSync(f)) return { ok: false, reason: r.stderr.slice(0, 300) || "no output" };
  const changed = !readFileSync(f).equals(baseline);
  return { ok: changed, reason: changed ? "" : "page unchanged" };
}
function baselinePage(bin, dir, main, tmpRoot, page) {
  const out = join(tmpRoot, "base-out");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const r = typstCompile(bin, dir, main, join(out, "p-{p}.png"), ["--pages", String(page)]);
  if (hasProblems(r)) throw new Error(`baseline compile of ${dir} failed: ${r.stderr.slice(0, 500)}`);
  return readFileSync(join(out, `p-${page}.png`));
}

// Candidate edit lines for an existing project (used for the template baselines).
function proseCandidates(src) {
  const out = [];
  const lines = src.split("\n");
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t.length < 30 || /^(\/\/|#|=|\$|<)/.test(t)) return;
    if (!/^([+-]\s+)?[A-Za-z“*][^"#$@<>{}\[\]\\]*[A-Za-z.;:]$/.test(t)) return;
    out.push(i + 1);
  });
  return out;
}

// ---------------------------------------------------------------------------------------------

function manifestFiles(dir, main) {
  const res = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name !== "bench-manifest.json") {
        const rel = relative(dir, p).split("\\").join("/");
        res.push({ path: rel, bytes: statSync(p).size, binary: !/\.(typ|txt|md|json|bib|csv)$/i.test(rel) });
      }
    }
  };
  walk(dir);
  res.sort((a, b) => (a.path === main ? -1 : b.path === main ? 1 : a.path.localeCompare(b.path)));
  return res;
}

function upToDate(dir, want, hasTypst) {
  try {
    const m = JSON.parse(readFileSync(join(dir, "bench-manifest.json"), "utf8"));
    return m.genVersion === GEN_VERSION && m.targetPages === want && (!hasTypst || m.actualPages != null) && m;
  } catch { return false; }
}

export async function generateFixtures(opts = {}) {
  const out = resolve(opts.out ?? DEFAULT_OUT);
  const sizes = opts.sizes ?? SIZES;
  const kinds = opts.kinds ?? KINDS;
  const log = opts.log ?? ((s) => console.error(s));
  let bin = opts.typst;
  if (bin === undefined) { try { bin = await ensureTypst(); } catch (e) { log(`warning: typst ${TYPST_VERSION} unavailable (${e.message}); actualPages will be null`); bin = null; } }
  if (bin) {
    const v = spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout || "";
    if (!v.includes(TYPST_VERSION)) throw new Error(`typst binary ${bin} is "${v.trim()}", expected ${TYPST_VERSION}`);
  }
  mkdirSync(out, { recursive: true });
  const tmpRoot = join(REPO_ROOT, "bench/.cache/gen-tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const cal = loadCal();
  let calChanged = false;
  const manifests = [];

  const finish = (name, kind, dir, built, target, units, seed) => {
    const main = "main.typ";
    let actualPages = null, verified = null;
    const files = manifestFiles(dir, main);
    const man = { name, kind, targetPages: target, actualPages, mainFile: main, files, edit: { file: built.edit.file, startLine: built.edit.startLine, endLine: built.edit.endLine }, genVersion: GEN_VERSION, units, typstVersion: bin ? TYPST_VERSION : null };
    return man;
  };

  for (const kind of kinds) {
    if (kind === "template") {
      for (const slug of TEMPLATES) {
        const name = `template-${slug}`;
        const dir = join(out, name);
        const prev = upToDate(dir, 0, !!bin);
        if (prev && !opts.force) { log(`${name}: up to date`); manifests.push(prev); continue; }
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        const src = join(REPO_ROOT, "templates", slug);
        for (const e of readdirSync(src)) if (e.endsWith(".typ")) cpSync(join(src, e), join(dir, e));
        const man = { name, kind, targetPages: 0, actualPages: null, mainFile: "main.typ", files: manifestFiles(dir, "main.typ"), edit: null, genVersion: GEN_VERSION, typstVersion: bin ? TYPST_VERSION : null };
        const mainSrc = readFileSync(join(dir, "main.typ"), "utf8");
        const cands = proseCandidates(mainSrc);
        if (bin) {
          const m = measurePages(bin, dir, "main.typ", join(tmpRoot, "m"));
          if (hasProblems(m) || !m.pages) throw new Error(`${name} does not compile with typst ${TYPST_VERSION}: ${m.stderr.slice(0, 500)}`);
          man.actualPages = m.pages;
          const base1 = baselinePage(bin, dir, "main.typ", tmpRoot, 1);
          const baseN = m.pages === 1 ? base1 : baselinePage(bin, dir, "main.typ", tmpRoot, m.pages);
          const find = (list, page, base) => { for (const l of list.slice(0, 80)) if (editChangesPage(bin, dir, "main.typ", tmpRoot, "main.typ", l, page, m.pages, base).ok) return l; return null; };
          let s = find(cands, 1, base1), e = find([...cands].reverse(), m.pages, baseN);
          man.edit = { file: "main.typ", startLine: s, endLine: e, verified: !!(s && e) };
          if (!s || !e) {
            // Data-driven template: the text lives in string values, so there is no prose line to extend.
            // Fall back to full-line comments: appending a letter keeps the file valid and forces a
            // recompile, but does not change the rendered text.
            const comments = [];
            mainSrc.split("\n").forEach((l, i) => { if (/^\s*\/\/ .{25,}[A-Za-z.]$/.test(l)) comments.push(i + 1); });
            const compiles = (line) => { const r = editChangesPage(bin, dir, "main.typ", tmpRoot, "main.typ", line, 1, m.pages, base1); return r.ok || r.reason === "page unchanged"; };
            const cs = comments.find(compiles), ce = [...comments].reverse().find(compiles);
            man.edit = { file: "main.typ", startLine: s ?? cs, endLine: e ?? ce, verified: false, visible: false, note: "no prose line in main.typ (text lives in string values); edit lines are full-line comments: valid and recompiled, but the rendered pages do not change" };
          }
        }
        if (!man.edit) man.edit = { file: "main.typ", startLine: cands[0] ?? null, endLine: cands[cands.length - 1] ?? null, verified: false };
        if (man.edit.startLine == null) { man.edit.startLine = cands[0] ?? 1; man.edit.verified = false; }
        if (man.edit.endLine == null) { man.edit.endLine = cands[cands.length - 1] ?? 1; man.edit.verified = false; }
        writeFileSync(join(dir, "bench-manifest.json"), JSON.stringify(man, null, 2) + "\n");
        log(`${name}: ${man.actualPages} pages, edit ${man.edit.startLine}/${man.edit.endLine} verified=${man.edit.verified}`);
        manifests.push(man);
      }
      continue;
    }
    for (const size of sizes) {
      const name = `${kind}-${size}`;
      const dir = join(out, name);
      const prev = upToDate(dir, size, !!bin);
      if (prev && !opts.force) { log(`${name}: up to date (${prev.actualPages} pages)`); manifests.push(prev); continue; }
      const c = cal[kind];
      const FRACTIONAL = kind === "prose" || kind === "math" || kind === "images";
      const quant = (u) => Math.max(FRACTIONAL ? 0.3 : 1, FRACTIONAL ? Math.round(u * 20) / 20 : Math.round(u));
      let units = quant((size - c.c) / c.m);
      let built, pages = null;
      const attempts = [];
      const build = () => {
        built = BUILDERS[kind](name, units);
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        writeFiles(dir, built.files);
      };
      for (;;) {
        build();
        if (!bin) break;
        const m = measurePages(bin, dir, "main.typ", join(tmpRoot, "m"));
        if (hasProblems(m) || !m.pages) throw new Error(`${name} does not compile cleanly with typst ${TYPST_VERSION}: ${m.stderr.slice(0, 800)}`);
        pages = m.pages;
        attempts.push({ units, pages });
        log(`${name}: units=${units} -> ${pages} pages (${(m.ms / 1000).toFixed(1)}s layout)`);
        if (opts.calibrate && units > 3) { const nm = (pages - c.c) / units; if (nm > 0) { cal[kind] = { c: c.c, m: Math.round(nm * 1000) / 1000 }; calChanged = true; } }
        if (Math.abs(pages - size) / size <= TOLERANCE || attempts.length >= 5) break;
        const mm = Math.max(0.2, (pages - c.c) / units);
        const nu = quant(units + (size - pages) / mm);
        if (attempts.some((a) => a.units === nu)) break;
        units = nu;
      }
      if (bin) {
        const best = attempts.reduce((a, b) => (Math.abs(b.pages - size) < Math.abs(a.pages - size) ? b : a));
        if (best.units !== units) { units = best.units; pages = best.pages; build(); }
      }
      const man = { name, kind, targetPages: size, actualPages: pages, mainFile: "main.typ", files: manifestFiles(dir, "main.typ"), edit: { file: built.edit.file, startLine: built.edit.startLine, endLine: built.edit.endLine, verified: false }, units, genVersion: GEN_VERSION, typstVersion: bin ? TYPST_VERSION : null };
      if (built.editNote) man.edit.note = built.editNote;
      if (bin && pages) {
        const editFile = built.edit.file;
        const baseS = baselinePage(bin, dir, "main.typ", tmpRoot, 1);
        const s = editChangesPage(bin, dir, "main.typ", tmpRoot, editFile, built.edit.startLine, 1, pages, baseS);
        const baseE = baselinePage(bin, dir, "main.typ", tmpRoot, pages);
        const e = editChangesPage(bin, dir, "main.typ", tmpRoot, editFile, built.edit.endLine, pages, pages, baseE);
        // include fixtures edit a chapter: only check that the edit compiles (page 1 / last page may not change)
        const ok = kind === "include" ? !/compile|error|warning/i.test((s.reason + e.reason).replace(/page unchanged/g, "")) : s.ok && e.ok;
        man.edit.verified = ok;
        if (!ok) log(`WARNING ${name}: edit verification failed: start=${JSON.stringify(s)} end=${JSON.stringify(e)}`);
      }
      writeFileSync(join(dir, "bench-manifest.json"), JSON.stringify(man, null, 2) + "\n");
      const bytes = man.files.reduce((a, f) => a + f.bytes, 0);
      log(`${name}: ${pages ?? "?"} pages (target ${size}), ${man.files.length} files, ${(bytes / 1e6).toFixed(2)} MB, edit ${man.edit.startLine}/${man.edit.endLine} verified=${man.edit.verified}`);
      manifests.push(man);
    }
  }
  if (calChanged) writeFileSync(CALIBRATION_FILE, JSON.stringify(cal, null, 2) + "\n");
  rmSync(tmpRoot, { recursive: true, force: true });
  return manifests;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2);
  const o = {};
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === "--out") o.out = a[++i];
    else if (k === "--sizes") o.sizes = a[++i].split(",").map(Number);
    else if (k === "--kinds") o.kinds = a[++i].split(",");
    else if (k === "--typst") o.typst = resolve(a[++i]);
    else if (k === "--no-typst") o.typst = null;
    else if (k === "--calibrate") o.calibrate = true;
    else if (k === "--force") o.force = true;
    else { console.error(`unknown argument ${k}`); process.exit(2); }
  }
  const ms = await generateFixtures(o);
  console.log(JSON.stringify(ms.map((m) => ({ name: m.name, targetPages: m.targetPages, actualPages: m.actualPages })), null, 1));
}
