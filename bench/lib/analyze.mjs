// Pure derivations from collected page data (tp: entries, resource timings, observer
// buffers). No browser access here, so these can be tested on synthetic data.
import { percentile, round, stats, sum } from "./util.mjs";

const end = (e) => (e ? e.startTime + (e.duration || 0) : null);
const dur = (e) => (e ? e.duration : null);

export function byName(entries, name) {
  return entries.filter((e) => e.name === name);
}
export function firstNamed(entries, name, pred = () => true) {
  return entries.find((e) => e.name === name && pred(e)) ?? null;
}
export function lastNamed(entries, name, pred = () => true) {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i].name === name && pred(entries[i])) return entries[i];
  return null;
}
const seqOf = (e) => e?.detail?.seq;

/** LoAF / long-task summary for a window. */
export function summarizeLoaf(loaf = [], longtask = []) {
  const top = [...loaf].sort((a, b) => b.duration - a.duration).slice(0, 5).map((f) => ({
    startTime: round(f.startTime), duration: round(f.duration), blockingDuration: round(f.blockingDuration),
    scripts: (f.scripts || []).slice(0, 2).map((s) => ({ source: s.source, fn: s.fn, invoker: s.invoker, duration: round(s.duration) })),
  }));
  return {
    loafCount: loaf.length,
    loafTotalMs: round(sum(loaf.map((f) => f.duration))),
    loafMaxMs: round(loaf.length ? Math.max(...loaf.map((f) => f.duration)) : 0),
    loafBlockingMs: round(sum(loaf.map((f) => f.blockingDuration || 0))),
    longtaskCount: longtask.length,
    longtaskTotalMs: round(sum(longtask.map((t) => t.duration))),
    longtaskMaxMs: round(longtask.length ? Math.max(...longtask.map((t) => t.duration)) : 0),
    topLoaf: top,
  };
}

const COMPILER_WASM = /typst_ts_web_compiler_bg[^/]*\.wasm/;
const RENDERER_WASM = /typst_ts_renderer_bg[^/]*\.wasm/;

/** Shape resource timing entries and classify them (cdn vs same-origin, kind). */
export function shapeResources(list = [], host) {
  return list.map((r) => {
    let h = null;
    let path = r.name;
    try { const u = new URL(r.name); h = u.host; path = u.pathname; } catch { /* keep */ }
    const sameOrigin = h === host;
    let kind = "other";
    if (COMPILER_WASM.test(path)) kind = "compiler-wasm";
    else if (RENDERER_WASM.test(path)) kind = "renderer-wasm";
    else if (/\/fonts?\//.test(path) || /\.(ttf|otf|woff2?)$/.test(path)) kind = "font";
    else if (/files-all$/.test(path)) kind = "files-all";
    else if (/^\/api\//.test(path)) kind = "api";
    else if (/\.(js|mjs)$/.test(path)) kind = "script";
    else if (/\.css$/.test(path)) kind = "style";
    else if (/\.wasm$/.test(path)) kind = "wasm";
    return {
      url: sameOrigin ? path : `${h}${path}`,
      host: h,
      origin: sameOrigin ? "same-origin" : "cdn",
      kind,
      initiatorType: r.initiatorType,
      startTime: round(r.startTime),
      requestStart: round(r.requestStart),
      responseStart: round(r.responseStart),
      responseEnd: round(r.responseEnd),
      durationMs: round((r.responseEnd || 0) - (r.startTime || 0)),
      transferSize: r.transferSize ?? null,
      encodedBodySize: r.encodedBodySize ?? null,
      decodedBodySize: r.decodedBodySize ?? null,
      cached: r.transferSize === 0 && (r.decodedBodySize > 0 || r.encodedBodySize > 0),
      protocol: r.nextHopProtocol ?? null,
      where: r.where,
    };
  });
}

export function resourceTotals(resources) {
  const by = (pred) => {
    const xs = resources.filter(pred);
    return { count: xs.length, transferBytes: sum(xs.map((r) => r.transferSize || 0)), decodedBytes: sum(xs.map((r) => r.decodedBodySize || 0)), cached: xs.filter((r) => r.cached).length };
  };
  return { cdn: by((r) => r.origin === "cdn"), sameOrigin: by((r) => r.origin === "same-origin"), all: by(() => true) };
}

/** Phases of the load stacked bar, in critical-path order. */
export const LOAD_PHASES = [
  "appBoot", "projectAndFile", "toCompileStart", "workerQueue", "compilerInit", "fontsDefault", "fontsBundled",
  "filesFetch", "vfsAdd", "reset", "addSource", "compile", "transfer", "typingWait", "rendererInit",
  "pagesInfo", "commitGap", "raf", "renderPage", "other",
];

/**
 * Load breakdown. `attached` is the tp:page-attached entry of page 0 that ended the load.
 * All times are page-relative ms (navigation start = 0).
 */
export function loadBreakdown(entries, attached, { resources = [], workerResources = [] } = {}) {
  const artifactId = attached?.detail?.artifactId ?? null;
  const commit = firstNamed(entries, "tp:artifact-commit", (e) => e.detail?.artifactId === artifactId);
  const seq = seqOf(commit);
  const bySeq = (name) => firstNamed(entries, name, (e) => seqOf(e) === seq);
  const first = (name) => firstNamed(entries, name);

  const projectLoad = first("tp:project-load");
  const openFile = first("tp:open-file");
  const compileStart = bySeq("tp:compile-start");
  const queue = bySeq("tp:worker:queue");
  const init = first("tp:worker:init");
  const fontsDefault = first("tp:worker:fonts-default");
  const fontsBundled = first("tp:worker:fonts-bundled");
  const mount = first("tp:worker:mount");
  const filesFetch = first("tp:worker:files-fetch");
  const vfsAdd = first("tp:worker:vfs-add");
  const reset = bySeq("tp:worker:reset");
  const addSource = bySeq("tp:worker:add-source");
  const compile = bySeq("tp:worker:compile");
  const transfer = bySeq("tp:transfer");
  const roundtrip = bySeq("tp:compile-roundtrip");
  const typingWait = bySeq("tp:typing-wait");
  const rendererInit = first("tp:renderer-init");
  const pagesInfo = firstNamed(entries, "tp:pages-info", (e) => e.detail?.artifactId === artifactId || seqOf(e) === seq);
  const raf = firstNamed(entries, "tp:render-raf", (e) => e.detail?.artifactId === artifactId && e.detail?.page === 0);
  const renderPage = firstNamed(entries, "tp:render-page", (e) => e.detail?.artifactId === artifactId && e.detail?.page === 0);
  const ySync = firstNamed(entries, "tp:yjs-sync", (e) => e.detail?.first);
  const yFirst = first("tp:yjs-first-sync");
  const compileErr = first("tp:compile-error");

  const compilerWasm = [...workerResources, ...resources].find((r) => r.kind === "compiler-wasm") ?? null;
  const rendererWasm = resources.find((r) => r.kind === "renderer-wasm") ?? null;

  const ttfp = attached ? attached.startTime : null;
  const initOther = init ? Math.max(0, init.duration - (dur(fontsDefault) || 0) - (dur(fontsBundled) || 0)) : null;

  // Stacked-bar segments (durations), "other" = whatever the named phases leave unexplained.
  const appBoot = projectLoad ? projectLoad.startTime : null;
  const pfEnd = openFile ? end(openFile) : end(projectLoad);
  const projectAndFile = projectLoad && compileStart ? Math.max(0, Math.min(compileStart.startTime, pfEnd ?? Infinity) - projectLoad.startTime) : dur(projectLoad);
  const toCompileStart = compileStart && projectLoad ? Math.max(0, compileStart.startTime - projectLoad.startTime - (projectAndFile || 0)) : null;
  const commitGap = commit && raf ? Math.max(0, raf.startTime - commit.startTime) : null;
  const seg = {
    appBoot, projectAndFile, toCompileStart,
    workerQueue: dur(queue), compilerInit: initOther, fontsDefault: dur(fontsDefault), fontsBundled: dur(fontsBundled),
    filesFetch: dur(filesFetch), vfsAdd: dur(vfsAdd), reset: dur(reset), addSource: dur(addSource), compile: dur(compile),
    transfer: dur(transfer), typingWait: dur(typingWait), rendererInit: dur(rendererInit), pagesInfo: dur(pagesInfo),
    commitGap, raf: dur(raf), renderPage: dur(renderPage),
  };
  const named = sum(Object.values(seg).map((v) => v || 0));
  seg.other = ttfp != null ? Math.max(0, ttfp - named) : null;
  for (const k of Object.keys(seg)) seg[k] = round(seg[k]);

  const compilesBefore = entries.filter((e) => e.name === "tp:compile-start" && (ttfp == null || e.startTime <= ttfp)).length;

  return {
    timeToFirstPageMs: round(ttfp),
    artifactId,
    seq,
    artifactBytes: commit?.detail?.artifactBytes ?? compile?.detail?.artifactBytes ?? null,
    pageCount: commit?.detail?.pageCount ?? pagesInfo?.detail?.pageCount ?? null,
    compileSuccess: compile?.detail?.success ?? null,
    diagnostics: compile?.detail?.diagnostics ?? null,
    compilesBeforeFirstPage: compilesBefore,
    phases: seg,
    // Absolute positions (page-relative ms) of the main milestones, for cross-checking.
    milestones: {
      projectLoadStart: round(projectLoad?.startTime), projectLoadEnd: round(end(projectLoad)), openFileEnd: round(end(openFile)),
      compileScheduled: round(firstNamed(entries, "tp:compile-scheduled")?.startTime), compileStart: round(compileStart?.startTime),
      workerCompileEnd: round(end(compile)), replyAt: round(end(transfer)), commit: round(commit?.startTime), firstPageAttached: round(ttfp),
    },
    detail: {
      projectLoadMs: round(dur(projectLoad)), openFileMs: round(dur(openFile)), openFileBytes: openFile?.detail?.bytes ?? null,
      roundtripMs: round(dur(roundtrip)), initMs: round(dur(init)), mountMs: round(dur(mount)),
      mountFiles: mount?.detail?.files ?? null, mountTextBytes: mount?.detail?.textBytes ?? null, mountBinaryBytes: mount?.detail?.binaryBytes ?? null,
      debounceMs: round(compileStart && firstNamed(entries, "tp:compile-scheduled") ? compileStart.startTime - lastNamed(entries, "tp:compile-scheduled", (e) => e.startTime <= compileStart.startTime).startTime : null),
      compilerWasm: compilerWasm ? { durationMs: compilerWasm.durationMs, transferSize: compilerWasm.transferSize, decodedBodySize: compilerWasm.decodedBodySize, cached: compilerWasm.cached, protocol: compilerWasm.protocol } : null,
      rendererWasm: rendererWasm ? { durationMs: rendererWasm.durationMs, transferSize: rendererWasm.transferSize, decodedBodySize: rendererWasm.decodedBodySize, cached: rendererWasm.cached, protocol: rendererWasm.protocol } : null,
      yjsFirstSyncMs: round(dur(yFirst)), yjsFirstSyncBytes: ySync?.detail?.bytes ?? null, yjsSyncHandleMs: round(dur(ySync)),
    },
    compileError: compileErr ? { seq: seqOf(compileErr), message: String(compileErr.detail?.message ?? "").slice(0, 500), at: round(compileErr.startTime) } : null,
  };
}

/**
 * The chain of an edit that ended in `attached` (tp:page-attached with a new artifactId),
 * started by the keydown at `keyT` (page-relative ms).
 */
export function editChain(entries, attached, keyT) {
  const artifactId = attached.detail?.artifactId;
  const page = attached.detail?.page;
  const commit = firstNamed(entries, "tp:artifact-commit", (e) => e.detail?.artifactId === artifactId);
  const seq = seqOf(commit);
  const bySeq = (name) => firstNamed(entries, name, (e) => seqOf(e) === seq);
  const compileStart = bySeq("tp:compile-start");
  const raf = lastNamed(entries, "tp:render-raf", (e) => e.detail?.artifactId === artifactId && e.detail?.page === page && e.startTime <= attached.startTime);
  const renderPage = lastNamed(entries, "tp:render-page", (e) => e.detail?.artifactId === artifactId && e.detail?.page === page && e.startTime <= attached.startTime);
  const batch = firstNamed(entries, "tp:render-batch", (e) => e.detail?.artifactId === artifactId);
  const inWindow = (e) => e.startTime >= keyT && e.startTime <= attached.startTime;
  return {
    latencyMs: round(attached.startTime - keyT),
    page,
    artifactId,
    seq,
    keyToCompileStartMs: round(compileStart ? compileStart.startTime - keyT : null),
    workerQueueMs: round(dur(bySeq("tp:worker:queue"))),
    workerAddSourceMs: round(dur(bySeq("tp:worker:add-source"))),
    workerResetMs: round(dur(bySeq("tp:worker:reset"))),
    workerMountMs: round(dur(bySeq("tp:worker:mount"))),
    workerCompileMs: round(dur(bySeq("tp:worker:compile"))),
    transferMs: round(dur(bySeq("tp:transfer"))),
    roundtripMs: round(dur(bySeq("tp:compile-roundtrip"))),
    typingWaitMs: round(dur(bySeq("tp:typing-wait"))) ?? 0,
    pagesInfoMs: round(dur(firstNamed(entries, "tp:pages-info", (e) => seqOf(e) === seq || e.detail?.artifactId === artifactId))),
    commitGapMs: round(commit && raf ? raf.startTime - commit.startTime : null),
    rafMs: round(dur(raf)),
    renderPageMs: round(dur(renderPage)),
    renderOrder: batch?.detail?.pages ? batch.detail.pages.indexOf(page) : null,
    artifactBytes: commit?.detail?.artifactBytes ?? null,
    compilesStarted: entries.filter((e) => e.name === "tp:compile-start" && inWindow(e)).length,
    staleSkips: entries.filter((e) => e.name === "tp:stale-skip" && inWindow(e)).length,
    deferred: entries.filter((e) => e.name === "tp:compile-deferred" && inWindow(e)).length,
  };
}

/** Event Timing entries belonging to the input at `t` (startTime == event timeStamp). */
export function eventsAt(events, t, names, tolMs = 1.5) {
  return events.filter((e) => Math.abs(e.startTime - t) <= tolMs && (!names || names.includes(e.name)));
}

/**
 * Per-page blank time while scrolling.
 * visibility: [{page, t, vis}] (IntersectionObserver), attaches/clears: tp entries,
 * drawnAtStart: boolean[] (canvas present when observation started), [t0, t1] window.
 */
export function blankTimes({ visibility, attaches, clears, drawnAtStart, t0, t1 }) {
  const events = [];
  for (const v of visibility) events.push({ t: Math.max(v.t, t0), page: v.page, kind: v.vis ? "enter" : "leave" });
  for (const a of attaches) if (a.startTime >= t0 && a.startTime <= t1) events.push({ t: a.startTime, page: a.detail?.page, kind: "draw" });
  for (const c of clears) if (c.startTime >= t0 && c.startTime <= t1) events.push({ t: c.startTime, page: c.detail?.page, kind: "clear" });
  events.sort((a, b) => a.t - b.t);
  const st = new Map(); // page -> {visible, drawn, since, blank, visibleMs, drawnWhileVisible, intervals}
  const get = (p) => {
    if (!st.has(p)) st.set(p, { visible: false, drawn: !!drawnAtStart?.[p], since: t0, blank: 0, visibleMs: 0, everDrawnVisible: false, visits: 0 });
    return st.get(p);
  };
  const advance = (s, t) => {
    if (s.visible) {
      s.visibleMs += t - s.since;
      if (!s.drawn) s.blank += t - s.since;
      else s.everDrawnVisible = true;
    }
    s.since = t;
  };
  for (const e of events) {
    if (e.page == null) continue;
    const s = get(e.page);
    advance(s, e.t);
    if (e.kind === "enter") { if (!s.visible) s.visits++; s.visible = true; }
    else if (e.kind === "leave") s.visible = false;
    else if (e.kind === "draw") { s.drawn = true; if (s.visible) s.everDrawnVisible = true; }
    else if (e.kind === "clear") s.drawn = false;
  }
  for (const s of st.values()) advance(s, t1);
  const pages = [...st.entries()].filter(([, s]) => s.visits > 0 || s.visibleMs > 0).map(([page, s]) => ({
    page, blankMs: round(s.blank), visibleMs: round(s.visibleMs), neverDrawn: !s.everDrawnVisible && s.visibleMs > 0,
  }));
  const blank = pages.map((p) => p.blankMs);
  const totalVisible = sum(pages.map((p) => p.visibleMs));
  return {
    pagesVisited: pages.length,
    neverDrawn: pages.filter((p) => p.neverDrawn).length,
    blankPerPage: stats(blank),
    blankTotalMs: round(sum(blank)),
    blankFraction: totalVisible > 0 ? round(sum(blank) / totalVisible, 3) : null,
    pages,
  };
}

/** rAF frame-interval summary from a list of frame timestamps. */
export function frameStats(times) {
  const iv = [];
  for (let i = 1; i < times.length; i++) iv.push(times[i] - times[i - 1]);
  const frame = 1000 / 60;
  return {
    frames: times.length,
    intervalP50: round(percentile(iv, 0.5)),
    intervalP95: round(percentile(iv, 0.95)),
    intervalMax: round(iv.length ? Math.max(...iv) : null),
    over50ms: iv.filter((x) => x > 50).length,
    over100ms: iv.filter((x) => x > 100).length,
    droppedFrames: Math.round(sum(iv.map((x) => Math.max(0, Math.round(x / frame) - 1)))),
  };
}
