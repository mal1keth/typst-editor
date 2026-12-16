#!/usr/bin/env node
// Rebuild summary.md, summary.json and charts/*.svg from a results directory.
//
//   node bench/summarize.mjs bench/results/<timestamp>
//
// Statistics: median and p95 (linear interpolation) over runs, or over pooled samples
// (keystrokes, pages) where a table says so. Runs marked outlier:true are left out (their
// reruns are used instead). Load phases use warm-cache runs (run >= 2) unless none exist.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LOAD_PHASES } from "./lib/analyze.mjs";
import { logPlot, stackedBars } from "./lib/svg.mjs";
import { median, percentile, round, stats } from "./lib/util.mjs";

const KIND_ORDER = ["prose", "math", "tables", "images", "include", "template"];

// Grouping of the load phases for the stacked-bar chart (8 named groups + other).
export const LOAD_GROUPS = [
  { key: "boot", name: "App boot", phases: ["appBoot"] },
  { key: "project", name: "Project + file load, debounce", phases: ["projectAndFile", "toCompileStart"] },
  { key: "worker", name: "Worker boot + compiler WASM", phases: ["workerQueue", "compilerInit"] },
  { key: "fonts", name: "Fonts", phases: ["fontsDefault", "fontsBundled"] },
  { key: "files", name: "files-all + VFS", phases: ["filesFetch", "vfsAdd", "reset", "addSource"] },
  { key: "compile", name: "Compile (worker)", phases: ["compile"] },
  { key: "decode", name: "Transfer, renderer init, pages info", phases: ["transfer", "typingWait", "rendererInit", "pagesInfo"] },
  { key: "draw", name: "First draw (commit, rAF, render)", phases: ["commitGap", "raf", "renderPage"] },
  { key: "other", name: "Other / unaccounted", phases: ["other"] },
];

// ---------------------------------------------------------------------------------------------
// formatting

const ms = (v) => (v == null || Number.isNaN(v) ? "-" : Math.abs(v) >= 100 ? Math.round(v).toLocaleString("en-US") : Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(1));
const mb = (v) => (v == null ? "-" : v >= 2 ** 20 ? `${(v / 2 ** 20).toFixed(1)} MB` : v >= 1024 ? `${(v / 1024).toFixed(0)} KB` : `${v} B`);
const num = (v, d = 0) => (v == null || Number.isNaN(v) ? "-" : Number(v).toFixed(d));
const table = (head, rows) => rows.length
  ? [`| ${head.join(" | ")} |`, `|${head.map((h, i) => (i === 0 ? "---" : "---:")).join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n")
  : "_no data_";

const med = (xs) => median(xs.filter((x) => typeof x === "number"));
const p95 = (xs) => percentile(xs.filter((x) => typeof x === "number"), 0.95);
const rs = (s) => { const o = { ...s }; for (const k of ["median", "p95", "min", "max", "mean"]) o[k] = round(o[k]); return o; };

// ---------------------------------------------------------------------------------------------

export function summarize(dir) {
  dir = resolve(dir);
  const results = JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
  const nativePath = join(dir, "native.json");
  const native = existsSync(nativePath) ? JSON.parse(readFileSync(nativePath, "utf8")) : null;

  const runs = results.runs.filter((r) => !r.outlier);
  const fixtureMeta = new Map(results.fixtures.map((f) => [f.name, f]));
  const fixtureNames = [...new Set(results.runs.map((r) => r.fixture))].concat(native ? native.fixtures.map((f) => f.name) : []);
  const order = (n) => {
    const f = fixtureMeta.get(n);
    const kind = f?.kind ?? n.split("-")[0];
    return [KIND_ORDER.indexOf(kind) >= 0 ? KIND_ORDER.indexOf(kind) : 99, f?.targetPages ?? f?.actualPages ?? 0, n];
  };
  const names = [...new Set(fixtureNames)].sort((a, b) => { const x = order(a), y = order(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : 1); });
  const main = (n) => runs.filter((r) => r.fixture === n && r.group === "main");
  const cold = (n) => runs.filter((r) => r.fixture === n && r.group === "cold");
  const pagesOf = (n) => {
    const pc = med(main(n).map((r) => r.load?.breakdown?.pageCount)) ?? med(cold(n).map((r) => r.load?.breakdown?.pageCount));
    const f = fixtureMeta.get(n);
    return pc ?? f?.actualPages ?? f?.targetPages ?? native?.fixtures.find((x) => x.name === n)?.pages ?? null;
  };
  const kindOf = (n) => fixtureMeta.get(n)?.kind ?? n.split("-")[0];

  const S = { generatedAt: new Date().toISOString(), source: dir, startedAt: results.startedAt, config: results.config, machine: results.machine, fixtures: {}, outliers: results.outliers, checks: results.checks ?? null, errors: results.errors };
  const md = [];

  // ---- overview
  const c = results.config;
  md.push(`# typst-editor benchmark summary`, "");
  md.push(`- Started ${results.startedAt}${results.finishedAt ? `, finished ${results.finishedAt}` : " (did not finish)"}${results.interrupted ? " - **interrupted**" : ""}`);
  md.push(`- Git ${c.git?.commit ?? "?"}${c.git?.dirtyFiles ? ` (+${c.git.dirtyFiles} uncommitted files)` : ""}; Chrome ${c.chrome ?? "?"} ${c.headless ? "headless" : "headed"}, viewport ${c.viewport?.width}x${c.viewport?.height} @${c.deviceScaleFactor}x; playwright-core ${c.playwright ?? "?"}`);
  md.push(`- Machine: ${results.machine?.cpuModel ?? "?"}, ${results.machine?.cpus} cores, ${Math.round((results.machine?.totalMemMB ?? 0) / 1024)} GB, ${results.machine?.platform} ${results.machine?.release}; Node ${results.machine?.node}`);
  md.push(`- Flags: \`${(c.argv || []).join(" ") || "(defaults)"}\``);
  if (results.warmUp) md.push(`- Warm-up (unrecorded, fills the profile's disk cache): ${results.warmUp.failed ? "FAILED" : `${results.warmUp.fixture}, first page ${Math.round(results.warmUp.timeToFirstPageMs)} ms, attempt ${results.warmUp.attempts}`}`);
  md.push(`- Runs: ${results.runs.length} (${results.runs.filter((r) => r.group === "cold").length} cold-scenario), outliers rerun: ${results.outliers?.count ?? 0}, runs with errors: ${results.runs.filter((r) => r.errors?.length).length}, harness errors: ${results.errors?.length ?? 0}`);
  if (results.browserRestarts?.length) md.push(`- Chrome disconnected and was relaunched ${results.browserRestarts.length} time(s); runs it cut short were rerun and excluded`);
  md.push(`- Times are milliseconds unless marked. p50/p95 = median / 95th percentile (linear interpolation). Outlier runs are excluded in favour of their reruns.`, "");

  md.push(`## Fixtures`, "");
  md.push(table(["fixture", "kind", "pages (browser)", "pages (CLI)", "files", "source", "runs", "aborted"], names.map((n) => {
    const f = fixtureMeta.get(n) ?? {};
    const all = results.runs.filter((r) => r.fixture === n);
    return [n, kindOf(n), num(pagesOf(n)), num(f.actualPages), num(f.files), mb(f.bytes), `${main(n).length}+${cold(n).length} cold`, String(all.filter((r) => r.aborted).length)];
  })), "");
  const aborted = results.runs.filter((r) => r.aborted);
  if (aborted.length) {
    md.push(`Aborted runs:`, "");
    for (const r of aborted.slice(0, 30)) md.push(`- ${r.id}: ${String(r.aborted).slice(0, 200)}`);
    md.push("");
  }

  // ---- load
  md.push(`## Load: time to first drawn page`, "");
  md.push(`All main runs share one on-disk Chrome profile that a warm-up load filled first, so they are warm-cache runs (compiler/renderer WASM and fonts from the HTTP disk cache; "WASM cached" shows how many really were). First visits over the CDN are in the cold-cache section below. "first compile" is \`tp:worker:compile\` of the compile that produced the first drawn page.`, "");
  const loadRows = [];
  const breakdownRows = [];
  const chartRows = [];
  for (const n of names) {
    const rr = main(n).filter((r) => r.load?.ok);
    if (!rr.length) continue;
    const warm = rr.filter((r) => r.cache === "warm");
    const base = warm.length ? warm : rr;
    const ttfpCold = rr.filter((r) => r.cache === "cold").map((r) => r.load.timeToFirstPageMs);
    const ttfpWarm = warm.map((r) => r.load.timeToFirstPageMs);
    const phases = Object.fromEntries(LOAD_PHASES.map((p) => [p, round(med(base.map((r) => r.load.breakdown?.phases?.[p])))]));
    const firstCompile = stats(rr.map((r) => r.load.breakdown?.phases?.compile));
    const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
    o.load = {
      runs: rr.length, warmRuns: warm.length, wasmCached: rr.filter((r) => r.wasmFromCache).length,
      ttfpCold: rs(stats(ttfpCold)), ttfpWarm: rs(stats(ttfpWarm)), ttfpAll: rs(stats(rr.map((r) => r.load.timeToFirstPageMs))),
      phasesMedian: phases, phasesFrom: warm.length ? "warm" : "all",
      firstCompile: rs(firstCompile),
      artifactBytes: med(rr.map((r) => r.load.breakdown?.artifactBytes)),
      compilesBeforeFirstPage: med(rr.map((r) => r.load.breakdown?.compilesBeforeFirstPage)),
      cdnTransferBytesCold: med(rr.filter((r) => r.cache === "cold").map((r) => r.load.resourceTotals?.cdn?.transferBytes)),
      yjsFirstSyncMs: round(med(rr.map((r) => r.load.breakdown?.detail?.yjsFirstSyncMs))),
      yjsFirstSyncBytes: med(rr.map((r) => r.load.breakdown?.detail?.yjsFirstSyncBytes)),
      loadLoafTotalMs: round(med(rr.map((r) => r.load.mainThread?.loafTotalMs))),
      loadLoafMaxMs: round(med(rr.map((r) => r.load.mainThread?.loafMaxMs))),
    };
    loadRows.push([n, num(pagesOf(n)), mb(o.load.artifactBytes), ms(o.load.ttfpWarm.median), ms(o.load.ttfpWarm.p95), ms(firstCompile.median), num(o.load.compilesBeforeFirstPage), `${rr.filter((r) => r.wasmFromCache).length}/${rr.length}`, ms(o.load.loadLoafMaxMs), `${ms(o.load.yjsFirstSyncMs)} / ${mb(o.load.yjsFirstSyncBytes)}`]);
    breakdownRows.push([n, ...LOAD_PHASES.map((p) => ms(phases[p])), ms(med(base.map((r) => r.load.timeToFirstPageMs)))]);
    const segments = Object.fromEntries(LOAD_GROUPS.map((g) => [g.key, g.phases.reduce((a, p) => a + (phases[p] || 0), 0)]));
    chartRows.push({ label: n, segments, total: med(base.map((r) => r.load.timeToFirstPageMs)) });
  }
  md.push(table(["fixture", "pages", "artifact", "first page, warm p50", "warm p95", "first compile p50", "compiles before page", "WASM cached", "max LoAF", "yjs first sync (ms / size)"], loadRows), "");
  md.push(`### Load breakdown (median per phase; warm runs where a fixture has them, else all runs)`, "");
  md.push(`Phases in critical-path order: appBoot = navigation to \`tp:project-load\` start; projectAndFile = project + main-file fetch; toCompileStart = rest of the wait until \`tp:compile-start\` (includes the 250 ms debounce); workerQueue = compile-start to worker onmessage (worker module boot on the first compile); compilerInit = \`tp:worker:init\` minus the font steps (compiler WASM fetch + instantiate); then fonts, files-all fetch, VFS add, reset, add-source, compile, transfer back, typing wait, renderer init (renderer WASM), pages info (artifact decode on the main thread), commit gap (artifact commit to the first render rAF), rAF wait, render of page 0; other = first page time minus all of these (overlap shows as 0).`, "");
  md.push(table(["fixture", ...LOAD_PHASES, "first page"], breakdownRows), "");

  // ---- cold scenario
  const coldNames = names.filter((n) => cold(n).length);
  if (coldNames.length) {
    md.push(`## Cold cache (fresh profile per run, real CDN)`, "");
    md.push(table(["fixture", "runs", "first page p50", "p95", "compiler WASM fetch p50", "renderer WASM fetch p50", "fonts default p50", "CDN transfer p50", "worker heap @load", "renderer RSS @load"], coldNames.map((n) => {
      const rr = cold(n).filter((r) => r.load?.ok);
      const t = stats(rr.map((r) => r.load.timeToFirstPageMs));
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.cold = {
        runs: rr.length, ttfp: rs(t),
        compilerWasmMs: round(med(rr.map((r) => r.load.breakdown?.detail?.compilerWasm?.durationMs))),
        rendererWasmMs: round(med(rr.map((r) => r.load.breakdown?.detail?.rendererWasm?.durationMs))),
        fontsDefaultMs: round(med(rr.map((r) => r.load.breakdown?.phases?.fontsDefault))),
        cdnTransferBytes: med(rr.map((r) => r.load.resourceTotals?.cdn?.transferBytes)),
      };
      return [n, String(rr.length), ms(t.median), ms(t.p95), ms(o.cold.compilerWasmMs), ms(o.cold.rendererWasmMs), ms(o.cold.fontsDefaultMs), mb(o.cold.cdnTransferBytes),
        mb(med(rr.map((r) => r.memoryLoad?.workerHeapUsed))), mb(med(rr.map((r) => r.memoryLoad?.rendererRss)))];
    })), "");
  }

  // ---- edit
  const editNames = names.filter((n) => main(n).some((r) => r.edit && !r.edit.error));
  if (editNames.length) {
    md.push(`## Edit: keystroke to updated preview`, "");
    md.push(`Latency = keydown \`event.timeStamp\` to \`tp:page-attached\` of the active preview page with a new artifact. Start line: text on page 1, preview at the top; end line: text on the last page, preview scrolled there. Keystroke columns pool all keystrokes of all runs. Burst = "lorem ipsum " typed with 120 ms between keys; latency from the last keydown to a page drawn from a compile that started after it.`, "");
    const rows = [];
    const rows2 = [];
    for (const n of editNames) {
      const rr = main(n).filter((r) => r.edit && !r.edit.error);
      const start = rr.flatMap((r) => r.edit.start || []);
      const endK = rr.flatMap((r) => r.edit.end || []);
      const all = [...start, ...endK];
      const ok = all.filter((k) => k.latencyMs != null);
      const pool = (f, xs = ok) => xs.map(f).filter((v) => typeof v === "number");
      const bursts = rr.map((r) => r.edit.burst).filter(Boolean);
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.edit = {
        runs: rr.length, keystrokes: all.length, failed: all.length - ok.length,
        start: rs(stats(pool((k) => k.latencyMs, start.filter((k) => k.latencyMs != null)))),
        end: rs(stats(pool((k) => k.latencyMs, endK.filter((k) => k.latencyMs != null)))),
        all: rs(stats(pool((k) => k.latencyMs))),
        perRunP50: rr.map((r) => round(r.edit.allStats?.median)),
        burst: rs(stats(bursts.map((b) => b.latencyMs))),
        workerCompile: rs(stats(pool((k) => k.workerCompileMs))),
        keyToCompileStart: rs(stats(pool((k) => k.keyToCompileStartMs))),
        transfer: rs(stats(pool((k) => k.transferMs))),
        typingWait: rs(stats(pool((k) => k.typingWaitMs))),
        pagesInfo: rs(stats(pool((k) => k.pagesInfoMs))),
        commitGap: rs(stats(pool((k) => k.commitGapMs))),
        renderPage: rs(stats(pool((k) => k.renderPageMs))),
        keyEventMax: rs(stats(pool((k) => k.events?.max, all))),
        yjsSendBytes: med(all.flatMap((k) => (k.yjsSend || []).map((s) => s.bytes))),
        yjsSendMs: round(med(all.flatMap((k) => (k.yjsSend || []).map((s) => s.ms)))),
        yjsLocalApplyMs: round(med(all.flatMap((k) => (k.yjsLocalApply || []).map((s) => s.ms)))),
        httpSaveMs: round(med(all.flatMap((k) => (k.httpSave || []).map((s) => s.ms)))),
        httpSaveServerMs: round(med(all.flatMap((k) => (k.server || []).filter((q) => q.kind === "save").map((q) => q.ms)))),
        burstLoafMaxMs: round(med(bursts.map((b) => b.loafMaxMs))),
        burstLongtaskTotalMs: round(med(bursts.map((b) => b.longtaskTotalMs))),
        burstMaxEventMs: round(med(bursts.map((b) => b.maxEventMs))),
        burstPreviewUpdates: med(bursts.map((b) => b.previewUpdatesDuringBurst)),
        burstStaleSkips: med(bursts.map((b) => b.staleSkips)),
        burstCompiles: med(bursts.map((b) => b.compilesStarted)),
      };
      const e = o.edit;
      rows.push([n, num(pagesOf(n)), ms(e.start.median), ms(e.start.p95), ms(e.end.median), ms(e.end.p95), ms(e.burst.median), ms(e.keyToCompileStart.median), ms(e.workerCompile.median), ms(e.transfer.median), ms(e.typingWait.median), ms(e.pagesInfo.median), ms(e.commitGap.median), ms(e.renderPage.median), ms(e.keyEventMax.p95), `${e.failed}/${e.keystrokes}`]);
      rows2.push([n, mb(e.yjsSendBytes), ms(e.yjsSendMs), ms(e.yjsLocalApplyMs), ms(e.httpSaveMs), ms(e.httpSaveServerMs), ms(e.burstLoafMaxMs), ms(e.burstLongtaskTotalMs), ms(e.burstMaxEventMs), num(e.burstCompiles), num(e.burstPreviewUpdates), num(e.burstStaleSkips)]);
    }
    md.push(table(["fixture", "pages", "start p50", "start p95", "end p50", "end p95", "burst p50", "key to compile start", "worker compile", "transfer", "typing wait", "pages info", "commit gap", "render page", "key event p95", "failed"], rows), "");
    md.push(`Event Timing reports only events of 16 ms or more; "-" in "key event" means every keystroke event was shorter than that.`, "");
    md.push(`### Edit side channels and burst`, "");
    md.push(table(["fixture", "yjs send size", "yjs send", "yjs local apply", "HTTP save (client)", "PUT save (server)", "burst max LoAF", "burst long tasks", "burst max key event", "burst compiles", "preview updates in burst", "stale skips"], rows2), "");
  }

  // ---- scroll
  const scrollNames = names.filter((n) => main(n).some((r) => r.scroll && !r.scroll.error));
  if (scrollNames.length) {
    md.push(`## Scroll`, "");
    md.push(`Real wheel input over the preview at a target ${results.config?.args?.scrollSpeed ?? 3000} CSS px/s in 16 ms steps, top to bottom. Blank = time a page is inside the scroller's viewport without a drawn canvas (IntersectionObserver + \`tp:page-attached\`/\`tp:page-cleared\`), pooled over visited pages of all scroll runs. Wheel ack = duration of Playwright's mouse.wheel call (input acknowledged by the renderer; the preview's non-passive wheel listener makes this wait for the main thread). Jumps: scrollTop set directly to a random page, time until that page is drawn.`, "");
    const rows = [];
    for (const n of scrollNames) {
      const rr = main(n).filter((r) => r.scroll && !r.scroll.error);
      const blankPages = rr.flatMap((r) => r.scroll.blank?.pages || []);
      const jumps = rr.flatMap((r) => (r.jumps?.jumps || []).filter((j) => !j.alreadyDrawn && j.latencyMs != null));
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.scroll = {
        runs: rr.length,
        achievedSpeed: round(med(rr.map((r) => r.scroll.achievedSpeed))),
        rafP50: round(med(rr.map((r) => r.scroll.frames?.intervalP50))),
        rafP95: round(med(rr.map((r) => r.scroll.frames?.intervalP95))),
        rafMax: round(Math.max(...rr.map((r) => r.scroll.frames?.intervalMax ?? 0))),
        framesOver50: med(rr.map((r) => r.scroll.frames?.over50ms)),
        droppedFrames: med(rr.map((r) => r.scroll.frames?.droppedFrames)),
        wheelAckP50: round(med(rr.map((r) => r.scroll.wheelAck?.median))),
        wheelAckP95: round(med(rr.map((r) => r.scroll.wheelAck?.p95))),
        blankPerPage: rs(stats(blankPages.map((p) => p.blankMs))),
        blankFraction: round(med(rr.map((r) => r.scroll.blank?.blankFraction)), 3),
        neverDrawn: rr.reduce((a, r) => a + (r.scroll.blank?.neverDrawn || 0), 0),
        pagesVisited: rr.reduce((a, r) => a + (r.scroll.blank?.pagesVisited || 0), 0),
        loafTotalMs: round(med(rr.map((r) => r.scroll.mainThread?.loafTotalMs))),
        loafMaxMs: round(med(rr.map((r) => r.scroll.mainThread?.loafMaxMs))),
        renderPageMs: round(med(rr.map((r) => r.scroll.renders?.renderPageMs?.median))),
        jumps: rs(stats(jumps.map((j) => j.latencyMs))),
      };
      const s = o.scroll;
      rows.push([n, num(pagesOf(n)), String(s.runs), num(s.achievedSpeed), `${ms(s.rafP50)} / ${ms(s.rafP95)} / ${ms(s.rafMax)}`, num(s.framesOver50), num(s.droppedFrames), `${ms(s.wheelAckP50)} / ${ms(s.wheelAckP95)}`, ms(s.blankPerPage.median), ms(s.blankPerPage.p95), s.blankFraction == null ? "-" : `${(s.blankFraction * 100).toFixed(0)} %`, `${s.neverDrawn}/${s.pagesVisited}`, ms(s.renderPageMs), ms(s.loafMaxMs), ms(s.jumps.median), ms(s.jumps.p95)]);
    }
    md.push(table(["fixture", "pages", "runs", "px/s achieved", "rAF p50 / p95 / max", "frames >50 ms", "dropped frames", "wheel ack p50 / p95", "blank/page p50", "blank/page p95", "blank share", "never drawn / visited", "render page p50", "max LoAF", "jump p50", "jump p95"], rows), "");
  }

  // ---- zoom
  const zoomNames = names.filter((n) => main(n).some((r) => r.zoom && !r.zoom.error));
  if (zoomNames.length) {
    md.push(`## Zoom (3x zoom in, 3x zoom out, 1 s apart)`, "");
    md.push(table(["fixture", "clicks", "click event p50", "click event max", "re-rendered", "last page drawn after click p50", "max LoAF"], zoomNames.map((n) => {
      const clicks = main(n).flatMap((r) => r.zoom?.clicks || []);
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.zoom = {
        clicks: clicks.length,
        eventMs: rs(stats(clicks.map((x) => x.eventMs))),
        rerendered: clicks.filter((x) => x.rerendered).length,
        lastAttachMs: rs(stats(clicks.map((x) => x.lastAttachMs))),
        loafMaxMs: round(Math.max(0, ...clicks.map((x) => x.loafMaxMs ?? 0))),
      };
      return [n, String(clicks.length), ms(o.zoom.eventMs.median), ms(o.zoom.eventMs.max), `${o.zoom.rerendered}/${clicks.length}`, ms(o.zoom.lastAttachMs.median), ms(o.zoom.loafMaxMs)];
    })), "");
  }

  // ---- memory
  const memNames = names.filter((n) => main(n).some((r) => r.memoryLoad && !r.memoryLoad.error));
  if (memNames.length) {
    md.push(`## Memory (median over runs)`, "");
    md.push(`Page / worker heap = V8 JS heap used (CDP Runtime.getHeapUsage; the worker via a raw CDP session). WASM linear memory is not in the JS heap; it is in the renderer process RSS (page + workers, \`ps\`).`, "");
    md.push(table(["fixture", "artifact", "page heap @load", "worker heap @load", "renderer RSS @load", "page heap @end", "worker heap @end", "renderer RSS @end"], memNames.map((n) => {
      const rr = main(n);
      const m = (k, f) => med(rr.map((r) => r[k] && !r[k].error ? r[k][f] : null));
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.memory = {
        artifactBytes: m("memoryLoad", "artifactBytes"),
        load: { pageHeap: m("memoryLoad", "pageHeapUsed"), workerHeap: m("memoryLoad", "workerHeapUsed"), rendererRss: m("memoryLoad", "rendererRss") },
        end: { pageHeap: m("memoryEnd", "pageHeapUsed"), workerHeap: m("memoryEnd", "workerHeapUsed"), rendererRss: m("memoryEnd", "rendererRss") },
      };
      const x = o.memory;
      return [n, mb(x.artifactBytes), mb(x.load.pageHeap), mb(x.load.workerHeap), mb(x.load.rendererRss), mb(x.end.pageHeap), mb(x.end.workerHeap), mb(x.end.rendererRss)];
    })), "");
  }

  // ---- probe
  const probeNames = names.filter((n) => main(n).some((r) => r.probe?.available));
  if (probeNames.length) {
    md.push(`## Probe: session decode vs drawing`, "");
    md.push(`decode = create + free a render session of the artifact (what every \`renderCanvas({artifactContent})\` call pays). Draw = pages 1-3 into a detached canvas at 2 px/pt, per call (as the preview does) vs one shared session. Pooled samples.`, "");
    md.push(table(["fixture", "decode p50", "draw per-call p50", "draw shared-session p50", "per-call minus shared"], probeNames.map((n) => {
      const rr = main(n).filter((r) => r.probe?.available);
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.probe = {
        decode: rs(stats(rr.flatMap((r) => r.probe.decodeMs || []))),
        perCall: rs(stats(rr.flatMap((r) => r.probe.drawPerCallMs || []))),
        shared: rs(stats(rr.flatMap((r) => r.probe.drawSharedMs || []))),
      };
      const d = o.probe.perCall.median != null && o.probe.shared.median != null ? o.probe.perCall.median - o.probe.shared.median : null;
      return [n, ms(o.probe.decode.median), ms(o.probe.perCall.median), ms(o.probe.shared.median), ms(d)];
    })), "");
  }

  // ---- server share
  const srvNames = names.filter((n) => main(n).concat(cold(n)).some((r) => r.load?.server?.length));
  if (srvNames.length) {
    md.push(`## Server share (client-side duration vs server-side from the Hono log)`, "");
    md.push(table(["fixture", "files-all client", "files-all server", "project client", "project server", "open file client", "file server", "yjs first sync", "save client", "save server"], srvNames.map((n) => {
      const rr = main(n).concat(cold(n)).filter((r) => r.load?.ok);
      const srv = (kind) => round(med(rr.flatMap((r) => (r.load.server || []).filter((q) => q.kind === kind).map((q) => q.ms))));
      const o = (S.fixtures[n] ??= { kind: kindOf(n), pages: pagesOf(n) });
      o.server = {
        filesAll: { client: round(med(rr.map((r) => r.load.breakdown?.phases?.filesFetch))), server: srv("files-all") },
        project: { client: round(med(rr.map((r) => r.load.breakdown?.detail?.projectLoadMs))), server: srv("project") },
        file: { client: round(med(rr.map((r) => r.load.breakdown?.detail?.openFileMs))), server: srv("file") },
        yjsFirstSync: round(med(rr.map((r) => r.load.breakdown?.detail?.yjsFirstSyncMs))),
        save: { client: o.edit?.httpSaveMs ?? null, server: o.edit?.httpSaveServerMs ?? null },
      };
      const s = o.server;
      return [n, ms(s.filesAll.client), ms(s.filesAll.server), ms(s.project.client), ms(s.project.server), ms(s.file.client), ms(s.file.server), ms(s.yjsFirstSync), ms(s.save.client), ms(s.save.server)];
    })), "");
  }

  // ---- native vs WASM
  if (native) {
    md.push(`## Native Typst CLI (${native.typstVersion ?? "?"}) vs WASM in the browser`, "");
    md.push(`native compile = the "compile" span of \`typst compile --timings\` (no PDF export); wall = whole CLI process incl. PDF export; compile-only = wall of \`typst query\` (no export); incremental = \`typst watch\` recompile after a one-letter edit. WASM first = \`tp:worker:compile\` of the load's first compile (median of runs); WASM edit = \`tp:worker:compile\` of the keystroke compiles (pooled median).`, "");
    md.push(table(["fixture", "pages", "native compile", "native wall", "compile-only wall", "native incremental", "WASM first compile", "WASM edit compile", "WASM first / native", "WASM edit / native incr."], native.fixtures.slice().sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)).map((f) => {
      const o = (S.fixtures[f.name] ??= { kind: kindOf(f.name), pages: f.pages ?? pagesOf(f.name) });
      if (f.error) { o.nativeError = f.error; return [f.name, num(f.pages ?? o.pages), `FAILED: ${String(f.error).split("\n")[0].slice(0, 120)}`, "-", "-", "-", "-", "-", "-", "-"]; }
      const nc = med(f.runs.map((r) => r.compileMs));
      const inc = med(f.incrementalMs || []);
      const wf = o.load?.firstCompile?.median ?? null;
      const we = o.edit?.workerCompile?.median ?? null;
      o.native = { pages: f.pages, compileMs: round(nc), wallMs: round(med(f.runs.map((r) => r.wallMs))), exportMs: round(med(f.runs.map((r) => r.exportMs))), compileOnlyMs: round(med(f.compileOnlyMs || [])), incrementalMs: round(inc), wasmFirstCompileMs: wf, wasmEditCompileMs: we };
      return [f.name, num(f.pages), ms(nc), ms(o.native.wallMs), ms(o.native.compileOnlyMs), ms(inc), ms(wf), ms(we), wf && nc ? `${(wf / nc).toFixed(1)}x` : "-", we && inc ? `${(we / inc).toFixed(1)}x` : "-"];
    })), "");
  } else if (results.native?.error) {
    md.push(`## Native baseline`, "", `Failed: ${results.native.error.message}`, "");
  }

  // ---- machine load
  md.push(`## Machine load per run`, "");
  md.push(table(["run", "cache", "load avg (1 min) before -> after", "memory free % before -> after", "compressed MB after", "swapouts during run", "slept / suspended", "duration", "outlier"], results.runs.map((r) => {
    const b = r.machineBefore ?? {};
    const a = r.machineAfter ?? {};
    const sw = a.vm?.swapouts != null && b.vm?.swapouts != null ? a.vm.swapouts - b.vm.swapouts : null;
    return [r.id, r.cache, `${num(b.loadavg?.[0], 2)} -> ${num(a.loadavg?.[0], 2)}`, `${num(b.memoryFreePercent)} -> ${num(a.memoryFreePercent)}`, num(a.vm?.compressedMB), num(sw), r.sleptMs ? `${num(r.sleptMs / 1000, 1)} s` : "-", `${num((r.durationMs ?? 0) / 1000, 0)} s`, r.outlier ? `yes (${(r.outlierReasons || []).join("; ")})` : r.rerunOf ? `rerun of ${r.rerunOf}` : ""];
  })), "");
  S.machineLoad = results.runs.map((r) => ({ id: r.id, before: r.machineBefore, after: r.machineAfter }));

  if (results.errors?.length) {
    md.push(`## Harness errors`, "");
    for (const e of results.errors) md.push(`- ${e.where}: ${String(e.message).split("\n")[0]}`);
    md.push("");
  }
  const runErrors = results.runs.flatMap((r) => (r.errors || []).map((e) => `${r.id} ${e.where}: ${String(e.message).split("\n")[0]}`));
  if (runErrors.length) {
    md.push(`## Run errors`, "");
    for (const e of runErrors.slice(0, 60)) md.push(`- ${e}`);
    if (runErrors.length > 60) md.push(`- ... ${runErrors.length - 60} more in results.json`);
    md.push("");
  }

  // ---- charts
  const chartsDir = join(dir, "charts");
  mkdirSync(chartsDir, { recursive: true });
  const charts = [];
  const writeChart = (file, svg) => { writeFileSync(join(chartsDir, file), svg); charts.push(`charts/${file}`); };
  if (chartRows.length) {
    writeChart("load-breakdown.svg", stackedBars({
      title: "Time to first drawn page, by phase",
      subtitle: "Median per phase over warm-cache runs",
      rows: chartRows,
      groups: LOAD_GROUPS.map((g) => ({ key: g.key, name: g.name })),
    }));
  }
  const kinds = KIND_ORDER.filter((k) => names.some((n) => kindOf(n) === k));
  const kindSeries = (get) => kinds.map((k) => ({
    name: k, line: k !== "template",
    points: names.filter((n) => kindOf(n) === k).map((n) => ({ x: S.fixtures[n]?.pages ?? pagesOf(n), y: get(S.fixtures[n] ?? {}), label: n })).filter((p) => p.x > 0 && p.y > 0),
  }));
  if (editNames.length) {
    writeChart("edit-latency-vs-pages.svg", logPlot({
      title: "Keystroke to updated preview vs document length",
      subtitle: "Median latency of single keystrokes at the start line (page 1), by fixture kind; log-log",
      xLabel: "pages", yLabel: "edit latency (median)",
      series: kindSeries((o) => o.edit?.start?.median),
    }));
  }
  if (scrollNames.length) {
    writeChart("scroll-blank-vs-pages.svg", logPlot({
      title: "Blank time per visible page while wheel-scrolling vs document length",
      subtitle: "p95 over visited pages, pooled across scroll runs; fixtures with 0 ms are not drawn (log scale)",
      xLabel: "pages", yLabel: "blank time per page (p95)",
      series: kindSeries((o) => o.scroll?.blankPerPage?.p95),
    }));
  }
  if (native) {
    const nn = names.filter((n) => S.fixtures[n]?.native);
    writeChart("native-vs-wasm.svg", logPlot({
      title: "Native Typst CLI vs typst.ts WASM compile time",
      subtitle: "Medians per fixture; native = CLI compile span (no export), WASM = tp:worker:compile",
      xLabel: "pages", yLabel: "compile time",
      series: [
        { name: "native CLI compile", points: nn.map((n) => ({ x: S.fixtures[n].pages, y: S.fixtures[n].native.compileMs, label: n })) },
        { name: "WASM first compile (load)", points: nn.map((n) => ({ x: S.fixtures[n].pages, y: S.fixtures[n].native.wasmFirstCompileMs, label: n })) },
        { name: "WASM edit compile", points: nn.map((n) => ({ x: S.fixtures[n].pages, y: S.fixtures[n].native.wasmEditCompileMs, label: n })) },
      ],
    }));
  }
  if (charts.length) {
    md.push(`## Charts`, "");
    for (const ch of charts) md.push(`- [${ch}](${ch})`);
    md.push("");
  }
  S.charts = charts;

  // ---- checks (verify, drift)
  const checks = results.checks;
  if (checks?.total > 0) {
    for (const it of checks.items) {
      const fx = results.runs.find((r) => r.id === it.run)?.fixture;
      if (!fx) continue;
      const o = (S.fixtures[fx] ??= { kind: kindOf(fx), pages: pagesOf(fx) });
      if (!it.ok) o.checks = "FAIL";
      else o.checks ??= "pass";
    }
    md.push(`## Checks`, "", `Passed ${checks.total - checks.failed} of ${checks.total}.`, "");
    md.push(table(["run", "step", "result", "reason"], checks.items.map((it) => [it.run, it.step, it.ok ? "pass" : "FAIL", String(it.reason ?? "").replace(/\|/g, "/").replace(/\n/g, " ").slice(0, 300)])), "");
  }

  const markdown = md.join("\n");
  writeFileSync(join(dir, "summary.md"), markdown);
  writeFileSync(join(dir, "summary.json"), JSON.stringify(S, null, 1) + "\n");
  return { markdown, summary: S };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node bench/summarize.mjs <results dir>");
    process.exit(2);
  }
  const { markdown } = summarize(dir);
  console.log(markdown);
}
