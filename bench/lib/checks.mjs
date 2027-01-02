// Mechanical checks: the preview vs the in-app reference oracle (window.__tpReference) and the
// Typst CLI page count. Used by the verify and drift scenarios.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FONT_DIR, ensureTypst } from "../native/typst-bin.mjs";
import { scrollPreviewToPage, waitQuiet } from "./page-tools.mjs";
import { run, sleep } from "./util.mjs";

/** Does a perf-log entry acknowledge a save that happened after the last keystroke (`lastKeyT`)? */
export function saveEntryMatches(entry, lastKeyT) {
  if (!entry || !(entry.startTime >= lastKeyT)) return null;
  if (entry.name === "tp:http-save" && entry.detail?.ok === true) return "http";
  if (entry.name === "tp:yjs-saved" && entry.detail?.seq >= entry.detail?.localSeq) return "yjs";
  return null;
}

/** Wait until the app is quiet; with needSave also until the last keystroke was saved. */
export async function settle(page, { needSave = false, timeoutMs = 120_000 } = {}) {
  const t0 = Date.now();
  const q = await waitQuiet(page, { quietMs: 2000, maxMs: timeoutMs });
  let saved = null;
  if (needSave) {
    saved = false;
    for (;;) {
      const last = await page.evaluate(() => window.__tpObs?.keys?.at(-1)?.t ?? 0);
      const log = await page.evaluate(() => (window.__tpLog || []).filter((e) => e.name === "tp:http-save" || e.name === "tp:yjs-saved"));
      let how = null;
      for (const e of log) { how = saveEntryMatches(e, last); if (how) break; }
      if (how) { saved = how; break; }
      if (Date.now() - t0 >= timeoutMs) break;
      await sleep(100);
    }
    if (saved) await waitQuiet(page, { quietMs: 1000, maxMs: timeoutMs });
  }
  return { quiet: q.quiet, saved, waitedMs: Date.now() - t0 };
}

/** Scroll page `index` to the top and wait until its canvas shows the newest committed artifact. */
export async function showPage(page, index, { timeoutMs = 60_000 } = {}) {
  const t0 = Date.now();
  await scrollPreviewToPage(page, index);
  let info = { ok: false, artifactId: null, latestArtifactId: null };
  for (;;) {
    info = await page.evaluate((i) => {
      const log = window.__tpLog || [];
      let attached = null;
      let commit = null;
      for (let k = log.length - 1; k >= 0 && (!attached || !commit); k--) {
        const e = log[k];
        if (!attached && e.name === "tp:page-attached" && e.detail?.page === i) attached = e;
        if (!commit && e.name === "tp:artifact-commit") commit = e;
      }
      const artifactId = attached?.detail?.artifactId ?? null;
      const latestArtifactId = commit?.detail?.artifactId ?? null;
      const canvas = !!document.querySelector(`section[aria-label="Preview"] [data-tp-page="${i}"] canvas`);
      return { ok: artifactId !== null && artifactId === latestArtifactId && canvas, artifactId, latestArtifactId };
    }, index);
    if (info.ok || Date.now() - t0 >= timeoutMs) break;
    await sleep(100);
  }
  return { ...info, waitedMs: Date.now() - t0 };
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, "_");

function writePng(file, url) {
  writeFileSync(file, Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
}

/** Compare the preview's pages with a fresh reference render. */
export async function compareWithReference(page, { source, mainFile, pages, outDir, label, tolerance = 0 }) {
  try {
    await page.waitForFunction(() => !!window.__tpReference, null, { polling: 100, timeout: 10_000 });
  } catch {
    return {
      ok: false,
      preview: { pageCount: 0, indicatorText: null },
      reference: { ok: false, pageCount: 0, compileMs: 0, totalMs: 0, error: "no __tpReference (perf flag off?)" },
      pages: [],
      shown: [],
    };
  }
  const preview = await page.evaluate(() => window.__tpReference.preview());
  const reference = await page.evaluate((req) => window.__tpReference.prepare(req), { source, mainFile });
  const out = [];
  const shown = [];
  try {
    const indices = [];
    for (const p of pages) {
      const i = p < 0 ? preview.pageCount + p : p;
      if (i >= 0 && !indices.includes(i)) indices.push(i);
    }
    const dir = join(outDir, "checks");
    for (const i of indices) {
      shown.push({ index: i, ...(await showPage(page, i)) });
      const r = await page.evaluate(([idx, o]) => window.__tpReference.comparePage(idx, o), [i, { tolerance, images: "on-mismatch" }]);
      for (const [key, suffix] of [["previewPng", "preview"], ["referencePng", "reference"], ["diffPng", "diff"]]) {
        if (typeof r[key] === "string" && r[key]) {
          mkdirSync(dir, { recursive: true });
          writePng(join(dir, `${safe(label)}-p${i}-${suffix}.png`), r[key]);
        }
        delete r[key];
      }
      out.push(r);
    }
  } finally {
    await page.evaluate(() => window.__tpReference.release()).catch(() => {});
  }
  return { ok: !!reference.ok && out.every((p) => p.status === "match"), preview, reference, pages: out, shown };
}

/** Page count by the verified Typst CLI (the same counting the fixture generator uses). */
export async function cliPageCount(dir, mainFile) {
  const t0 = Date.now();
  const tmp = mkdtempSync(join(tmpdir(), "typst-bench-pages-"));
  try {
    const bin = await ensureTypst();
    const r = await run(bin, ["compile", "--ignore-system-fonts", "--font-path", FONT_DIR, "-f", "png", "--ppi", "72", "--pages", "1", mainFile, join(tmp, "p-{p}-of-{t}.png")], { cwd: dir, timeout: 120_000 });
    const files = readdirSync(tmp);
    const m = files.map((f) => /^p-\d+-of-(\d+)\.png$/.exec(f)).find(Boolean);
    if (!r.ok || !m) {
      return { pages: null, ms: Date.now() - t0, error: (r.stderr || r.error || "no output file").trim().split("\n").slice(0, 6).join("\n") };
    }
    return { pages: Number(m[1]), ms: Date.now() - t0 };
  } catch (e) {
    return { pages: null, ms: Date.now() - t0, error: String(e.message).split("\n")[0] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function scenarioVerify({ page, fixture, server, projectId, outDir, runId, phase }) {
  const pages = fixture.manifest.actualPages ?? fixture.manifest.targetPages;
  if (pages > 500) return { ok: true, skipped: "over 500 pages" };
  const keysTyped = await page.evaluate(() => (window.__tpObs?.keys?.length ?? 0) > 0);
  const settled = await settle(page, { needSave: phase === "end" && keysTyped });
  const mainFile = fixture.manifest.mainFile || "main.typ";
  const base = { source: { projectId }, mainFile, outDir };
  const cmp = await compareWithReference(page, { ...base, pages: [0, -1], label: `${runId}-verify-${phase}` });
  const cli = await cliPageCount(join(server.dataDir, "projects", projectId), mainFile);
  const counts = {
    preview: cmp.preview.pageCount,
    indicator: cmp.preview.indicatorText,
    reference: cmp.reference.pageCount,
    cli: cli.pages,
    manifest: phase === "load" && !keysTyped ? fixture.manifest.actualPages ?? null : null,
  };

  let zoom;
  if (phase === "load") {
    zoom = {};
    const click = async (label) => {
      const btn = page.locator(`section[aria-label="Preview"] button[aria-label="${label}"]`);
      await btn.focus();
      await btn.click({ timeout: 10_000 });
    };
    try {
      zoom.shownBefore = (await showPage(page, 0)).ok;
      for (const label of ["Zoom in", "Zoom in"]) await click(label);
      await waitQuiet(page, { quietMs: 500, maxMs: 20_000 });
      zoom.canvasAfterZoom = await page.evaluate(() => !!document.querySelector('section[aria-label="Preview"] [data-tp-page="0"] canvas'));
      await page.locator('section[aria-label="Preview"] button[aria-label^="Zoom, "]').click({ timeout: 10_000 });
      await page.locator('section[aria-label="Preview"]').getByRole("button", { name: /^Fit width/ }).click({ timeout: 10_000 });
      await waitQuiet(page, { quietMs: 500, maxMs: 20_000 });
      const z = await compareWithReference(page, { ...base, pages: [0], label: `${runId}-verify-zoom` });
      zoom.after = z.pages[0]?.status ?? null;
    } catch (e) {
      zoom.error = String(e.message).split("\n")[0];
    }
    zoom.ok = !!zoom.canvasAfterZoom && zoom.after === "match";
  }

  const reasons = [];
  if (!cmp.reference.ok) reasons.push(`reference: ${cmp.reference.error ?? "failed"}`);
  for (const p of cmp.pages) if (p.status !== "match") reasons.push(`page ${p.index}: ${p.status} (${p.diffPixels} px)`);
  const nums = [counts.preview, counts.reference, counts.cli, ...(counts.manifest !== null ? [counts.manifest] : [])];
  if (!nums.every((n) => n === nums[0])) reasons.push(`page counts differ: ${JSON.stringify(counts)}`);
  const n = counts.preview;
  if (counts.indicator !== `${n} page${n === 1 ? "" : "s"}`) reasons.push(`indicator "${counts.indicator}" for ${n} page(s)`);
  if (zoom && !zoom.ok) reasons.push(`zoom: canvas after zoom ${zoom.canvasAfterZoom}, after reset ${zoom.after}${zoom.error ? ` (${zoom.error})` : ""}`);

  return {
    ok: reasons.length === 0,
    phase,
    reasons,
    counts,
    pages: cmp.pages,
    shown: cmp.shown,
    referenceMs: { compile: cmp.reference.compileMs, total: cmp.reference.totalMs },
    cli,
    ...(zoom ? { zoom } : {}),
    settled,
  };
}

/** The public template page (/templates/<slug>) draws a preview that matches a fresh reference render. */
export async function checkTemplateRoute({ ctx, server, outDir, slug = "mutual-nda" }) {
  const page = await ctx.newPage();
  try {
    await page.goto(`${server.baseURL}/templates/${slug}?perf=1`);
    const hit = await page.waitForFunction(() => {
      for (const e of window.__tpLog || []) {
        if (e.name === "tp:page-attached" && e.detail?.page === 0) return { name: e.name };
        if (e.name === "tp:compile-error") return { name: e.name, message: e.detail?.message ?? e.detail?.error ?? JSON.stringify(e.detail ?? null) };
      }
      return false;
    }, null, { polling: 100, timeout: 180_000 });
    const h = await hit.jsonValue();
    if (h.name === "tp:compile-error") {
      return { ok: false, reasons: [`compile error: ${h.message}`], counts: null, pages: [] };
    }
    const cmp = await compareWithReference(page, { source: { templateSlug: slug }, mainFile: "main.typ", pages: [0, -1], outDir, label: `template-${slug}` });
    const reasons = [];
    if (!cmp.reference.ok) reasons.push(`reference: ${cmp.reference.error ?? "failed"}`);
    for (const p of cmp.pages) if (p.status !== "match") reasons.push(`page ${p.index}: ${p.status} (${p.diffPixels} px)`);
    const counts = { preview: cmp.preview.pageCount, reference: cmp.reference.pageCount, indicator: cmp.preview.indicatorText };
    if (counts.preview !== counts.reference) reasons.push(`page counts differ: ${JSON.stringify(counts)}`);
    const n = counts.preview;
    if (counts.indicator !== `${n} page${n === 1 ? "" : "s"}`) reasons.push(`indicator "${counts.indicator}" for ${n} page(s)`);
    return { ok: reasons.length === 0, reasons, counts, pages: cmp.pages };
  } finally {
    try { await page.close(); } catch { /* ignore */ }
  }
}
