import { useRef, useState, useCallback, useEffect, useMemo, memo } from "react";
import { flushSync } from "react-dom";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";
import { perf, type PerfSpan } from "@/lib/perf";
import type { RenderDoc } from "@/lib/render-doc";
import { clampZoom, gestureZoom, pointToKeep, scrollToKeep, stepZoomPreset, wheelDeltaPixels, wheelZoomFactor, type KeptPoint } from "./zoom";

interface PreviewPanelProps {
  error: string | null;
  compiling: boolean;
  pages: PageInfo[];
  doc: RenderDoc | null;
}

const PIXEL_PER_PT = 2;
const PAGE_GAP = 16;
const PADDING = 24;

const zoomButton =
  "inline-flex h-7 min-w-7 items-center justify-center rounded-[calc(var(--radius-control)-2px)] px-1.5 hover:bg-ink/[.06] pointer-coarse:h-11 pointer-coarse:min-w-11";

/** Safari's non-standard pinch event (gesturestart / gesturechange / gestureend). */
interface SafariGestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

export const PreviewPanel = memo(function PreviewPanel({
  error,
  compiling,
  pages,
  doc,
}: PreviewPanelProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [containerWidth, setContainerWidth] = useState(0);
  const [activePageIndex, setActivePageIndex] = useState(0);

  // Refs to page container divs
  const pageRefsMap = useRef<Map<number, HTMLDivElement>>(new Map());

  // Track container width
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(Math.max(0, entry.contentRect.width - PADDING * 2));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Page layout (cumulative heights for scroll positioning)
  const pageLayout = useMemo(() => {
    const layout: { top: number; height: number }[] = [];
    let cumTop = PADDING;
    for (const page of pages) {
      const cw = Math.ceil(page.width * PIXEL_PER_PT);
      const ch = Math.ceil(page.height * PIXEL_PER_PT);
      const w = containerWidth > 0 ? containerWidth : cw;
      const h = ch * (w / cw);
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

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateActivePage, { passive: true });
    updateActivePage();
    return () => el.removeEventListener("scroll", updateActivePage);
  }, [updateActivePage]);

  useEffect(() => { updateActivePage(); }, [pages, updateActivePage]);

  useEffect(() => { perf?.activePage(activePageIndex); }, [activePageIndex]);

  // The 3 visible page indices
  const visibleSet = useMemo(() => {
    const set = new Set<number>();
    for (let i = Math.max(0, activePageIndex - 1); i <= Math.min(pages.length - 1, activePageIndex + 1); i++) {
      set.add(i);
    }
    return set;
  }, [activePageIndex, pages.length]);

  // Render visible pages on main thread
  useEffect(() => {
    if (!doc || containerWidth <= 0 || pages.length === 0) return;

    let cancelled = false;

    // Clean up non-visible pages
    for (const [idx] of pageRefsMap.current) {
      if (!visibleSet.has(idx)) {
        const div = pageRefsMap.current.get(idx);
        if (perf && div?.firstChild) perf.mark("tp:page-cleared", { page: idx });
        if (div) div.innerHTML = "";
      }
    }

    const toRender = Array.from(visibleSet);
    const batch = perf?.begin("tp:render-batch");
    const artifactId = doc.artifactId;

    const rendering = (async () => {
      for (const idx of toRender) {
        if (cancelled) return;

        const page = pages[idx];
        const div = pageRefsMap.current.get(idx);
        if (!div || !page) continue;
        const docPage = doc.pages[idx];
        if (!docPage) continue;

        const cw = Math.ceil(page.width * PIXEL_PER_PT);
        const ch = Math.ceil(page.height * PIXEL_PER_PT);
        const scale = containerWidth / cw;

        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;

        let draw: PerfSpan | undefined;
        try {
          // Yield to main thread between pages so typing/scrolling stays responsive
          const raf = perf?.begin("tp:render-raf");
          await new Promise<void>(r => requestAnimationFrame(() => r()));
          raf?.end({ page: idx, artifactId });
          if (cancelled) return;

          draw = perf?.begin("tp:render-page");
          const drawn = await doc.use((session) =>
            doc.renderer.renderCanvas({
              renderSession: session,
              canvas: canvas.getContext("2d")!,
              pageOffset: docPage.pageOffset,
              pixelPerPt: PIXEL_PER_PT,
              backgroundColor: "#ffffff",
            }),
          );
          draw?.end({ page: idx, artifactId, ok: drawn });
          if (!drawn) return; // a newer doc replaced this one

          if (cancelled) return;

          const wrapper = document.createElement("div");
          wrapper.style.cssText = `position:absolute;top:0;left:0;transform-origin:0px 0px;transform:scale(${scale})`;
          wrapper.appendChild(canvas);

          div.innerHTML = "";
          div.style.backgroundColor = "#ffffff";
          div.appendChild(wrapper);
          perf?.mark("tp:page-attached", { page: idx, artifactId });
        } catch (e) {
          draw?.end({ page: idx, artifactId, ok: false });
          console.warn(`Page ${idx} render failed:`, e);
        }
      }
    })();
    if (batch) rendering.then(() => batch.end({ artifactId, pages: toRender, cancelled }));

    return () => { cancelled = true; };
  }, [visibleSet, doc, containerWidth, pages]);

  // Stable ref callbacks
  const refCbCache = useRef<Map<number, (el: HTMLDivElement | null) => void>>(new Map());
  const getPageRef = useCallback((i: number) => {
    let cb = refCbCache.current.get(i);
    if (!cb) {
      cb = (el: HTMLDivElement | null) => {
        if (el) pageRefsMap.current.set(i, el);
        else pageRefsMap.current.delete(i);
      };
      refCbCache.current.set(i, cb);
    }
    return cb;
  }, []);

  // Auto-hide overlays after 3s of no scrolling
  const [overlaysVisible, setOverlaysVisible] = useState(true);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      setOverlaysVisible(true);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      hideTimerRef.current = setTimeout(() => setOverlaysVisible(false), 3000);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // Start the initial hide timer
    hideTimerRef.current = setTimeout(() => setOverlaysVisible(false), 3000);
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, []);

  // Zoom. zoomRef always matches the zoom the DOM shows. zoomTo commits the new
  // zoom synchronously, then scrolls so the content under the anchor (px from
  // the scroll container's visible top-left; default its centre) stays put.
  const zoomRef = useRef(1);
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
      return;
    }
    const view = {
      x: anchorX ?? el.clientWidth / 2,
      y: anchorY ?? el.clientHeight / 2,
      left: el.scrollLeft,
      top: el.scrollTop,
    };
    const kept = pointToKeep(keptRef.current, view, prev, target);
    flushSync(() => setZoom(target));
    el.scrollLeft = scrollToKeep(kept.pointX, kept.x, target);
    el.scrollTop = scrollToKeep(kept.pointY, kept.y, target);
    keptRef.current = { ...kept, left: el.scrollLeft, top: el.scrollTop };
  }, []);

  // Wheel and pinch zooms are applied at most once per animation frame.
  const pendingZoomRef = useRef<{ zoom: number; x: number; y: number } | null>(null);
  const zoomFrameRef = useRef(0);

  // Buttons and shortcuts anchor on the centre and replace any wheel zoom still waiting for its frame.
  const zoomCentred = useCallback((next: number) => {
    pendingZoomRef.current = null;
    zoomTo(next);
  }, [zoomTo]);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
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
      zoomFrameRef.current = requestAnimationFrame(() => {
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
      cancelAnimationFrame(zoomFrameRef.current);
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

  return (
    <section ref={sectionRef} aria-label="Preview" className="relative h-full w-full" onKeyDown={handleKeyDown}>
      {/* Fixed overlays — positioned relative to the panel, not the scroll content */}
      {error && (
        <div className="absolute right-3 top-3 z-10 rounded-control border border-danger/50 bg-raised px-2 text-[13px] leading-6 font-medium text-danger" title={error}>
          Error
        </div>
      )}

      {/* Zoom stays visible while focused, so keyboard users never tab into hidden controls. */}
      <div
        className={`absolute bottom-3 right-3 z-10 flex items-center gap-0.5 rounded-control border border-raised-edge bg-raised p-0.5 text-[13px] text-ink shadow-raised transition-opacity duration-200 ease-ui focus-within:pointer-events-auto focus-within:opacity-100 ${
          overlaysVisible ? "opacity-80 hover:opacity-100" : "pointer-events-none opacity-0"
        }`}
      >
        <button aria-label="Zoom out" onClick={() => zoomCentred(stepZoomPreset(zoomRef.current, "out"))} className={zoomButton}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3.5 8h9" /></svg>
        </button>
        <button aria-label="Reset zoom" onClick={() => zoomCentred(1)} className={`${zoomButton} nums min-w-[3.25rem]`}>{Math.round(zoom * 100)}%</button>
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
      <div ref={scrollRef} tabIndex={0} className="h-full w-full overflow-auto rounded-card bg-well focus-visible:outline-offset-[-2px]">
      {pages.length > 0 && containerWidth > 0 && (
        <div style={{ zoom: zoom !== 1 ? zoom : undefined, padding: PADDING, minHeight: totalHeight }}>
          {pages.map((page, i) => {
            const cw = Math.ceil(page.width * PIXEL_PER_PT);
            const ch = Math.ceil(page.height * PIXEL_PER_PT);
            const scale = containerWidth > 0 ? containerWidth / cw : 1;
            const displayHeight = ch * scale;

            return (
              <div key={i} style={{ marginBottom: PAGE_GAP }}>
                <div
                  ref={getPageRef(i)}
                  data-tp-page={perf ? i : undefined}
                  style={{
                    width: containerWidth,
                    height: displayHeight,
                    position: "relative",
                    overflow: "hidden",
                    // The page stays white in both modes, edged by a 1 px hairline.
                    backgroundColor: "#ffffff",
                    boxShadow: "var(--shadow-page, 0 0 0 1px var(--hairline))",
                  }}
                />
              </div>
            );
          })}
        </div>
      )}

      {!compiling && !error && pages.length === 0 && (
        <div className="flex h-full items-center justify-center text-[13px] text-subtle">
          Start typing to see preview
        </div>
      )}
      </div>
    </section>
  );
});
