// Node-side helpers to talk to the instrumented page.
import { findTpEntry, pageState, previewGeometry } from "./inpage.mjs";
import { sleep } from "./util.mjs";

/** Wait for the first tp: entry at index >= from matching any matcher; resolves the entry or throws on timeout. */
export async function waitForTp(page, from, matchers, timeoutMs) {
  const handle = await page.waitForFunction(findTpEntry, { from, matchers }, { polling: 50, timeout: timeoutMs });
  const value = await handle.jsonValue();
  await handle.dispose();
  return value;
}

export const state = (page) => page.evaluate(pageState);
export const geometry = (page) => page.evaluate(previewGeometry);

/** tp: entries with index >= from. */
export function tpSince(page, from = 0) {
  return page.evaluate((f) => (window.__tpLog || []).slice(f), from);
}

/** Observer buffers (LoAF, long tasks, events, ...) with startTime in [t0, t1]. */
export function obsBetween(page, t0, t1 = Infinity) {
  return page.evaluate(({ t0, t1 }) => {
    const o = window.__tpObs;
    if (!o) return null;
    const inW = (e) => e.startTime + (e.duration || 0) >= t0 && e.startTime <= t1;
    return {
      loaf: o.loaf.filter(inW),
      longtask: o.longtask.filter(inW),
      event: o.event.filter(inW),
      keys: o.keys.filter((k) => k.t >= t0 && k.t <= t1),
      clicks: o.clicks.filter((k) => k.t >= t0 && k.t <= t1),
    };
  }, { t0, t1: Number.isFinite(t1) ? t1 : 1e15 });
}

/**
 * Wait until no tp: entry has arrived for `quietMs` (and at least `minMs` passed).
 * Gives up after `maxMs` and reports it rather than throwing.
 */
export async function waitQuiet(page, { quietMs = 2000, minMs = 0, maxMs = 60_000 } = {}) {
  const t0 = Date.now();
  let last = await state(page);
  let lastChange = Date.now();
  for (;;) {
    await sleep(200);
    const s = await state(page);
    if (s.logLength !== last.logLength) { last = s; lastChange = Date.now(); }
    const elapsed = Date.now() - t0;
    if (Date.now() - lastChange >= quietMs && elapsed >= minMs) return { waitedMs: elapsed, quiet: true };
    if (elapsed >= maxMs) return { waitedMs: elapsed, quiet: false };
  }
}

/** Page-relative now (ms since the page's time origin). */
export const pageNow = (page) => page.evaluate(() => performance.now());

/** Epoch ms of the page's time origin (to align with server-log timestamps). */
export const timeOrigin = (page) => page.evaluate(() => performance.timeOrigin);

/** Set the preview scroller's scrollTop; returns the page-relative time just before setting it. */
export function setPreviewScroll(page, top) {
  return page.evaluate((top) => {
    const section = document.querySelector('section[aria-label="Preview"]');
    const scroller = section && (section.querySelector(':scope > div[tabindex="0"]') || section.querySelector("div.overflow-auto"));
    if (!scroller) return null;
    const t = performance.now();
    scroller.scrollTop = top;
    return { t, scrollTop: scroller.scrollTop };
  }, top);
}

/** Scroll the preview so page `index` sits at the top. Returns {t, scrollTop} or null. */
export async function scrollPreviewToPage(page, index) {
  const g = await geometry(page);
  if (!g || index >= g.tops.length) return null;
  return setPreviewScroll(page, Math.max(0, g.tops[index] - 8));
}

/** Put the CodeMirror caret at the end of 1-based `line` and focus the editor. */
export function placeCaret(page, line) {
  return page.evaluate((line) => {
    const el = document.querySelector(".cm-content");
    if (!el) return { ok: false, reason: "no .cm-content" };
    const tile = el.cmView || el.cmTile;
    const view = (tile && (tile.view || (tile.root && tile.root.view))) || null;
    if (!view) return { ok: false, reason: "no EditorView on .cm-content" };
    const n = Math.max(1, Math.min(line, view.state.doc.lines));
    const l = view.state.doc.line(n);
    view.dispatch({ selection: { anchor: l.to }, scrollIntoView: true });
    view.focus();
    return { ok: true, line: n, pos: l.to, lines: view.state.doc.lines, tail: l.text.slice(-30), focused: document.activeElement === el };
  }, line);
}

/** Text of the given 1-based line (for verifying edits); null when the view is unreachable. */
export function lineText(page, line) {
  return page.evaluate((line) => {
    const el = document.querySelector(".cm-content");
    const tile = el && (el.cmView || el.cmTile);
    const view = tile && (tile.view || (tile.root && tile.root.view));
    if (!view) return null;
    return view.state.doc.line(Math.min(line, view.state.doc.lines)).text;
  }, line);
}
