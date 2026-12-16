// Code that runs inside the page. Every exported function is serialised by
// Playwright (Function.prototype.toString), so each must be self-contained.

/**
 * Init script (runs before any app code in every document): turns the app's perf
 * flag and live compile mode on, mirrors `tp:` marks/measures into window.__tpLog
 * (creation order, with an index), and buffers LoAF / long tasks / Event Timing /
 * paint entries, keydown and pointer timestamps, and the first preview canvas.
 */
export function initScript() {
  if (window.__tpObs) return;
  try {
    localStorage.setItem("typst-perf", "1");
    localStorage.setItem("typst-compile-mode", "live");
  } catch { /* storage unavailable */ }
  try { performance.setResourceTimingBufferSize(20000); } catch { /* ignore */ }

  const obs = { loaf: [], longtask: [], event: [], paint: [], errors: [], keys: [], clicks: [], firstCanvasAt: null, lastTpAt: 0 };
  const tp = [];
  window.__tpObs = obs;
  window.__tpLog = tp;

  const safe = (v) => {
    if (v == null) return v ?? null;
    try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
  };
  const label = (t) => {
    if (!t || !t.tagName) return null;
    const a = t.getAttribute && (t.getAttribute("aria-label") || t.getAttribute("data-tp-page"));
    return t.tagName.toLowerCase() + (t.classList && t.classList.contains("cm-content") ? ".cm-content" : "") + (a ? `[${a}]` : "");
  };
  const shortUrl = (u) => {
    if (!u) return u;
    try { const x = new URL(u); return (x.host === location.host ? "" : x.host) + x.pathname.slice(-80); } catch { return String(u).slice(-80); }
  };

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.name.startsWith("tp:")) continue;
        tp.push({ i: tp.length, name: e.name, type: e.entryType, startTime: e.startTime, duration: e.duration, detail: safe(e.detail) });
      }
      obs.lastTpAt = performance.now();
    }).observe({ entryTypes: ["mark", "measure"] });
  } catch (err) { obs.errors.push("user-timing: " + err); }

  const add = (type, opts, fn) => {
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          try { fn(e); } catch (err) { if (obs.errors.length < 50) obs.errors.push(type + ": " + err); }
        }
      }).observe({ type, buffered: true, ...opts });
    } catch (err) { obs.errors.push(type + ": " + err); }
  };
  add("long-animation-frame", {}, (e) => {
    if (obs.loaf.length > 20000) return;
    const scripts = [...(e.scripts || [])].sort((a, b) => b.duration - a.duration).slice(0, 4).map((s) => ({
      invoker: String(s.invoker || "").slice(0, 120),
      invokerType: s.invokerType,
      source: shortUrl(s.sourceURL),
      fn: s.sourceFunctionName || null,
      duration: s.duration,
      forcedStyleAndLayout: s.forcedStyleAndLayoutDuration,
      pause: s.pauseDuration,
    }));
    obs.loaf.push({
      startTime: e.startTime, duration: e.duration, blockingDuration: e.blockingDuration,
      renderStart: e.renderStart, styleAndLayoutStart: e.styleAndLayoutStart,
      firstUIEventTimestamp: e.firstUIEventTimestamp, scripts,
    });
  });
  add("longtask", {}, (e) => { if (obs.longtask.length < 20000) obs.longtask.push({ startTime: e.startTime, duration: e.duration }); });
  add("event", { durationThreshold: 16 }, (e) => {
    if (obs.event.length > 20000) return;
    obs.event.push({
      name: e.name, startTime: e.startTime, duration: e.duration,
      processingStart: e.processingStart, processingEnd: e.processingEnd,
      interactionId: e.interactionId || 0, target: label(e.target),
    });
  });
  add("paint", {}, (e) => obs.paint.push({ name: e.name, startTime: e.startTime }));

  addEventListener("keydown", (e) => { obs.keys.push({ key: e.key, t: e.timeStamp, now: performance.now() }); }, { capture: true });
  for (const type of ["pointerdown", "click"]) {
    addEventListener(type, (e) => { obs.clicks.push({ type, t: e.timeStamp, target: label(e.target) }); }, { capture: true });
  }

  // First canvas in the preview (works without the app's perf instrumentation too).
  try {
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          const c = n.tagName === "CANVAS" ? n : n.querySelector && n.querySelector("canvas");
          if (c && c.closest && c.closest('section[aria-label="Preview"]')) {
            obs.firstCanvasAt = performance.now();
            mo.disconnect();
            return;
          }
        }
      }
    });
    mo.observe(document, { childList: true, subtree: true });
  } catch (err) { obs.errors.push("mutation: " + err); }
}

/**
 * Test a tp: log entry against a plain-data matcher:
 * { name, detail: {k: v}, minStart, artifactIdGt, artifactIdNot }. Also used in-page
 * (inlined into waitForTp's polling function, which receives the same matcher data).
 */
export function matchEntry(e, m) {
  if (m.name && e.name !== m.name) return false;
  if (m.minStart != null && e.startTime + (e.duration || 0) < m.minStart) return false;
  const d = e.detail || {};
  if (m.detail) for (const k of Object.keys(m.detail)) if (d[k] !== m.detail[k]) return false;
  if (m.artifactIdGt != null && !(typeof d.artifactId === "number" && d.artifactId > m.artifactIdGt)) return false;
  return true;
}

/** Poll function for page.waitForFunction: first entry at index >= from matching any matcher. */
export function findTpEntry({ from, matchers }) {
  const log = window.__tpLog || [];
  for (let i = from; i < log.length; i++) {
    const e = log[i];
    for (const m of matchers) {
      if (m.name && e.name !== m.name) continue;
      if (m.minStart != null && e.startTime + (e.duration || 0) < m.minStart) continue;
      const d = e.detail || {};
      let ok = true;
      if (m.detail) for (const k of Object.keys(m.detail)) if (d[k] !== m.detail[k]) { ok = false; break; }
      if (!ok) continue;
      if (m.artifactIdGt != null && !(typeof d.artifactId === "number" && d.artifactId > m.artifactIdGt)) continue;
      return e;
    }
  }
  return false;
}

/** Current app state: probe state when available, plus fallbacks from the tp log and the DOM. */
export function pageState() {
  const log = window.__tpLog || [];
  let probe = null;
  try { probe = window.__tpProbe ? window.__tpProbe.state() : null; } catch { probe = null; }
  let activePage = probe ? probe.activePage : null;
  let artifactId = probe ? probe.artifactId : null;
  if (activePage == null) {
    for (let i = log.length - 1; i >= 0; i--) if (log[i].name === "tp:active-page") { activePage = log[i].detail?.page ?? null; break; }
  }
  if (artifactId == null) {
    for (let i = log.length - 1; i >= 0; i--) if (log[i].name === "tp:artifact-commit") { artifactId = log[i].detail?.artifactId ?? null; break; }
  }
  return {
    now: performance.now(),
    logLength: log.length,
    lastTpAt: window.__tpObs ? window.__tpObs.lastTpAt : 0,
    probe: !!window.__tpProbe,
    artifactId,
    activePage: activePage ?? 0,
    pageCount: probe ? probe.pageCount : null,
    artifactBytes: probe ? probe.artifactBytes : null,
    keys: window.__tpObs ? window.__tpObs.keys.length : 0,
    clicks: window.__tpObs ? window.__tpObs.clicks.length : 0,
  };
}

/** The preview's scroll container and its page divs (data-tp-page, or a DOM fallback). */
export function previewGeometry() {
  const section = document.querySelector('section[aria-label="Preview"]');
  const scroller = section && (section.querySelector(':scope > div[tabindex="0"]') || section.querySelector("div.overflow-auto"));
  if (!scroller) return null;
  let pages = [...scroller.querySelectorAll("[data-tp-page]")];
  const tagged = pages.length > 0;
  if (!tagged) {
    const inner = scroller.firstElementChild;
    pages = inner ? [...inner.children].map((w) => w.firstElementChild).filter(Boolean) : [];
  }
  const sr = scroller.getBoundingClientRect();
  const tops = pages.map((p) => p.getBoundingClientRect().top - sr.top + scroller.scrollTop);
  return {
    tagged,
    pageCount: pages.length,
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    rect: { x: sr.x, y: sr.y, width: sr.width, height: sr.height },
    tops,
    drawn: pages.map((p) => !!p.querySelector("canvas")),
  };
}
