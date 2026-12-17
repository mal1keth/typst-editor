// apps/web has no @types/node; these are the only Node APIs the test needs.
// @ts-expect-error no type declarations for node:fs
import { readFileSync } from "node:fs";
// @ts-expect-error no type declarations for node:url
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

declare const process: { env: Record<string, string | undefined> };

type Block = { selectors: string[]; decls: Map<string, string> };

const cssPath = process.env.TOKENS_CSS ?? fileURLToPath(new URL("./tokens.css", import.meta.url));

function parseCss(src: string): Block[] {
  const text = src.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: Block[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const selectors = m[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const decls = new Map<string, string>();
    for (const d of m[2]!.split(";")) {
      const i = d.indexOf(":");
      if (i < 0) continue;
      const name = d.slice(0, i).trim();
      if (name.startsWith("--")) decls.set(name, d.slice(i + 1).trim());
    }
    blocks.push({ selectors, decls });
  }
  return blocks;
}

const blocks = parseCss(readFileSync(cssPath, "utf8"));

function resolveTokens(palette: string, mode: "light" | "dark") {
  const tokens = new Map<string, string>();
  const overlay = (b: Block) => b.decls.forEach((v, k) => tokens.set(k, v));
  const alone = (sel: string) => blocks.filter((b) => b.selectors.includes(sel));
  alone('[data-theme="light"]').forEach(overlay);
  if (mode === "dark") alone('[data-theme="dark"]').forEach(overlay);
  const specific = alone(`[data-palette="${palette}"][data-theme="${mode}"]`);
  specific.forEach(overlay);
  return { tokens, specificCount: specific.length };
}

function value(tokens: Map<string, string>, name: string, depth = 0): string | undefined {
  let v = tokens.get(`--${name}`);
  if (v === undefined || depth > 10) return v;
  const mm = /^var\(\s*--([\w-]+)\s*\)$/.exec(v);
  if (mm) v = value(tokens, mm[1]!, depth + 1);
  return v;
}

function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = ch.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function ratio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const text = ["ink", "muted", "subtle", "accent", "danger", "success", "warning", "syntax-keyword", "syntax-string", "syntax-fn", "syntax-comment"];
const grounds = ["ground", "surface", "raised", "well"];

type Pair = [fg: string, bg: string];
const groups: { name: string; min: number; pairs: Pair[] }[] = [
  { name: "(a) text on grounds", min: 4.5, pairs: text.flatMap((f) => grounds.map((g): Pair => [f, g])) },
  { name: "(b) text on selection", min: 4.5, pairs: ["ink", "syntax-string", "syntax-fn"].map((f): Pair => [f, "selection"]) },
  { name: "(c) on-ink on ink", min: 4.5, pairs: [["on-ink", "ink"]] },
  { name: "(d) ink on diffs", min: 4.5, pairs: [["ink", "diff-add"], ["ink", "diff-remove"]] },
  { name: "(e) control on grounds", min: 3, pairs: [["control", "ground"], ["control", "surface"]] },
];

for (const palette of ["paper", "slate"]) {
  for (const mode of ["light", "dark"] as const) {
    describe(`${palette} ${mode}`, () => {
      const { tokens, specificCount } = resolveTokens(palette, mode);
      if (palette === "slate") {
        it(`${palette} ${mode}: slate block exists`, () => {
          expect(specificCount, `${palette} ${mode}: no [data-palette="slate"] block found`).toBeGreaterThan(0);
        });
      }
      for (const g of groups) {
        it(`${palette} ${mode} ${g.name} >= ${g.min}`, () => {
          const failures: string[] = [];
          for (const [fg, bg] of g.pairs) {
            const f = value(tokens, fg);
            const b = value(tokens, bg);
            const hex = /^#[0-9a-fA-F]{6}$/;
            if (f === undefined || b === undefined || !hex.test(f) || !hex.test(b)) {
              failures.push(`${palette} ${mode}: --${fg} (${f}) on --${bg} (${b}) unparseable`);
              continue;
            }
            const r = ratio(f, b);
            if (r < g.min) failures.push(`${palette} ${mode}: --${fg} ${f} on --${bg} ${b} ratio ${r.toFixed(2)} < ${g.min}`);
          }
          expect(failures, failures.join("\n")).toEqual([]);
        });
      }
    });
  }
}
