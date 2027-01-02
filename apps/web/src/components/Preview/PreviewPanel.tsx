import { useRef, useState, useCallback, useEffect, useLayoutEffect, useMemo, memo, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";
import { perf } from "@/lib/perf";
import type { RenderDoc } from "@/lib/render-doc";
import { shouldAttach, staleToClear } from "@/lib/page-cache";
import { clientToPagePoint, heightOf, pagePointToContent, placeAt, type PagePoint } from "./previewPoint";
import {
  BASE_PIXEL_PER_PT,
  SETTLE_MS,
  canvasSize,
  containsWindow,
  desiredScale,
  deviceLimits,
  displayScale,
  keepPages,
  mainPage,
  needsOverlay,
  overlayWindow,
  pageScale,
  renderScale,
  sharpPages,
  sharpPagesMode,
  type CanvasWindow,
} from "./renderScale";
import { windowedContext } from "./windowedContext";
import { JumpMarker } from "./JumpMarker";
import { createHoverController } from "./hoverController";
import { HoverHighlight } from "./HoverHighlight";
import type { TextBox } from "@/lib/jump";
import { Button } from "@/components/ui/Button";
import { PresentView } from "./PresentView";
import { ZoomMenu } from "./ZoomMenu";
import { centringInset, clampZoom, fitZoom, gestureZoom, pointToKeep, scrollToKeep, stepZoomPreset, wheelDeltaPixels, wheelZoomFactor, type KeptPoint, type ZoomFit } from "./zoom";

const STILL_LOADING = "The preview is still loading. Trying again…";

interface PreviewPanelProps {
  view: RefObject<PreviewView>;
  error: string | null;
  compiling: boolean;
  /** Something the preview needs could not be loaded; it is tried again by itself. */
  retrying: boolean;
  /** Given while the preview waits to be asked for, after a compile that ended the tab. */
  onCompile?: () => void;
  pages: PageInfo[];
  doc: RenderDoc | null;
  /** A plain click on a page (Typst pt from the page's top-left). */
  onPageClick?: (p: PagePoint, pointerType: string, artifactId: number) => void;
  /** Scroll this point (Typst pt on a page) into view and mark it; a new seq reveals again. */
  reveal?: { page: number; x: number; y: number; seq: number } | null;
  /** Hit-test the text item under a page point; undefined turns hover highlighting off. */
  textAt?: (page: number, x: number, y: number, artifactId: number) => Promise<TextBox | null>;
  /** Move the preview to a window of its own; no button without it. */
  onPopOut?: () => void;
}

const PAGE_GAP = 16;

// localStorage["typst-sharp-pages"] ("visible" or "main"), read once on load, lets
// the owner flip which pages are sharp without a redeploy.
const SHARP_MODE = (() => {
  try {
    return sharpPagesMode(localStorage.getItem("typst-sharp-pages"));
  } catch {
    return sharpPagesMode(null);
  }
})();

// navigator.deviceMemory (Chromium only), read once on load: low-memory devices
// keep fewer pages and cap the sharp scale. Unknown means the defaults.
const DEVICE = deviceLimits((navigator as Navigator & { deviceMemory?: number }).deviceMemory);
const PADDING = 24;

const zoomButton =
  "inline-flex h-7 min-w-7 items-center justify-center rounded-[calc(var(--radius-control)-2px)] px-1.5 hover:bg-ink/[.06] pointer-coarse:h-11 pointer-coarse:min-w-11";

/** A page canvas on screen. */
interface DrawnPage {
  artifactId: number;
  /** The page's canvas size at base scale: the size key staleToClear compares. */
  width: number;
  height: number;
  /** Pt width of the page the canvas shows. */
  ptWidth: number;
  /** Scale the canvas was drawn at (canvas px per pt). */
  ppp: number;
  canvas: HTMLCanvasElement;
}

/** A sharper canvas over the part of a visible page in view (when the whole page would be too big at that scale). */
interface PageOverlay {
  artifactId: number;
  ppp: number;
  /** The window drawn, in canvas px at ppp. */
  win: CanvasWindow;
  ptWidth: number;
  canvas: HTMLCanvasElement;
  wrapper: HTMLDivElement;
}

/** Gives a canvas's memory back now instead of at the next garbage collection. */
function freeCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** The window an element is in: the preview can be in one of its own, whose frames keep coming when the main one is covered. */
const windowOf = (el: Element | null): Window & typeof globalThis => el?.ownerDocument.defaultView ?? window;

/** Calls `onScroll` (which must be stable, or it is attached again) on every scroll of the element. */
function useScrollListener(ref: RefObject<HTMLElement | null>, onScroll: () => void): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [ref, onScroll]);
}

/** Safari's non-standard pinch event (gesturestart / gesturechange / gestureend). */
interface SafariGestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

/** What the preview shows, kept while it moves to a window of its own and back. */
export interface PreviewView {
  zoom: number;
  /** The place at the top of the view, and how far to the right it is, as a part of the width. */
  at?: { page: number; part: number; left: number };
  /** The last jump shown. */
  revealed?: number;
}

export const PreviewPanel = memo(function PreviewPanel({
  view: shown,
  error,
  compiling,
  retrying,
  onCompile,
  pages,
  doc,
  onPageClick,
  reveal,
  textAt,
  onPopOut,
}: PreviewPanelProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(() => shown.current.zoom);
  // Zoom, scroll and panel resizes unsettle the view; SETTLE_MS after the last
  // one it settles, and visible pages redraw at their scale. `settled.zoom` is
  // the zoom it last settled at.
  const settledRef = useRef(true);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [settled, setSettled] = useState({ zoom, tick: 0 });
  const unsettle = useCallback(() => {
    settledRef.current = false;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settledRef.current = true;
      setSettled((s) => ({ zoom: zoomRef.current, tick: s.tick + 1 }));
    }, SETTLE_MS);
  }, []);
  const downRef = useRef<{ x: number; y: number; pointerType: string } | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [activePageIndex, setActivePageIndex] = useState(0);
  // Latest width, read when a draw attaches (the width may change while it renders).
  const containerWidthRef = useRef(0);
  containerWidthRef.current = containerWidth;

  // Refs to page container divs
  const pageRefsMap = useRef<Map<number, HTMLDivElement>>(new Map());
  // The jump marker is a plain DOM node in a page div (releasing a page wipes the div, so it is re-appended).
  const [marker] = useState(() => new JumpMarker());
  useEffect(() => () => marker.drop(), [marker]);

  // Hover highlight: one controller and one node per panel.
  const textAtRef = useRef(textAt);
  textAtRef.current = textAt;
  const [highlight] = useState(() => new HoverHighlight());
  const [hover] = useState(() =>
    createHoverController({
      hitTest: (page, x, y) =>
        textAtRef.current?.(page, x, y, drawnRef.current.get(page)?.artifactId ?? -1) ?? Promise.resolve(null),
      onChange: (hit) => {
        const host = hit ? pageRefsMap.current.get(hit.page) : undefined;
        if (hit && host) highlight.show(hit, host);
        else highlight.clear();
      },
    }),
  );
  useEffect(
    () => () => {
      hover.clear();
      highlight.clear();
    },
    [hover, highlight],
  );

  useEffect(() => {
    hover.clear();
  }, [hover, pages, zoom]);
  useEffect(() => {
    if (!textAt) hover.clear();
  }, [hover, textAt]);

  useScrollListener(scrollRef, hover.clear);
  useScrollListener(scrollRef, unsettle);
  useEffect(() => () => clearTimeout(settleTimerRef.current), []);

  // Track container width
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // One of the main window's would wait for that window to be drawn.
    const observer = new (windowOf(el).ResizeObserver)((entries) => {
      for (const entry of entries) {
        setContainerWidth(Math.max(0, entry.contentRect.width - PADDING * 2));
      }
      unsettle();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [unsettle]);

  // Page layout (cumulative heights for scroll positioning)
  const pageLayout = useMemo(() => {
    const layout: { top: number; height: number }[] = [];
    let cumTop = PADDING;
    for (const page of pages) {
      const w = containerWidth > 0 ? containerWidth : page.width * BASE_PIXEL_PER_PT;
      const h = page.height * (w / page.width);
      layout.push({ top: cumTop, height: h });
      cumTop += h + PAGE_GAP;
    }
    return layout;
  }, [pages, containerWidth]);

  const totalHeight = useMemo(() => {
    if (pageLayout.length === 0) return 0;
    const last = pageLayout[pageLayout.length - 1];
    return last.top + last.height + PADDING;
  }, [pageLayout]);

  const layoutRef = useRef(pageLayout);
  layoutRef.current = pageLayout;
  const keepView = useCallback(() => {
    const el = scrollRef.current;
    const z = zoomRef.current;
    if (!el || !layoutRef.current.length || containerWidthRef.current <= 0) return;
    const place = placeAt(layoutRef.current, el.scrollTop / z + PADDING);
    Object.assign(shown.current, { zoom: z, at: { ...place, left: el.scrollLeft / (el.scrollWidth || 1) } });
  }, [shown]);
  useScrollListener(scrollRef, keepView);
  // Another width moves every page: the view stays where it was in the document.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const { at } = shown.current;
    if (!el || !at || !layoutRef.current.length || containerWidth <= 0) return;
    el.scrollTop = (heightOf(layoutRef.current, at) - PADDING) * zoomRef.current;
    el.scrollLeft = at.left * el.scrollWidth;
  }, [containerWidth, shown]);

  // Find active page from scroll position
  // pageLayout values are in unzoomed coordinates; scrollTop is in zoomed
  // screen pixels (CSS zoom on the child affects the scroll container's range).
  // Divide scroll values by zoom to convert to unzoomed content coordinates.
  const updateActivePage = useCallback(() => {
    const el = scrollRef.current;
    if (!el || pageLayout.length === 0) return;
    const z = zoom || 1;
    const center = (el.scrollTop + el.clientHeight / 2) / z;
    let active = 0;
    for (let i = 0; i < pageLayout.length; i++) {
      const { top, height } = pageLayout[i];
      if (center >= top && center < top + height + PAGE_GAP) { active = i; break; }
      if (center < top) { active = Math.max(0, i - 1); break; }
      active = i;
    }
    setActivePageIndex(active);
  }, [pageLayout, zoom]);

  useScrollListener(scrollRef, updateActivePage);
  useEffect(() => { updateActivePage(); }, [updateActivePage]);

  useEffect(() => { perf?.activePage(activePageIndex); }, [activePageIndex]);

  // Visible pages come from an IntersectionObserver on the page divs.
  const visibleRef = useRef<Set<number>>(new Set());
  // Drawn pages: at most the kept ones, plus any still on screen (see trim()).
  const drawnRef = useRef<Map<number, DrawnPage>>(new Map());
  // Pages being drawn right now, with the artifact and scale. Keeps two passes from drawing one page twice.
  const inFlightRef = useRef<Map<number, { artifactId: number; ppp: number }>>(new Map());
  // The newest pass's kept and sharp sets; a cancelled pass's late attach must
  // trim and downscale against these, not its own.
  const keepRef = useRef<Set<number>>(new Set());
  const sharpRef = useRef<Set<number>>(new Set());
  // Overlays on visible pages, by page index.
  const overlayRef = useRef<Map<number, PageOverlay>>(new Map());
  // The doc on screen, so async draws can tell whether theirs is still current.
  const docRef = useRef(doc);
  docRef.current = doc;
  const [visibleVersion, setVisibleVersion] = useState(0);
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const win = windowOf(root);
    let frame = 0;
    const bump = () => {
      if (frame) return;
      frame = win.requestAnimationFrame(() => {
        frame = 0;
        setVisibleVersion((v) => v + 1);
      });
    };
    const observer = new win.IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const idx = Number((entry.target as HTMLElement).dataset.index);
          if (!Number.isFinite(idx)) continue;
          if (entry.isIntersecting) visibleRef.current.add(idx);
          else visibleRef.current.delete(idx);
        }
        bump();
      },
      { root, rootMargin: "0px", threshold: 0 },
    );
    observerRef.current = observer;
    for (const el of pageRefsMap.current.values()) observer.observe(el);
    return () => {
      observer.disconnect();
      observerRef.current = null;
      win.cancelAnimationFrame(frame);
    };
  }, []);

  // Render visible pages, then pages ahead, on the main thread
  useEffect(() => {
    if (!doc || containerWidth <= 0 || pages.length === 0) return;

    let cancelled = false;
    let stopWaiting: (() => void) | null = null;
    const drawn = drawnRef.current;
    const overlays = overlayRef.current;

    // Kept = the visible pages plus off-screen neighbours, KEEP_PAGES in all (more
    // only while more are on screen). Every other drawn page is released.
    const visible = Array.from(visibleRef.current)
      .filter((i) => i >= 0 && i < pages.length)
      .sort((x, y) => x - y);
    const keepList = keepPages(visible, pages.length, activePageIndex, DEVICE.keepPages);
    const keep = new Set(keepList);
    const ahead = visible.length > 0 ? keepList.slice(visible.length) : [];
    const visibleList = visible.length > 0 ? visible : [...keepList].sort((x, y) => x - y);
    const visibleSetNow = new Set(visibleList);

    // The main page covers most of the view; it goes first, and in "main" mode it is the only sharp page.
    const el = scrollRef.current;
    const z = zoomRef.current;
    const view = el ? { left: el.scrollLeft / z, top: el.scrollTop / z, width: el.clientWidth / z, height: el.clientHeight / z } : null;
    const main = mainPage(view ?? { top: 0, height: 0 }, pageLayout, visible, activePageIndex);
    const sharp = sharpPages(SHARP_MODE, visibleList, main);

    const artifactId = doc.artifactId;
    keepRef.current = keep;
    sharpRef.current = sharp;

    // Scales: device px per pt at the zoom drawn for, and at zoom 1. Zooming in
    // waits for the settle; zooming out never draws new pages sharper than needed.
    const dpr = windowOf(scrollRef.current).devicePixelRatio || 1;
    const isSettled = settledRef.current && settled.zoom === zoomRef.current;
    const drawZoom = Math.min(zoomRef.current, settled.zoom);
    // The device cap applies at or below 100%; the overlay above 100% is deliberately uncapped, as it is viewport-sized.
    const sAt = (idx: number) => {
      const s = renderScale(containerWidth, pages[idx].width, drawZoom, dpr);
      return drawZoom <= 1 ? Math.min(s, DEVICE.maxSharpScale) : s;
    };
    const s1At = (idx: number) => Math.min(renderScale(containerWidth, pages[idx].width, 1, dpr), DEVICE.maxSharpScale);
    const target = (idx: number) => pageScale(pages[idx], sAt(idx), s1At(idx));
    // Sharp pages at their target, other visible pages at most base, pages off screen the cheap copy.
    const desired = (idx: number, sharpSet = sharp, shown: Set<number> = visibleSetNow) =>
      desiredScale(target(idx), sharpSet.has(idx) ? "sharp" : shown.has(idx) ? "visible" : "offscreen");
    const widthNow = () => (containerWidthRef.current > 0 ? containerWidthRef.current : containerWidth);

    const removeOverlay = (idx: number) => {
      const ov = overlays.get(idx);
      if (!ov) return;
      freeCanvas(ov.canvas);
      ov.wrapper.remove();
      overlays.delete(idx);
    };

    // Release a page's canvases, then clear its div.
    const releasePage = (idx: number) => {
      removeOverlay(idx);
      const div = pageRefsMap.current.get(idx);
      if (div) {
        div.querySelectorAll("canvas").forEach(freeCanvas);
        if (perf && div.firstChild) perf.mark("tp:page-cleared", { page: idx });
        div.innerHTML = "";
        marker.ensureLast();
      }
      drawn.delete(idx);
    };

    // Release every drawn page outside the newest kept set, unless it is on screen right now.
    const trim = () => {
      for (const idx of Array.from(drawn.keys())) {
        if (!keepRef.current.has(idx) && !visibleRef.current.has(idx)) releasePage(idx);
      }
    };

    // Bring a drawn page down to `ppp` by downscaling its canvas in place (no redraw).
    const downscaleTo = (idx: number, ppp: number) => {
      const d = drawn.get(idx);
      const page = pages[idx];
      if (!d || !page || d.ppp <= ppp) return;
      const wrapper = d.canvas.parentElement;
      const small = document.createElement("canvas");
      const size = canvasSize(page, ppp);
      small.width = size.width;
      small.height = size.height;
      const ctx = small.getContext("2d");
      if (!wrapper || !ctx) {
        freeCanvas(small);
        releasePage(idx);
        return;
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, small.width, small.height);
      ctx.imageSmoothingQuality = "high";
      const k = ppp / d.ppp;
      ctx.drawImage(d.canvas, 0, 0, d.canvas.width * k, d.canvas.height * k);
      small.dataset.pixelPerPt = String(ppp);
      wrapper.replaceChild(small, d.canvas);
      freeCanvas(d.canvas);
      wrapper.style.transform = `scale(${displayScale(widthNow(), d.ptWidth, ppp)})`;
      drawn.set(idx, { ...d, ppp, canvas: small });
    };

    // Pages from an older doc, or of another size, are cleared rather than shown stale.
    const stale = staleToClear(
      Array.from(drawn, ([index, d]) => ({ index, artifactId: d.artifactId, width: d.width, height: d.height })),
      {
        artifactId,
        pages: pages.map((p) => canvasSize(p, BASE_PIXEL_PER_PT)),
      },
      keep,
    );
    for (const idx of stale) releasePage(idx);
    trim();

    // Overlays live only on visible pages.
    for (const idx of Array.from(overlays.keys())) {
      if (!visibleSetNow.has(idx)) removeOverlay(idx);
    }

    // Once settled, kept pages that aren't sharp come down to their scale in place.
    // Not while anything moves, so a pinch doesn't resample a canvas over and over.
    if (isSettled) {
      for (const [idx, d] of Array.from(drawn)) {
        if (d.artifactId !== artifactId || !keep.has(idx) || sharp.has(idx)) continue;
        const want = desired(idx);
        if (d.ppp > want) downscaleTo(idx, want);
      }
    }

    // While anything moves, drawn pages are only CSS-scaled. Once settled, pages
    // below their scale redraw, and sharp pages redraw at exactly their target.
    const needs = (idx: number) => {
      const d = drawn.get(idx);
      if (!d || d.artifactId !== artifactId) return true;
      if (!isSettled) return false;
      const want = desired(idx);
      return d.ppp < want || (sharp.has(idx) && d.ppp !== want);
    };

    // Overlays wanted once settled, on sharp visible pages: the window to draw
    // (margin 0.1) and the bare view window an overlay on screen must still cover.
    const overlayWants = new Map<number, { ppp: number; win: CanvasWindow; tight: CanvasWindow }>();
    if (isSettled && view) {
      for (const idx of visibleList) {
        if (!sharp.has(idx)) continue;
        const page = pages[idx];
        const l = pageLayout[idx];
        const s = sAt(idx);
        if (!page || !l || !needsOverlay(page, s, s1At(idx))) continue;
        const pageBox = { left: PADDING, top: l.top, width: containerWidth };
        const win = overlayWindow({ view, pageBox, page, ppp: s, margin: 0.1 });
        const tight = overlayWindow({ view, pageBox, page, ppp: s, margin: 0 });
        if (win && tight) overlayWants.set(idx, { ppp: s, win, tight });
      }
    }
    const overlayStale = (idx: number) => {
      const want = overlayWants.get(idx);
      const have = overlays.get(idx);
      if (!want) return false;
      return !have || have.artifactId !== artifactId || have.ppp !== want.ppp || !containsWindow(have.win, want.tight);
    };
    // Settled with no overlay wanted: one on screen goes once the base is at its scale.
    const overlayWork = (idx: number) => (overlayWants.has(idx) ? overlayStale(idx) : isSettled && overlays.has(idx));

    // Draw order is the main page first, then the other visible pages ascending
    const pass1 = visibleList.filter((i) => needs(i) || overlayWork(i));
    const mainAt = pass1.indexOf(main);
    if (mainAt > 0) {
      pass1.splice(mainAt, 1);
      pass1.unshift(main);
    }
    const pass2 = ahead.filter((i) => !visibleSetNow.has(i) && needs(i));
    if (pass1.length === 0 && pass2.length === 0) return;

    type DrawResult = "drawn" | "skipped" | "superseded";
    const inFlight = inFlightRef.current;

    // Draw a page, or with `win` only that window of it, into a new canvas at
    // `ppp`, and hand the canvas to `attach` if its page is still there by then.
    const drawCanvas = async (
      idx: number,
      ppp: number,
      win: CanvasWindow | null,
      attach: (canvas: HTMLCanvasElement, div: HTMLDivElement, page: PageInfo) => void,
    ): Promise<DrawResult> => {
      const page = pages[idx];
      const div = pageRefsMap.current.get(idx);
      const docPage = doc.pages[idx];
      if (!div || !page || !docPage) return "skipped";

      const canvas = document.createElement("canvas");
      const size = win ?? canvasSize(page, ppp);
      canvas.width = size.width;
      canvas.height = size.height;
      const giveUp = (result: DrawResult) => {
        freeCanvas(canvas);
        return result;
      };
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return giveUp("skipped");
      if (win) {
        ctx2d.fillStyle = "#ffffff";
        ctx2d.fillRect(0, 0, win.width, win.height);
      }

      const draw = perf?.begin(win ? "tp:render-overlay" : "tp:render-page");
      const detail = perf && { page: idx, artifactId, ...(win && { ppp, width: win.width, height: win.height }) };
      try {
        const ok = await doc.use((session) =>
          doc.renderer.renderCanvas({
            renderSession: session,
            canvas: win ? windowedContext(ctx2d, win.x, win.y) : ctx2d,
            pageOffset: docPage.pageOffset,
            pixelPerPt: ppp,
            backgroundColor: "#ffffff",
          }),
        );
        draw?.end({ ...detail, ok });
        // Attach even when this pass was cancelled, as long as no newer doc replaced this one.
        if (!ok || docRef.current !== doc) return giveUp("superseded");
        // The page div may have unmounted or been replaced while the draw ran.
        const divNow = pageRefsMap.current.get(idx);
        if (!shouldAttach({ divAtStart: div, divNow, connected: div.isConnected })) return giveUp("skipped");
        canvas.dataset.pixelPerPt = String(ppp);
        attach(canvas, div, page);
        return "drawn";
      } catch (e) {
        draw?.end({ ...detail, ok: false });
        console.warn(`Page ${idx}${win ? " overlay" : ""} render failed:`, e);
        return "skipped";
      }
    };

    const wrap = (canvas: HTMLCanvasElement, css: string) => {
      const wrapper = document.createElement("div");
      wrapper.style.cssText = css;
      wrapper.appendChild(canvas);
      return wrapper;
    };

    const drawPage = async (idx: number, ppp: number): Promise<DrawResult> => {
      const busy = inFlight.get(idx);
      if (busy && busy.artifactId === artifactId && busy.ppp === ppp) return "skipped"; // another pass draws it
      const mine = { artifactId, ppp };
      inFlight.set(idx, mine);
      const attach = (canvas: HTMLCanvasElement, div: HTMLDivElement, page: PageInfo) => {
        const scale = displayScale(widthNow(), page.width, ppp);
        const wrapper = wrap(canvas, `position:absolute;top:0;left:0;transform-origin:0px 0px;transform:scale(${scale})`);

        // Swap the base in place; the overlay, highlight and marker stay.
        const old = drawn.get(idx);
        const oldWrapper = old?.canvas.parentElement;
        if (oldWrapper && oldWrapper.parentElement === div) oldWrapper.replaceWith(wrapper);
        else div.prepend(wrapper);
        if (old) freeCanvas(old.canvas);
        div.style.backgroundColor = "#ffffff";
        hover.clearPage(idx);
        marker.ensureLast();
        drawn.set(idx, {
          artifactId,
          ...canvasSize(page, BASE_PIXEL_PER_PT),
          ptWidth: page.width,
          ppp,
          canvas,
        });
        const ov = overlays.get(idx);
        if (ov && ov.artifactId !== artifactId) removeOverlay(idx);
        perf?.mark("tp:page-attached", { page: idx, artifactId });
        trim();
        // A late draw from a cancelled pass whose page is no longer sharp.
        if (keepRef.current.has(idx) && !sharpRef.current.has(idx) && settledRef.current) {
          const want = desired(idx, sharpRef.current, visibleRef.current);
          if (ppp > want) downscaleTo(idx, want);
        }
      };
      try {
        return await drawCanvas(idx, ppp, null, attach);
      } finally {
        if (inFlight.get(idx) === mine) inFlight.delete(idx);
      }
    };

    // Draw the window `win` of a page at `ppp` into its own canvas, over the base.
    const drawOverlay = (idx: number, ppp: number, win: CanvasWindow): Promise<DrawResult> =>
      drawCanvas(idx, ppp, win, (canvas, div, page) => {
        canvas.dataset.overlay = "";
        canvas.dataset.windowX = String(win.x);
        canvas.dataset.windowY = String(win.y);
        const k = displayScale(widthNow(), page.width, ppp);
        const wrapper = wrap(
          canvas,
          `position:absolute;left:${win.x * k}px;top:${win.y * k}px;transform-origin:0 0;transform:scale(${k})`,
        );
        const baseWrapper = drawn.get(idx)?.canvas.parentElement;
        if (baseWrapper && baseWrapper.parentElement === div) baseWrapper.after(wrapper);
        else div.prepend(wrapper);
        removeOverlay(idx);
        overlays.set(idx, { artifactId, ppp, win, ptWidth: page.width, canvas, wrapper });
        perf?.mark("tp:overlay-attached", { page: idx, artifactId, ppp });
      });

    // A visible page's base and overlay. With a base already on screen, a stale
    // overlay (the part the user is looking at) goes first.
    const drawVisible = async (idx: number): Promise<DrawResult> => {
      const base = () => (needs(idx) ? drawPage(idx, desired(idx)) : null);
      const overlay = () => {
        const want = overlayWants.get(idx);
        // A scroll or zoom since this pass began moved the view; the next settle draws it.
        if (!want || !overlayStale(idx) || !settledRef.current) return null;
        return drawOverlay(idx, want.ppp, want.win);
      };
      const steps = drawn.has(idx) && overlayStale(idx) ? [overlay, base] : [base, overlay];
      let result: DrawResult = "skipped";
      for (const step of steps) {
        if (cancelled) return result;
        const r = await step();
        if (r === "superseded") return r;
        if (r === "drawn") result = r;
      }
      if (isSettled && !overlayWants.has(idx)) {
        const d = drawn.get(idx);
        if (d && d.artifactId === artifactId && d.ppp === desired(idx)) removeOverlay(idx);
      }
      return result;
    };

    const batch = perf?.begin("tp:render-batch");
    const drawnNow: number[] = [];

    // Yield to main thread between pages so typing/scrolling stays responsive
    const nextFrame = async (idx: number) => {
      const raf = perf?.begin("tp:render-raf");
      await new Promise<void>((r) => windowOf(scrollRef.current).requestAnimationFrame(() => r()));
      raf?.end({ page: idx, artifactId });
    };
    const idle = async () => {
      await new Promise<void>((resolve) => {
        if (typeof requestIdleCallback === "function") {
          const id = requestIdleCallback(() => resolve(), { timeout: 200 });
          stopWaiting = () => { cancelIdleCallback(id); resolve(); };
        } else {
          const id = setTimeout(resolve, 16);
          stopWaiting = () => { clearTimeout(id); resolve(); };
        }
      });
      stopWaiting = null;
    };

    // Draws the pages in turn, waiting before each; false when this pass was cancelled or its doc replaced.
    const drawAll = async (list: number[], wait: (idx: number) => Promise<void>, draw: (idx: number) => Promise<DrawResult>) => {
      for (const idx of list) {
        if (cancelled) return false;
        await wait(idx);
        if (cancelled) return false;
        const result = await draw(idx);
        if (result === "drawn") drawnNow.push(idx);
        else if (result === "superseded") return false;
      }
      return true;
    };
    void (async () => {
      let finished = await drawAll(pass1, nextFrame, drawVisible);
      if (finished) finished = await drawAll(pass2, idle, (idx) => drawPage(idx, desired(idx)));
      batch?.end({ artifactId, pages: drawnNow, cancelled: !finished || cancelled });
    })();

    return () => {
      cancelled = true;
      stopWaiting?.();
    };
  }, [doc, visibleVersion, pages, containerWidth, activePageIndex, settled, pageLayout, hover, marker]);

  // A width change only rescales the drawn pages and overlays, no redraw
  useEffect(() => {
    if (containerWidth <= 0) return;
    for (const d of drawnRef.current.values()) {
      const wrapper = d.canvas.parentElement;
      if (wrapper) wrapper.style.transform = `scale(${displayScale(containerWidth, d.ptWidth, d.ppp)})`;
    }
    for (const ov of overlayRef.current.values()) {
      const k = displayScale(containerWidth, ov.ptWidth, ov.ppp);
      ov.wrapper.style.left = `${ov.win.x * k}px`;
      ov.wrapper.style.top = `${ov.win.y * k}px`;
      ov.wrapper.style.transform = `scale(${k})`;
    }
  }, [containerWidth]);

  // Stable ref callbacks
  const refCbCache = useRef<Map<number, (el: HTMLDivElement | null) => void>>(new Map());
  const getPageRef = useCallback((i: number) => {
    let cb = refCbCache.current.get(i);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        const prev = pageRefsMap.current.get(i);
        if (el) {
          pageRefsMap.current.set(i, el);
          observerRef.current?.observe(el);
        } else {
          if (prev) {
            if (marker.hostIs(prev)) marker.drop();
            observerRef.current?.unobserve(prev);
            prev.querySelectorAll("canvas").forEach(freeCanvas);
          }
          pageRefsMap.current.delete(i);
          visibleRef.current.delete(i);
          drawnRef.current.delete(i);
          overlayRef.current.delete(i);
        }
      };
      refCbCache.current.set(i, cb);
    }
    return cb;
  }, [marker]);

  // Reveal: scroll the point into view if needed, then mark it.
  useEffect(() => {
    if (!reveal || shown.current.revealed === reveal.seq) return;
    const el = scrollRef.current;
    const host = pageRefsMap.current.get(reveal.page);
    if (!el || !host || containerWidth <= 0) return;
    const pt = pagePointToContent({
      page: reveal.page, x: reveal.x, y: reveal.y,
      pages, layout: pageLayout, padding: PADDING, containerWidth,
    });
    if (!pt) return;
    shown.current.revealed = reveal.seq;
    const z = zoomRef.current;
    const px = pt.left * z + centringInset(el.clientWidth, z);
    const py = pt.top * z;
    const margin = 48;
    const outY = py < el.scrollTop + margin || py > el.scrollTop + el.clientHeight - margin;
    const outX = px < el.scrollLeft + margin || px > el.scrollLeft + el.clientWidth - margin;
    if (outY || outX) el.scrollTop = Math.max(0, py - el.clientHeight * 0.35);
    if (outX) el.scrollLeft = Math.max(0, px - el.clientWidth / 2);
    keepView(); // before a scrollbar changes the width
    marker.show({ page: reveal.page, x: reveal.x, y: reveal.y }, host);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal, containerWidth]);

  // Auto-hide overlays after 3s without scrolling or pointer movement
  const [overlaysVisible, setOverlaysVisible] = useState(true);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showOverlays = useCallback(() => {
    setOverlaysVisible(true);
    clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => setOverlaysVisible(false), 3000);
  }, []);
  useScrollListener(scrollRef, showOverlays);
  useEffect(() => {
    showOverlays();
    return () => clearTimeout(hideTimerRef.current);
  }, [showOverlays]);

  // Zoom. zoomRef always matches the zoom the DOM shows. zoomTo commits the new
  // zoom synchronously, then scrolls so the content under the anchor (px from
  // the scroll container's visible top-left; default its centre) stays put.
  const zoomRef = useRef(zoom);
  // The content point the last zoom kept under its anchor (see pointToKeep: it is
  // reused while one pinch or run of clicks goes the same way, so clamped or
  // rounded scroll doesn't make the zoom drift).
  const keptRef = useRef<KeptPoint | null>(null);
  const zoomTo = useCallback((next: number, anchorX?: number, anchorY?: number) => {
    const target = clampZoom(next);
    const prev = zoomRef.current;
    if (target === prev) return;
    zoomRef.current = target;
    const el = scrollRef.current;
    if (!el) {
      setZoom(target);
      unsettle();
      return;
    }
    const view = {
      x: anchorX ?? el.clientWidth / 2,
      y: anchorY ?? el.clientHeight / 2,
      left: el.scrollLeft - centringInset(el.clientWidth, prev),
      top: el.scrollTop,
    };
    const kept = pointToKeep(keptRef.current, view, prev, target);
    flushSync(() => setZoom(target));
    el.scrollLeft = scrollToKeep(kept.pointX, kept.x, target);
    el.scrollTop = scrollToKeep(kept.pointY, kept.y, target);
    keptRef.current = { ...kept, left: el.scrollLeft - centringInset(el.clientWidth, target), top: el.scrollTop };
    keepView();
    unsettle();
  }, [unsettle, keepView]);

  // Wheel and pinch zooms are applied at most once per animation frame.
  const pendingZoomRef = useRef<{ zoom: number; x: number; y: number } | null>(null);
  const zoomFrameRef = useRef(0);

  // Buttons and shortcuts anchor on the centre and replace any wheel zoom still waiting for its frame.
  const zoomCentred = useCallback((next: number) => {
    pendingZoomRef.current = null;
    zoomTo(next);
  }, [zoomTo]);

  const zoomToFit = (to: number | ZoomFit) => {
    const el = scrollRef.current;
    const page = pageLayout[activePageIndex];
    if (typeof to === "number") return zoomCentred(to);
    if (!el || !page) return;
    zoomCentred(fitZoom(to, el.clientHeight, page.height));
    const z = zoomRef.current;
    el.scrollTop = page.top * z - (el.clientHeight - page.height * z) / 2;
  };

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const win = windowOf(section);
    let gestureStartZoom: number | null = null;

    const schedule = (next: number, clientX: number, clientY: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      pendingZoomRef.current = {
        zoom: next,
        x: Number.isFinite(clientX) ? clientX - rect.left - el.clientLeft : el.clientWidth / 2,
        y: Number.isFinite(clientY) ? clientY - rect.top - el.clientTop : el.clientHeight / 2,
      };
      if (zoomFrameRef.current) return;
      zoomFrameRef.current = win.requestAnimationFrame(() => {
        zoomFrameRef.current = 0;
        const pending = pendingZoomRef.current;
        pendingZoomRef.current = null;
        if (pending) zoomTo(pending.zoom, pending.x, pending.y);
      });
    };

    // Native and non-passive (React's onWheel is passive), so ctrl/meta+wheel,
    // which is also how Chromium and Firefox report a trackpad pinch, can stop
    // the browser zooming the whole page. Plain wheel scrolls natively.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (gestureStartZoom !== null) return; // Safari reports its pinch as gesture events
      const el = scrollRef.current;
      if (!el) return;
      const base = pendingZoomRef.current?.zoom ?? zoomRef.current;
      const delta = wheelDeltaPixels(e.deltaY, e.deltaMode, el.clientHeight);
      schedule(clampZoom(base * wheelZoomFactor(delta)), e.clientX, e.clientY);
    };

    // Safari pinch: e.scale is cumulative since gesturestart.
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureStartZoom = pendingZoomRef.current?.zoom ?? zoomRef.current;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      if (gestureStartZoom === null) return;
      const g = e as SafariGestureEvent;
      schedule(gestureZoom(gestureStartZoom, g.scale), g.clientX, g.clientY);
    };
    const onGestureEnd = (e: Event) => {
      e.preventDefault();
      gestureStartZoom = null;
    };

    section.addEventListener("wheel", onWheel, { passive: false });
    section.addEventListener("gesturestart", onGestureStart);
    section.addEventListener("gesturechange", onGestureChange);
    section.addEventListener("gestureend", onGestureEnd);
    return () => {
      section.removeEventListener("wheel", onWheel);
      section.removeEventListener("gesturestart", onGestureStart);
      section.removeEventListener("gesturechange", onGestureChange);
      section.removeEventListener("gestureend", onGestureEnd);
      win.cancelAnimationFrame(zoomFrameRef.current);
      zoomFrameRef.current = 0;
      pendingZoomRef.current = null;
    };
  }, [zoomTo]);

  // Ctrl/Cmd + "=" / "+" / "-" / "0" while focus is inside the preview; elsewhere the browser keeps them.
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (!e.ctrlKey && !e.metaKey) return;
    let next: number;
    if (e.key === "=" || e.key === "+") next = stepZoomPreset(zoomRef.current, "in");
    else if (e.key === "-") next = stepZoomPreset(zoomRef.current, "out");
    else if (e.key === "0") next = 1;
    else return;
    e.preventDefault();
    zoomCentred(next);
  }, [zoomCentred]);

  const [presenting, setPresenting] = useState(false);
  const stopPresenting = useCallback(() => setPresenting(false), []);
  if (presenting && !doc) setPresenting(false);

  const pagePointAt = (clientX: number, clientY: number) => {
    const el = scrollRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return clientToPagePoint({
      clientX, clientY,
      rectLeft: rect.left + centringInset(el.clientWidth, zoomRef.current), rectTop: rect.top,
      clientLeft: el.clientLeft, clientTop: el.clientTop,
      clientWidth: el.clientWidth, clientHeight: el.clientHeight,
      scrollLeft: el.scrollLeft, scrollTop: el.scrollTop,
      zoom: zoomRef.current,
      pages, layout: pageLayout, padding: PADDING, containerWidth,
    });
  };

  return (
    <>
    <section ref={sectionRef} aria-label="Preview" className="relative h-full w-full" onKeyDown={handleKeyDown} onPointerMove={showOverlays} onPointerDown={showOverlays}>
      {/* Fixed overlays — positioned relative to the panel, not the scroll content */}
      {error && (
        <div className="absolute right-5 top-3 z-10 rounded-control border border-danger/50 bg-raised px-2 text-[13px] leading-6 font-medium text-danger" title={error}>
          Error
        </div>
      )}
      {retrying && !error && pages.length > 0 && (
        <div role="status" className="absolute right-5 top-3 z-10 rounded-control border border-raised-edge bg-raised px-2 text-[13px] leading-6 text-muted">
          {STILL_LOADING}
        </div>
      )}

      {/* Zoom stays visible while focused, so keyboard users never tab into hidden controls,
          and while its menu is open: Safari doesn't focus a button that is clicked. */}
      <div
        className={`absolute bottom-3 right-5 z-10 flex items-center gap-0.5 rounded-control border border-raised-edge bg-raised p-0.5 text-[13px] text-ink shadow-raised transition-opacity duration-200 ease-ui hover:pointer-events-auto hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 has-aria-expanded:pointer-events-auto has-aria-expanded:opacity-100 ${
          overlaysVisible ? "opacity-80" : "pointer-events-none opacity-0"
        }`}
      >
        <button aria-label="Present" title="Present full screen" disabled={!doc} onClick={() => setPresenting(true)} className={zoomButton}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M1.75 2.75h12.5v8.5H1.75zM5.5 13.75h5M6.75 5v4L10 7z" /></svg>
        </button>
        {onPopOut && (
          <button aria-label="Open in its own window" title="Open in its own window" onClick={onPopOut} className={zoomButton}>
            <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5 8 8M7 3.5H2.5v10h10V9" /></svg>
          </button>
        )}
        <button aria-label="Zoom out" onClick={() => zoomCentred(stepZoomPreset(zoomRef.current, "out"))} className={zoomButton}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3.5 8h9" /></svg>
        </button>
        <ZoomMenu zoom={zoom} onZoom={zoomToFit} className={zoomButton} />
        <button aria-label="Zoom in" onClick={() => zoomCentred(stepZoomPreset(zoomRef.current, "in"))} className={zoomButton}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3.5 8h9M8 3.5v9" /></svg>
        </button>
      </div>

      {pages.length > 0 && (
        <div
          className={`nums absolute bottom-3 left-3 z-10 rounded-control border border-raised-edge bg-raised px-2 text-[12px] leading-6 text-muted shadow-raised transition-opacity duration-200 ease-ui ${
            overlaysVisible ? "opacity-80" : "opacity-0"
          }`}
        >
          {pages.length} page{pages.length !== 1 ? "s" : ""}
        </div>
      )}

      {/* Scrollable content */}
      <div
        ref={scrollRef}
        tabIndex={0}
        className="h-full w-full overflow-auto rounded-card bg-well focus-visible:outline-offset-[-2px]"
        onPointerMove={(e) => {
          if (!textAt || e.pointerType !== "mouse" || e.buttons !== 0) hover.clear();
          else hover.move(pagePointAt(e.clientX, e.clientY));
        }}
        onPointerLeave={hover.clear}
        onPointerDown={onPageClick ? (e) => { downRef.current = { x: e.clientX, y: e.clientY, pointerType: e.pointerType }; } : undefined}
        onClick={onPageClick ? (e) => {
          const down = downRef.current;
          if (!down || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
          if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
          const sel = windowOf(scrollRef.current).getSelection();
          if (sel && !sel.isCollapsed) return;
          const pt = pagePointAt(e.clientX, e.clientY);
          if (pt) onPageClick(pt, down.pointerType, drawnRef.current.get(pt.page)?.artifactId ?? -1);
        } : undefined}
      >
      {pages.length > 0 && containerWidth > 0 && (
        <div style={{ zoom: zoom !== 1 ? zoom : undefined, padding: PADDING, minHeight: totalHeight, ...(zoom < 1 && { width: containerWidth + 2 * PADDING, marginInline: "auto" }) }}>
          {pages.map((page, i) => {
            const pxPerPt = containerWidth / page.width;

            return (
              <div key={i} style={{ marginBottom: PAGE_GAP }}>
                <div
                  ref={getPageRef(i)}
                  data-index={i}
                  data-tp-page={perf ? i : undefined}
                  style={{
                    width: containerWidth,
                    height: page.height * pxPerPt,
                    position: "relative",
                    overflow: "hidden",
                    // The page stays white in both modes, edged by a 1 px hairline.
                    backgroundColor: "#ffffff",
                    boxShadow: "var(--shadow-page, 0 0 0 1px var(--hairline))",
                    "--pt": `${pxPerPt}px`,
                  } as React.CSSProperties}
                />
              </div>
            );
          })}
        </div>
      )}

      {!error && pages.length === 0 && (
        <div role="status" className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-[13px] text-subtle">
          {onCompile ? (
            <>
              <p className="max-w-sm">The last preview may have used up this device's memory, so it wasn't made again. Mend the document if you can, then compile.</p>
              <Button onClick={onCompile}>Compile</Button>
            </>
          ) : retrying ? STILL_LOADING : compiling ? "Loading the preview…" : "Start typing to see preview"}
        </div>
      )}
      </div>
    </section>
    {/* Outside the section, whose keys and wheel zoom the preview. */}
    {presenting && doc && <PresentView doc={doc} startPage={activePageIndex} onClose={stopPresenting} />}
    </>
  );
});
