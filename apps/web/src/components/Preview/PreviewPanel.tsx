import { useRef, useState, useCallback, useEffect, useMemo, memo } from "react";
import type { TypstRenderer } from "@myriaddreamin/typst.ts";
import type { PageInfo } from "@myriaddreamin/typst.ts/dist/esm/internal.types.mjs";

interface PreviewPanelProps {
  error: string | null;
  compiling: boolean;
  pages: PageInfo[];
  artifactContent: Uint8Array | null;
  renderer: TypstRenderer | null;
}

const PIXEL_PER_PT = 2;
const PAGE_GAP = 16;
const PADDING = 24;

const zoomButton =
  "inline-flex h-7 min-w-7 items-center justify-center rounded-[calc(var(--radius-control)-2px)] px-1.5 hover:bg-ink/[.06] pointer-coarse:h-11 pointer-coarse:min-w-11";

export const PreviewPanel = memo(function PreviewPanel({
  error,
  compiling,
  pages,
  artifactContent,
  renderer,
}: PreviewPanelProps) {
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
    if (!renderer || !artifactContent || containerWidth <= 0 || pages.length === 0) return;

    let cancelled = false;

    // Clean up non-visible pages
    for (const [idx] of pageRefsMap.current) {
      if (!visibleSet.has(idx)) {
        const div = pageRefsMap.current.get(idx);
        if (div) div.innerHTML = "";
      }
    }

    const toRender = Array.from(visibleSet);

    (async () => {
      for (const idx of toRender) {
        if (cancelled) return;

        const page = pages[idx];
        const div = pageRefsMap.current.get(idx);
        if (!div || !page) continue;

        const cw = Math.ceil(page.width * PIXEL_PER_PT);
        const ch = Math.ceil(page.height * PIXEL_PER_PT);
        const scale = containerWidth / cw;

        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;

        try {
          // Yield to main thread between pages so typing/scrolling stays responsive
          await new Promise<void>(r => requestAnimationFrame(() => r()));
          if (cancelled) return;

          await renderer.renderCanvas({
            format: "vector" as any,
            artifactContent,
            canvas: canvas.getContext("2d")!,
            pageOffset: page.pageOffset,
            pixelPerPt: PIXEL_PER_PT,
            backgroundColor: "#ffffff",
          } as any);

          if (cancelled) return;

          const wrapper = document.createElement("div");
          wrapper.style.cssText = `position:absolute;top:0;left:0;transform-origin:0px 0px;transform:scale(${scale})`;
          wrapper.appendChild(canvas);

          div.innerHTML = "";
          div.style.backgroundColor = "#ffffff";
          div.appendChild(wrapper);
        } catch (e) {
          console.warn(`Page ${idx} render failed:`, e);
        }
      }
    })();

    return () => { cancelled = true; };
  }, [visibleSet, artifactContent, renderer, containerWidth, pages]);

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

  // Zoom
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setZoom(z => Math.max(0.25, Math.min(5, z + (e.deltaY > 0 ? -0.1 : 0.1))));
    }
  }, []);

  return (
    <section aria-label="Preview" className="relative h-full w-full" onWheel={handleWheel}>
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
        <button aria-label="Zoom out" onClick={() => setZoom(z => Math.max(0.25, z - 0.25))} className={zoomButton}>
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3.5 8h9" /></svg>
        </button>
        <button aria-label="Reset zoom" onClick={() => setZoom(1)} className={`${zoomButton} nums min-w-[3.25rem]`}>{Math.round(zoom * 100)}%</button>
        <button aria-label="Zoom in" onClick={() => setZoom(z => Math.min(5, z + 0.25))} className={zoomButton}>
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
      <div ref={scrollRef} tabIndex={0} className="h-full w-full overflow-auto bg-well focus-visible:outline-offset-[-2px]">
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
                  style={{
                    width: containerWidth,
                    height: displayHeight,
                    position: "relative",
                    overflow: "hidden",
                    // The page stays white in both modes, edged by a 1 px hairline.
                    backgroundColor: "#ffffff",
                    boxShadow: "0 0 0 1px var(--hairline)",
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
