// Dependency-free SVG charts: horizontal stacked bars and log-log line/scatter plots.
// Standalone files: own <style> with light and dark (prefers-color-scheme) tokens,
// a legend for >= 2 series, <title> tooltips on every mark.

// Categorical slots, fixed order (validated palette: adjacent CVD dE >= 9.1 light).
export const SERIES_LIGHT = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"];
export const SERIES_DARK = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#0ca30c", "#9085e9", "#e66767"];
const OTHER_LIGHT = "#b5b4ae";
const OTHER_DARK = "#6b6a64";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function style(nSeries) {
  const vars = (cols, other) => cols.slice(0, nSeries).map((c, i) => `--s${i}:${c};`).join("") + `--other:${other};`;
  return `<style>
svg{--surface:#fcfcfb;--text1:#0b0b0b;--text2:#52514e;--grid:#e6e5e0;--axis:#c9c8c2;${vars(SERIES_LIGHT, OTHER_LIGHT)}font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
@media (prefers-color-scheme:dark){svg{--surface:#1a1a19;--text1:#f0efec;--text2:#c3c2b7;--grid:#2c2c2a;--axis:#4a4a46;${vars(SERIES_DARK, OTHER_DARK)}}}
.bg{fill:var(--surface)}.t1{fill:var(--text1)}.t2{fill:var(--text2)}.grid{stroke:var(--grid);stroke-width:1}.axis{stroke:var(--axis);stroke-width:1}
.title{font-size:15px;font-weight:600}.sub{font-size:12px}.tick{font-size:11px}.lbl{font-size:12px}
${Array.from({ length: nSeries }, (_, i) => `.f${i}{fill:var(--s${i})}.k${i}{stroke:var(--s${i})}`).join("")}.fo{fill:var(--other)}
.line{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.dot{stroke:var(--surface);stroke-width:2}
</style>`;
}

const fmtMs = (v) => (v == null ? "-" : v >= 10_000 ? `${(v / 1000).toFixed(v >= 100_000 ? 0 : 1)} s` : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const fmtTick = (v) => (v >= 1000 ? `${v / 1000}K` : String(v));

function legend(items, x, y, maxW) {
  // items: [{name, cls}] -> swatch + text, wrapped to maxW
  let cx = x;
  let cy = y;
  const out = [];
  for (const it of items) {
    const w = 18 + it.name.length * 6.6 + 16;
    if (cx + w > x + maxW) { cx = x; cy += 18; }
    out.push(`<rect x="${cx}" y="${cy - 9}" width="10" height="10" rx="2" class="${it.cls}"/><text x="${cx + 15}" y="${cy}" class="t2 lbl">${esc(it.name)}</text>`);
    cx += w;
  }
  return { svg: out.join(""), height: cy - y + 18 };
}

/** Right-rounded (data-end) bar segment path. */
function barPath(x, y, w, h, r) {
  if (w <= 0) return "";
  const rr = Math.min(r, w, h / 2);
  return `M${x},${y}h${w - rr}a${rr},${rr} 0 0 1 ${rr},${rr}v${h - 2 * rr}a${rr},${rr} 0 0 1 -${rr},${rr}h-${w - rr}z`;
}

/**
 * Horizontal stacked bars. rows: [{label, total, segments: {key: ms}}], groups: [{key, name}]
 * (at most 8 named groups; a group with key "other" is drawn in neutral gray).
 */
export function stackedBars({ title, subtitle, rows, groups, width = 960 }) {
  const named = groups.filter((g) => g.key !== "other");
  const labelW = 190;
  const valueW = 70;
  const plotW = width - labelW - valueW - 30;
  const barH = 18;
  const rowH = 30;
  const top = 72;
  const lg = legend(groups.map((g) => ({ name: g.name, cls: g.key === "other" ? "fo" : `f${named.indexOf(g)}` })), labelW, top, plotW + valueW);
  const plotTop = top + lg.height + 10;
  const height = plotTop + rows.length * rowH + 40;
  const max = Math.max(1, ...rows.map((r) => r.total ?? Object.values(r.segments).reduce((a, b) => a + (b || 0), 0)));
  const step = niceStep(max / 5);
  const sx = (v) => labelW + (v / (Math.ceil(max / step) * step)) * plotW;
  const parts = [style(named.length), `<rect class="bg" width="${width}" height="${height}"/>`,
    `<text x="16" y="26" class="t1 title">${esc(title)}</text>`, subtitle ? `<text x="16" y="44" class="t2 sub">${esc(subtitle)}</text>` : "", lg.svg];
  for (let v = 0; v <= Math.ceil(max / step) * step + 1e-9; v += step) {
    const x = sx(v);
    parts.push(`<line x1="${x}" x2="${x}" y1="${plotTop - 4}" y2="${plotTop + rows.length * rowH}" class="grid"/><text x="${x}" y="${plotTop + rows.length * rowH + 16}" class="t2 tick" text-anchor="middle">${fmtMs(v)}</text>`);
  }
  rows.forEach((r, i) => {
    const y = plotTop + i * rowH + (rowH - barH) / 2;
    parts.push(`<text x="${labelW - 10}" y="${y + barH / 2 + 4}" class="t1 lbl" text-anchor="end">${esc(r.label)}</text>`);
    let x0 = 0;
    const segs = groups.map((g) => [g, r.segments[g.key] || 0]).filter(([, v]) => v > 0);
    segs.forEach(([g, v], j) => {
      const x = sx(x0);
      const w = Math.max(0, sx(x0 + v) - x - (j < segs.length - 1 ? 2 : 0)); // 2px surface gap
      const cls = g.key === "other" ? "fo" : `f${named.indexOf(g)}`;
      const tip = `<title>${esc(r.label)} - ${esc(g.name)}: ${fmtMs(v)}</title>`;
      if (j === segs.length - 1) parts.push(`<path d="${barPath(x, y, w, barH, 4)}" class="${cls}">${tip}</path>`);
      else if (w > 0) parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${barH}" class="${cls}">${tip}</rect>`);
      x0 += v;
    });
    const total = r.total ?? x0;
    parts.push(`<text x="${sx(x0) + 6}" y="${y + barH / 2 + 4}" class="t2 lbl">${fmtMs(total)}</text>`);
  });
  parts.push(`<line x1="${labelW}" x2="${labelW}" y1="${plotTop - 4}" y2="${plotTop + rows.length * rowH}" class="axis"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">${parts.join("")}</svg>\n`;
}

function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * p) return m * p;
  return 10 * p;
}

function logTicks(lo, hi) {
  const out = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    for (const m of [1, 2, 5]) {
      const v = m * 10 ** e;
      if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
    }
  }
  return out;
}

/**
 * Log-log plot. series: [{name, points: [{x, y, label?}], line: bool}] (<= 8 series, fixed order).
 */
export function logPlot({ title, subtitle, xLabel, yLabel, series, width = 860, height = 520, yFormat = fmtMs }) {
  const pts = series.flatMap((s) => s.points).filter((p) => p.x > 0 && p.y > 0);
  const n = series.length;
  const lg = n >= 2 ? legend(series.map((s, i) => ({ name: s.name, cls: `f${i}` })), 70, 64, width - 100) : { svg: "", height: 0 };
  const left = 70;
  const right = 30;
  const top = 64 + lg.height + 10;
  const bottom = 56;
  const W = width - left - right;
  const H = height - top - bottom;
  const parts = [style(n), `<rect class="bg" width="${width}" height="${height}"/>`,
    `<text x="16" y="26" class="t1 title">${esc(title)}</text>`, subtitle ? `<text x="16" y="44" class="t2 sub">${esc(subtitle)}</text>` : "", lg.svg];
  if (!pts.length) {
    parts.push(`<text x="${width / 2}" y="${height / 2}" class="t2 lbl" text-anchor="middle">no data</text>`);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join("")}</svg>\n`;
  }
  let [x0, x1] = [Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x))];
  let [y0, y1] = [Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y))];
  const up = (v) => 10 ** Math.ceil(Math.log10(v) - 1e-9);
  const down = (v) => 10 ** Math.floor(Math.log10(v) + 1e-9);
  x0 = down(x0); x1 = up(x1);
  y0 = down(y0); y1 = up(y1);
  if (x1 / x0 < 10) x1 = x0 * 10;
  if (y1 / y0 < 10) y1 = y0 * 10;
  const sx = (v) => left + ((Math.log10(v) - Math.log10(x0)) / (Math.log10(x1) - Math.log10(x0))) * W;
  const sy = (v) => top + H - ((Math.log10(v) - Math.log10(y0)) / (Math.log10(y1) - Math.log10(y0))) * H;
  for (const v of logTicks(y0, y1)) parts.push(`<line x1="${left}" x2="${left + W}" y1="${sy(v)}" y2="${sy(v)}" class="grid"/><text x="${left - 8}" y="${sy(v) + 4}" class="t2 tick" text-anchor="end">${yFormat(v)}</text>`);
  for (const v of logTicks(x0, x1)) parts.push(`<line x1="${sx(v)}" x2="${sx(v)}" y1="${top}" y2="${top + H}" class="grid"/><text x="${sx(v)}" y="${top + H + 16}" class="t2 tick" text-anchor="middle">${fmtTick(v)}</text>`);
  parts.push(`<line x1="${left}" x2="${left + W}" y1="${top + H}" y2="${top + H}" class="axis"/><line x1="${left}" x2="${left}" y1="${top}" y2="${top + H}" class="axis"/>`);
  parts.push(`<text x="${left + W / 2}" y="${height - 14}" class="t2 lbl" text-anchor="middle">${esc(xLabel)}</text>`);
  parts.push(`<text transform="translate(16 ${top + H / 2}) rotate(-90)" class="t2 lbl" text-anchor="middle">${esc(yLabel)}</text>`);
  series.forEach((s, i) => {
    const ps = s.points.filter((p) => p.x > 0 && p.y > 0).sort((a, b) => a.x - b.x);
    if (s.line && ps.length > 1) parts.push(`<path class="line k${i}" d="${ps.map((p, j) => `${j ? "L" : "M"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join("")}"/>`);
    for (const p of ps) parts.push(`<circle class="dot f${i}" cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="4.5"><title>${esc(p.label ?? s.name)}: ${esc(yFormat(p.y))} at ${p.x} pages</title></circle>`);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">${parts.join("")}</svg>\n`;
}
