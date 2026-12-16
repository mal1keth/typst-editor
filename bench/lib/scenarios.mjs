// The measured scenarios of one run: load, memory, edit, scroll (+ jumps), zoom, probe.
// Each returns plain data; failures are recorded by the caller, never thrown past it.
import { join } from "node:path";
import { processMemory, workerHeaps } from "./browser.mjs";
import {
  blankTimes, editChain, eventsAt, frameStats, loadBreakdown, resourceTotals, shapeResources, summarizeLoaf,
} from "./analyze.mjs";
import {
  geometry, obsBetween, pageNow, placeCaret, scrollPreviewToPage, setPreviewScroll, state, tpSince, waitForTp, waitQuiet,
} from "./page-tools.mjs";
import { errorInfo, rng, round, sleep, stats, sum, withTimeout } from "./util.mjs";

export const TIMEOUTS = {
  load: 180_000,
  key: 120_000,
  jump: 60_000,
  probe: 180_000,
};

// ---------------------------------------------------------------------------------------------
// load

export async function scenarioLoad({ page, url, server, bb, traceFile }) {
  const out = { ok: false, outcome: null, instrumented: null };
  let tracing = false;
  if (traceFile) {
    try { await bb.startTracing(); tracing = true; } catch (e) { out.traceError = e.message; }
  }
  const startEpoch = Date.now();
  try {
    await page.goto(url, { waitUntil: "commit", timeout: 60_000 });
    let res;
    try {
      const h = await page.waitForFunction(() => {
        const log = window.__tpLog || [];
        for (const e of log) {
          if (e.name === "tp:page-attached" && e.detail && e.detail.page === 0) return { kind: "attached", e };
          if (e.name === "tp:compile-error") return { kind: "compile-error", e };
        }
        const o = window.__tpObs;
        if (o && o.firstCanvasAt != null && !window.__tpProbe) return { kind: "canvas-only", t: o.firstCanvasAt };
        return false;
      }, null, { polling: 100, timeout: TIMEOUTS.load });
      res = await h.jsonValue();
      await h.dispose();
    } catch (e) {
      res = { kind: "timeout", error: e.message.split("\n")[0] };
    }
    out.outcome = res.kind;
    // Let the first render batch (page 0 and its neighbour) finish before collecting.
    if (res.kind === "attached") await waitQuiet(page, { quietMs: 1000, maxMs: 20_000 });

    const data = await page.evaluate(() => ({
      timeOrigin: performance.timeOrigin,
      host: location.host,
      log: window.__tpLog || [],
      probe: !!window.__tpProbe,
      firstCanvasAt: window.__tpObs ? window.__tpObs.firstCanvasAt : null,
      nav: (() => {
        const n = performance.getEntriesByType("navigation")[0];
        return n ? { responseEnd: n.responseEnd, domContentLoaded: n.domContentLoadedEventEnd, loadEventEnd: n.loadEventEnd, transferSize: n.transferSize } : null;
      })(),
      resources: performance.getEntriesByType("resource").map((r) => ({
        name: r.name, initiatorType: r.initiatorType, startTime: r.startTime, requestStart: r.requestStart, responseStart: r.responseStart,
        responseEnd: r.responseEnd, transferSize: r.transferSize, encodedBodySize: r.encodedBodySize, decodedBodySize: r.decodedBodySize,
        nextHopProtocol: r.nextHopProtocol,
      })),
      workerResources: (window.__tpWorkerResources || []).map((r) => ({ ...r })),
      paint: window.__tpObs ? window.__tpObs.paint : [],
      obsErrors: window.__tpObs ? window.__tpObs.errors : [],
    }));
    out.timeOrigin = data.timeOrigin;
    out.instrumented = data.probe || data.log.length > 0;
    out.firstCanvasAt = round(data.firstCanvasAt);
    out.navigation = data.nav;
    out.paint = data.paint.map((p) => ({ name: p.name, startTime: round(p.startTime) }));
    const resources = [
      ...shapeResources(data.resources.map((r) => ({ ...r, where: "page" })), data.host),
      ...shapeResources(data.workerResources.map((r) => ({ ...r, where: "worker" })), data.host),
    ];
    out.resources = resources;
    out.resourceTotals = resourceTotals(resources);
    if (data.obsErrors.length) out.observerErrors = data.obsErrors;

    const attached = res.kind === "attached" ? res.e : null;
    out.breakdown = loadBreakdown(data.log, attached, {
      resources: resources.filter((r) => r.where === "page"),
      workerResources: resources.filter((r) => r.where === "worker"),
    });
    if (res.kind === "compile-error") out.compileError = { message: String(res.e.detail?.message ?? "").slice(0, 1000), at: round(res.e.startTime) };
    if (res.kind === "timeout") out.timeoutError = res.error;
    const endT = attached?.startTime ?? res.t ?? (await pageNow(page));
    out.timeToFirstPageMs = attached ? round(attached.startTime) : null;
    out.timeToFirstCanvasMs = round(data.firstCanvasAt);

    const obs = await obsBetween(page, 0, endT);
    out.mainThread = obs ? summarizeLoaf(obs.loaf, obs.longtask) : null;
    out.server = server.requestsBetween(data.timeOrigin - 50, data.timeOrigin + endT).map((r) => ({ ...r, at: round(r.at - data.timeOrigin) }));
    out.ok = res.kind === "attached" || res.kind === "canvas-only";
  } finally {
    if (tracing) {
      try { out.trace = await bb.stopTracing(traceFile); } catch (e) { out.traceError = e.message; }
    }
    out.wallMs = Date.now() - startEpoch;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// memory

export async function scenarioMemory({ page, cdp, bb, targetId }) {
  const out = {};
  try {
    out.pageHeap = await cdp.send("Runtime.getHeapUsage");
  } catch (e) { out.pageHeapError = e.message; }
  try {
    out.workerHeaps = await withTimeout(workerHeaps(bb, targetId), 30_000, "worker heap");
    out.workerHeapUsed = out.workerHeaps.length ? sum(out.workerHeaps.map((w) => w.usedSize || 0)) : null;
  } catch (e) { out.workerHeapError = e.message; }
  try {
    const pm = await withTimeout(processMemory(bb), 20_000, "process memory");
    if (pm) {
      out.rendererRss = pm.rendererRss;
      out.gpuRss = pm.gpuRss;
      out.chromeTotalRss = pm.totalRss;
      out.processes = pm.processes.map((p) => ({ type: p.type, rss: p.rss }));
    }
  } catch (e) { out.processError = e.message; }
  try {
    const s = await state(page);
    out.artifactBytes = s.artifactBytes;
    out.pageCount = s.pageCount;
  } catch { /* ignore */ }
  out.pageHeapUsed = out.pageHeap?.usedSize ?? null;
  return out;
}

// ---------------------------------------------------------------------------------------------
// edit

async function keyTimestamp(page, index, timeoutMs = 10_000) {
  const h = await page.waitForFunction((n) => {
    const k = window.__tpObs && window.__tpObs.keys;
    return k && k.length > n ? k[n].t : false;
  }, index, { polling: 20, timeout: timeoutMs });
  const t = await h.jsonValue();
  await h.dispose();
  return t;
}

function keyEvents(events, t) {
  const at = eventsAt(events, t, ["keydown", "keypress", "keyup"], 2);
  const by = Object.fromEntries(at.map((e) => [e.name, round(e.duration)]));
  return { ...by, max: at.length ? Math.max(...at.map((e) => e.duration)) : null };
}

/** Requests the server logged during [t0, t1] (page-relative), with page-relative times. */
function serverWindow(server, timeOrigin, t0, t1) {
  return server.requestsBetween(timeOrigin + t0, timeOrigin + t1).map((r) => ({ ...r, at: round(r.at - timeOrigin) }));
}

/** Side-channel measures (yjs, http save) among entries. */
function sideMeasures(entries) {
  const pick = (name) => entries.filter((e) => e.name === name).map((e) => ({ ms: round(e.duration), ...(e.detail || {}) }));
  return { yjsLocalApply: pick("tp:yjs-local-apply"), yjsSend: pick("tp:yjs-send"), httpSave: pick("tp:http-save") };
}

/** One keystroke: press, wait for the active page to show a new artifact, then quiet. */
async function oneKey(page, { server, timeOrigin, key = "a" }) {
  const s0 = await state(page);
  const rec = { key };
  await page.keyboard.press(key);
  const keyT = await keyTimestamp(page, s0.keys);
  rec.keyT = round(keyT);
  let attached = null;
  try {
    attached = await waitForTp(page, s0.logLength, [
      { name: "tp:page-attached", detail: { page: s0.activePage }, artifactIdGt: s0.artifactId ?? 0 },
      { name: "tp:compile-error" },
    ], TIMEOUTS.key);
  } catch (e) {
    rec.error = errorInfo(e, "wait for updated page");
  }
  if (attached?.name === "tp:compile-error") {
    rec.compileError = String(attached.detail?.message ?? "").slice(0, 500);
    attached = null;
  }
  const q = await waitQuiet(page, { quietMs: 2000, minMs: 2000, maxMs: 90_000 });
  const tEnd = await pageNow(page);
  const entries = await tpSince(page, s0.logLength);
  if (attached) Object.assign(rec, editChain(entries, attached, keyT));
  const obs = await obsBetween(page, keyT, attached ? attached.startTime : tEnd);
  if (obs) {
    rec.events = keyEvents(obs.event, keyT);
    const lf = summarizeLoaf(obs.loaf, obs.longtask);
    rec.loafMaxMs = lf.loafMaxMs;
    rec.loafTotalMs = lf.loafTotalMs;
    rec.longtaskTotalMs = lf.longtaskTotalMs;
  }
  Object.assign(rec, sideMeasures(entries));
  rec.server = serverWindow(server, timeOrigin, keyT, tEnd);
  rec.quiet = q.quiet;
  return rec;
}

async function openFileViaTree(page, path) {
  const name = path.split("/").pop();
  const s0 = await state(page);
  const btn = page.locator("button", { has: page.locator(`span.truncate:text-is("${name.replace(/"/g, '\\"')}")`) }).first();
  await btn.click({ timeout: 15_000 });
  try {
    await waitForTp(page, s0.logLength, [{ name: "tp:open-file", detail: { path } }], 30_000);
  } catch { /* fall through to the quiet wait; the caret check verifies the file */ }
  await waitQuiet(page, { quietMs: 2000, maxMs: 120_000 });
}

/** Burst typing; latency = last keydown -> page showing an artifact compiled after it. */
async function burst(page, { server, timeOrigin, text = "lorem ipsum ", delay = 120 }) {
  const s0 = await state(page);
  const rec = { text, delayMs: delay };
  await page.keyboard.type(text, { delay });
  const lastKeyT = await keyTimestamp(page, s0.keys + text.length - 1);
  const firstKeyT = await keyTimestamp(page, s0.keys);
  rec.firstKeyT = round(firstKeyT);
  rec.lastKeyT = round(lastKeyT);
  let attached = null;
  try {
    const h = await page.waitForFunction(({ from, pageIdx, lastKeyT, aid }) => {
      const log = window.__tpLog || [];
      const seqStart = new Map();
      const aidSeq = new Map();
      for (let i = from; i < log.length; i++) {
        const e = log[i];
        const d = e.detail || {};
        if (e.name === "tp:compile-start") seqStart.set(d.seq, e.startTime);
        else if (e.name === "tp:artifact-commit") aidSeq.set(d.artifactId, d.seq);
        else if (e.name === "tp:page-attached" && d.page === pageIdx && d.artifactId > aid) {
          const cs = seqStart.get(aidSeq.get(d.artifactId));
          if (cs != null && cs >= lastKeyT) return e;
        } else if (e.name === "tp:compile-error" && e.startTime >= lastKeyT) return e;
      }
      return false;
    }, { from: s0.logLength, pageIdx: s0.activePage, lastKeyT, aid: s0.artifactId ?? 0 }, { polling: 50, timeout: TIMEOUTS.key });
    attached = await h.jsonValue();
    await h.dispose();
  } catch (e) {
    rec.error = errorInfo(e, "wait for burst preview");
  }
  if (attached?.name === "tp:compile-error") {
    rec.compileError = String(attached.detail?.message ?? "").slice(0, 500);
    attached = null;
  }
  const q = await waitQuiet(page, { quietMs: 2000, minMs: 2000, maxMs: 90_000 });
  const tEnd = await pageNow(page);
  const entries = await tpSince(page, s0.logLength);
  if (attached) {
    rec.latencyMs = round(attached.startTime - lastKeyT);
    rec.chain = editChain(entries, attached, lastKeyT);
  }
  const winEnd = attached ? attached.startTime : tEnd;
  const obs = await obsBetween(page, firstKeyT, winEnd);
  if (obs) {
    Object.assign(rec, summarizeLoaf(obs.loaf, obs.longtask));
    const keyEv = obs.event.filter((e) => ["keydown", "keypress", "keyup"].includes(e.name));
    rec.maxEventMs = keyEv.length ? round(Math.max(...keyEv.map((e) => e.duration))) : null;
    rec.eventsOver16 = keyEv.length;
    rec.keys = obs.keys.length;
  }
  const inBurst = (e) => e.startTime >= firstKeyT && e.startTime <= winEnd;
  rec.previewUpdatesDuringBurst = entries.filter((e) => e.name === "tp:page-attached" && e.detail?.page === s0.activePage && inBurst(e)).length;
  rec.compilesStarted = entries.filter((e) => e.name === "tp:compile-start" && inBurst(e)).length;
  rec.staleSkips = entries.filter((e) => e.name === "tp:stale-skip" && inBurst(e)).length;
  rec.deferred = entries.filter((e) => e.name === "tp:compile-deferred" && inBurst(e)).length;
  rec.typingWaitMs = entries.filter((e) => e.name === "tp:typing-wait" && inBurst(e)).map((e) => round(e.duration));
  Object.assign(rec, sideMeasures(entries));
  rec.server = serverWindow(server, timeOrigin, firstKeyT, tEnd);
  rec.quiet = q.quiet;
  return rec;
}

export async function scenarioEdit({ page, fixture, server, timeOrigin, startKeys = 8, endKeys = 4 }) {
  const m = fixture.manifest;
  const edit = m.edit || {};
  const out = { file: edit.file, startLine: edit.startLine, endLine: edit.endLine, start: [], end: [], burst: null, notes: [] };
  const q0 = await waitQuiet(page, { quietMs: 2000, maxMs: 120_000 });
  if (!q0.quiet) out.notes.push("not quiet before edit");
  if (edit.file && edit.file !== (m.mainFile || "main.typ")) {
    await openFileViaTree(page, edit.file);
  }

  const runKeys = async (line, n, sink, label) => {
    const caret = await placeCaret(page, line);
    out[`${label}Caret`] = caret;
    if (!caret.ok) throw new Error(`caret placement failed: ${caret.reason}`);
    if (!caret.focused) {
      await page.locator(".cm-content").focus();
    }
    let failures = 0;
    for (let i = 0; i < n; i++) {
      const rec = await oneKey(page, { server, timeOrigin });
      sink.push(rec);
      failures = rec.latencyMs == null ? failures + 1 : 0;
      if (failures >= 2) { out.notes.push(`${label}: stopped after two failed keystrokes`); break; }
    }
  };

  // Start line, preview at the top.
  await setPreviewScroll(page, 0);
  await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  await runKeys(edit.startLine, startKeys, out.start, "start");

  // End line, preview scrolled to the last page (where that text is). When the edit target is
  // not the main file (include kind: chapter 1), its end is not on the last page: stay at the top.
  const s = await state(page);
  const inMain = !edit.file || edit.file === (m.mainFile || "main.typ");
  const lastPage = inMain ? Math.max(0, (s.pageCount || 1) - 1) : 0;
  out.endPreviewPage = lastPage;
  if (lastPage > 0) {
    const from = s.logLength;
    await scrollPreviewToPage(page, lastPage);
    try { await waitForTp(page, from, [{ name: "tp:page-attached", detail: { page: lastPage } }], 60_000); } catch { out.notes.push("last page did not draw before end-line edits"); }
    await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  }
  await runKeys(edit.endLine, endKeys, out.end, "end");

  // Burst at the start line, preview back at the top.
  await setPreviewScroll(page, 0);
  await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  const caret = await placeCaret(page, edit.startLine);
  if (caret.ok) out.burst = await burst(page, { server, timeOrigin });
  else out.notes.push(`burst skipped: ${caret.reason}`);

  const lat = (xs) => xs.map((r) => r.latencyMs);
  out.startStats = stats(lat(out.start));
  out.endStats = stats(lat(out.end));
  out.allStats = stats([...lat(out.start), ...lat(out.end)]);
  return out;
}

// ---------------------------------------------------------------------------------------------
// scroll (+ jumps)

function installScrollProbe() {
  const section = document.querySelector('section[aria-label="Preview"]');
  const scroller = section && (section.querySelector(':scope > div[tabindex="0"]') || section.querySelector("div.overflow-auto"));
  if (!scroller) return { ok: false, reason: "no preview scroller" };
  const pages = [...scroller.querySelectorAll("[data-tp-page]")];
  const rec = { frames: [], pos: [], vis: [], running: true, t0: performance.now() };
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) rec.vis.push({ page: Number(e.target.getAttribute("data-tp-page")), t: e.time, vis: e.isIntersecting });
  }, { root: scroller, threshold: [0] });
  for (const p of pages) io.observe(p);
  const loop = (t) => {
    if (!rec.running) return;
    rec.frames.push(t);
    rec.pos.push([t, scroller.scrollTop]);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.__tpScroll = {
    stop() {
      rec.running = false;
      io.disconnect();
      return { frames: rec.frames, pos: rec.pos, vis: rec.vis, t0: rec.t0, t1: performance.now(), scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
    },
  };
  return { ok: true, observed: pages.length };
}

function atBottom(page) {
  return page.evaluate(() => {
    const section = document.querySelector('section[aria-label="Preview"]');
    const s = section && (section.querySelector(':scope > div[tabindex="0"]') || section.querySelector("div.overflow-auto"));
    return s ? { top: s.scrollTop, bottom: s.scrollTop + s.clientHeight >= s.scrollHeight - 2 } : { top: 0, bottom: true };
  });
}

export async function scenarioScroll({ page, bb, traceFile, speed = 3000, stepMs = 16 }) {
  const out = { speedTarget: speed, stepMs };
  await setPreviewScroll(page, 0);
  await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  const g = await geometry(page);
  if (!g) throw new Error("preview not found");
  out.tagged = g.tagged;
  out.pageCount = g.pageCount;
  out.scrollHeight = g.scrollHeight;
  out.clientHeight = g.clientHeight;
  const probe = await page.evaluate(installScrollProbe);
  if (!probe.ok) throw new Error(probe.reason);
  let tracing = false;
  if (traceFile) {
    try { await bb.startTracing(); tracing = true; } catch (e) { out.traceError = e.message; }
  }
  const s0 = await state(page);
  const x = g.rect.x + g.rect.width / 2;
  const y = g.rect.y + g.rect.height / 2;
  await page.mouse.move(x, y);
  const t0 = await pageNow(page);
  const dist = Math.max(0, g.scrollHeight - g.clientHeight);
  const capMs = (dist / speed) * 1000 * 3 + 30_000;
  const wheel = [];
  let sent = 0;
  let step = 0;
  const start = performance.now();
  let reason = "bottom";
  try {
    for (;;) {
      const elapsed = performance.now() - start;
      if (elapsed > capMs) { reason = "time cap"; break; }
      let delta = Math.round((speed * (elapsed + stepMs)) / 1000 - sent);
      delta = Math.max(1, Math.min(delta, 2000));
      const a = performance.now();
      await page.mouse.wheel(0, delta);
      wheel.push(performance.now() - a);
      sent += delta;
      step++;
      if (sent >= dist && step % 10 === 0) {
        const b = await atBottom(page);
        if (b.bottom) break;
        if (sent > dist * 1.5 + 5000) { reason = "overshoot without reaching bottom"; break; }
      }
      const wait = start + step * stepMs - performance.now();
      if (wait > 0) await sleep(wait);
    }
  } finally {
    out.driveMs = round(performance.now() - start);
    out.stopReason = reason;
    out.wheelEvents = wheel.length;
    out.wheelDeltaTotal = sent;
    out.wheelAck = { ...stats(wheel), over50ms: wheel.filter((w) => w > 50).length, over100ms: wheel.filter((w) => w > 100).length };
    for (const k of ["median", "p95", "min", "max", "mean"]) out.wheelAck[k] = round(out.wheelAck[k]);
  }
  await sleep(1500); // let the last pages draw
  const rec = await page.evaluate(() => window.__tpScroll.stop());
  if (tracing) {
    try { out.trace = await bb.stopTracing(traceFile); } catch (e) { out.traceError = e.message; }
  }
  const tEnd = rec.t1;
  const entries = await tpSince(page, s0.logLength);
  // Achieved speed over the time the position was actually moving.
  const moving = rec.pos.filter(([t]) => t >= t0);
  if (moving.length > 1) {
    const first = moving[0];
    let last = moving[moving.length - 1];
    for (let i = moving.length - 1; i > 0; i--) { if (moving[i][1] !== moving[i - 1][1]) { last = moving[i]; break; } }
    out.achievedSpeed = last[0] > first[0] ? round(((last[1] - first[1]) / (last[0] - first[0])) * 1000) : null;
    out.scrolledPx = round(last[1] - first[1]);
    out.scrollMs = round(last[0] - first[0]);
  }
  out.reachedBottom = rec.scrollTop + rec.clientHeight >= rec.scrollHeight - 2;
  out.frames = frameStats(rec.frames.filter((t) => t >= t0));
  const blank = blankTimes({
    visibility: rec.vis,
    attaches: entries.filter((e) => e.name === "tp:page-attached"),
    clears: entries.filter((e) => e.name === "tp:page-cleared"),
    drawnAtStart: g.drawn,
    t0,
    t1: tEnd,
  });
  for (const k of ["median", "p95", "min", "max", "mean"]) blank.blankPerPage[k] = round(blank.blankPerPage[k]);
  out.blank = blank;
  out.renders = {
    pagesAttached: entries.filter((e) => e.name === "tp:page-attached").length,
    renderPageMs: (() => { const s = stats(entries.filter((e) => e.name === "tp:render-page").map((e) => e.duration)); for (const k of Object.keys(s)) s[k] = round(s[k]); return s; })(),
    batches: entries.filter((e) => e.name === "tp:render-batch").length,
    cancelledBatches: entries.filter((e) => e.name === "tp:render-batch" && e.detail?.cancelled).length,
  };
  const obs = await obsBetween(page, t0, tEnd);
  out.mainThread = obs ? summarizeLoaf(obs.loaf, obs.longtask) : null;
  return out;
}

export async function scenarioJumps({ page, seed, count = 5 }) {
  const out = { jumps: [] };
  const s = await state(page);
  const pc = s.pageCount || (await geometry(page))?.pageCount || 0;
  if (pc < 2) { out.skipped = "fewer than 2 pages"; return out; }
  const rand = rng(seed);
  let current = s.activePage ?? 0;
  for (let j = 0; j < count; j++) {
    let target = 1 + Math.floor(rand() * (pc - 1));
    for (let tries = 0; tries < 20 && Math.abs(target - current) <= 1 && pc > 4; tries++) target = 1 + Math.floor(rand() * (pc - 1));
    const rec = { page: target };
    const g = await geometry(page);
    if (g.drawn[target]) {
      rec.alreadyDrawn = true;
      rec.latencyMs = 0;
    } else {
      const before = await state(page);
      const r = await setPreviewScroll(page, Math.max(0, g.tops[target] - 8));
      try {
        const a = await waitForTp(page, before.logLength, [{ name: "tp:page-attached", detail: { page: target } }], TIMEOUTS.jump);
        rec.latencyMs = round(a.startTime - r.t);
        const entries = await tpSince(page, before.logLength);
        const rp = entries.find((e) => e.name === "tp:render-page" && e.detail?.page === target);
        rec.renderPageMs = round(rp?.duration);
      } catch (e) {
        rec.error = errorInfo(e, "jump");
      }
    }
    out.jumps.push(rec);
    current = target;
    await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  }
  out.stats = stats(out.jumps.filter((j) => !j.alreadyDrawn).map((j) => j.latencyMs));
  for (const k of ["median", "p95", "min", "max", "mean"]) out.stats[k] = round(out.stats[k]);
  return out;
}

// ---------------------------------------------------------------------------------------------
// zoom

export async function scenarioZoom({ page, gapMs = 1000 }) {
  const out = { clicks: [] };
  await setPreviewScroll(page, 0);
  await waitQuiet(page, { quietMs: 1000, maxMs: 30_000 });
  const seq = [["Zoom in", 3], ["Zoom out", 3]];
  for (const [label, n] of seq) {
    for (let i = 0; i < n; i++) {
      const btn = page.locator(`section[aria-label="Preview"] button[aria-label="${label}"]`);
      const s0 = await state(page);
      // The overlay hides itself after 3 s without scrolling; focus-within keeps it visible
      // and clickable, as for a keyboard user.
      await btn.focus();
      await btn.click({ timeout: 10_000 });
      const h = await page.waitForFunction((n) => {
        const c = window.__tpObs.clicks.slice(n).find((x) => x.type === "pointerdown");
        return c ? c.t : false;
      }, s0.clicks, { polling: 20, timeout: 10_000 });
      const clickT = await h.jsonValue();
      await h.dispose();
      await sleep(gapMs);
      const q = await waitQuiet(page, { quietMs: 500, maxMs: 20_000 });
      const tEnd = await pageNow(page);
      const entries = await tpSince(page, s0.logLength);
      const attaches = entries.filter((e) => e.name === "tp:page-attached" && e.startTime >= clickT);
      const obs = await obsBetween(page, clickT - 1, tEnd);
      const ev = obs ? obs.event.filter((e) => e.startTime >= clickT - 2 && e.startTime <= clickT + 100 && /^(pointer|mouse|click)/.test(e.name)) : [];
      const lf = obs ? summarizeLoaf(obs.loaf, obs.longtask) : null;
      const zoomText = await page.locator(`section[aria-label="Preview"] button[aria-label="Reset zoom"]`).textContent().catch(() => null);
      out.clicks.push({
        label,
        zoom: zoomText,
        eventMs: ev.length ? round(Math.max(...ev.map((e) => e.duration))) : null,
        events: ev.map((e) => ({ name: e.name, ms: round(e.duration) })),
        rerendered: attaches.length > 0,
        pagesAttached: attaches.length,
        lastAttachMs: attaches.length ? round(Math.max(...attaches.map((e) => e.startTime)) - clickT) : null,
        renderBatches: entries.filter((e) => e.name === "tp:render-batch").length,
        loafMaxMs: lf?.loafMaxMs ?? null,
        loafTotalMs: lf?.loafTotalMs ?? null,
        quiet: q.quiet,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// probe

export async function scenarioProbe({ page }) {
  const res = await withTimeout(page.evaluate(async () => {
    const p = window.__tpProbe;
    if (!p) return { available: false };
    const st = p.state();
    const pages = [0, 1, 2].filter((i) => i < st.pageCount);
    const out = { available: true, pages, artifactBytes: st.artifactBytes };
    try { out.decodeMs = await p.decode(3); } catch (e) { out.decodeError = String(e); }
    try { out.drawPerCallMs = await p.draw(pages, "per-call"); } catch (e) { out.drawPerCallError = String(e); }
    try { out.drawSharedMs = await p.draw(pages, "shared-session"); } catch (e) { out.drawSharedError = String(e); }
    return out;
  }), TIMEOUTS.probe, "probe");
  for (const k of ["decodeMs", "drawPerCallMs", "drawSharedMs"]) if (Array.isArray(res[k])) res[k] = res[k].map((v) => round(v));
  return res;
}

export const traceName = (dir, fixture, what) => join(dir, `${fixture}-${what}.json.gz`);
