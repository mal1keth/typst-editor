// Pure helpers: measure text runs (and glyph positions) from typst.ts SVG output.

const IDENTITY = [1, 0, 0, 1, 0, 0];

export function multiply(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

export function apply(m, x, y) {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

export function parseTransform(attr) {
  if (!attr) return IDENTITY.slice();
  let m = IDENTITY.slice();
  const re = /(translate|scale|matrix|rotate)\s*\(([^)]*)\)/g;
  let t;
  while ((t = re.exec(attr))) {
    const n = t[2].split(/[\s,]+/).filter((s) => s !== "").map(Number);
    let k = IDENTITY;
    switch (t[1]) {
      case "translate":
        k = [1, 0, 0, 1, n[0], n[1] ?? 0];
        break;
      case "scale":
        k = [n[0], 0, 0, n[1] ?? n[0], 0, 0];
        break;
      case "matrix":
        k = n.slice(0, 6);
        break;
      case "rotate": {
        const r = (n[0] * Math.PI) / 180;
        const cos = Math.cos(r);
        const sin = Math.sin(r);
        k = [cos, sin, -sin, cos, 0, 0];
        if (n.length >= 3) {
          k = multiply(multiply([1, 0, 0, 1, n[1], n[2]], k), [1, 0, 0, 1, -n[1], -n[2]]);
        }
        break;
      }
    }
    m = multiply(m, k);
  }
  return m;
}

function attrs(tag) {
  const out = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([^"]*)"/g;
  let a;
  while ((a = re.exec(tag))) out[a[1]] = a[2];
  return out;
}

function decode(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export function parseRuns(svg) {
  const runs = [];
  const stack = []; // { name, cls, tf, run?, fo? }
  let page = -1;
  const tagRe = /<(\/?)([A-Za-z0-9:_-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tagRe.exec(svg))) {
    if (m[5] !== undefined) {
      // text node
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].fo) {
          stack[i].fo.text += m[5];
          break;
        }
      }
      continue;
    }
    const [, closing, name, rest, selfClose] = m;
    if (closing) {
      const e = stack.pop();
      if (e && e.fo && e.run) {
        e.run.text = decode(e.fo.text);
        e.run.box = e.fo.box;
      }
      if (e && e.ownsRun && e.run.box) {
        const r = e.run;
        r.baseline = apply(r.toPage, 0, 0);
        delete r._tf;
        runs.push(r);
      }
      continue;
    }
    const a = attrs(rest);
    const tf = parseTransform(a.transform);
    const entry = { name, cls: a.class, tf };
    if (name === "g" && a.class && a.class.split(/\s+/).includes("typst-page")) {
      page++;
      entry.isPage = true;
    }
    // accumulated transform below the page, including this element
    const pageIdx = stack.map((s) => !!s.isPage).lastIndexOf(true);
    let acc = IDENTITY;
    for (let i = pageIdx + 1; i < stack.length; i++) acc = multiply(acc, stack[i].tf);
    const here = entry.isPage ? tf : multiply(acc, tf);
    entry.acc = here;
    if (name === "g" && a.class && a.class.split(/\s+/).includes("typst-text") && page >= 0) {
      entry.ownsRun = true;
      entry.run = { page, text: "", toPage: here, glyphX: [], box: null, baseline: null };
    }
    const parentRun = [...stack].reverse().find((s) => s.run)?.run;
    if (name === "use" && stack.length && stack[stack.length - 1].run && a.x !== undefined) {
      stack[stack.length - 1].run.glyphX.push(Number(a.x));
    }
    if (name === "foreignObject" && parentRun) {
      const runEntry = [...stack].reverse().find((s) => s.run);
      const runIdx = stack.indexOf(runEntry);
      let inner = IDENTITY;
      for (let i = runIdx + 1; i < stack.length; i++) inner = multiply(inner, stack[i].tf);
      const x = Number(a.x ?? 0);
      const y = Number(a.y ?? 0);
      const w = Number(a.width ?? 0);
      const h = Number(a.height ?? 0);
      const pts = [apply(inner, x, y), apply(inner, x + w, y + h)];
      entry.fo = {
        text: "",
        box: {
          x0: Math.min(pts[0].x, pts[1].x),
          x1: Math.max(pts[0].x, pts[1].x),
          yTop: Math.min(pts[0].y, pts[1].y),
          yBottom: Math.max(pts[0].y, pts[1].y),
        },
      };
      entry.run = runEntry.run;
    }
    if (!selfClose) stack.push(entry);
  }
  return runs;
}

export function glyphPoint(run, glyphIndex, frac) {
  const x0 = run.glyphX[glyphIndex];
  if (x0 === undefined) throw new Error(`glyph ${glyphIndex} out of range in run "${run.text}"`);
  const next = run.glyphX[glyphIndex + 1] ?? run.box.x1;
  const x = x0 + frac * (next - x0);
  const y = (run.box.yTop + run.box.yBottom) / 2;
  const p = apply(run.toPage, x, y);
  return { page: run.page, x: p.x, y: p.y };
}

export function findWord(runs, word, nth = 0) {
  const isAlnum = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  let seen = 0;
  for (const run of runs) {
    const chars = [...run.text];
    const w = [...word];
    for (let i = 0; i + w.length <= chars.length; i++) {
      if (w.every((c, k) => chars[i + k] === c) && !isAlnum(chars[i - 1]) && !isAlnum(chars[i + w.length])) {
        if (seen++ === nth) return { run, charIndex: i };
      }
    }
  }
  throw new Error(`word "${word}" (#${nth}) not found in SVG runs`);
}
