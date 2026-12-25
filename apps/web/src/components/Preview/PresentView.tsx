import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { iconButtonClasses } from "@/components/ui/Button";
import { cx } from "@/components/ui/cx";
import type { RenderDoc } from "@/lib/render-doc";
import { renderPage } from "@/lib/render-page";
import { maxScaleFor } from "./renderScale";

interface Props {
  doc: RenderDoc;
  /** The page to begin with, from 0. */
  startPage: number;
  onClose: () => void;
}

const NEXT = ["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"];
const PREVIOUS = ["ArrowLeft", "ArrowUp", "PageUp", "Backspace"];

/** The document full screen, one page at a time. Escape, or leaving full screen, closes it. */
export function PresentView({ doc, startPage, onClose }: Props) {
  const [page, setPage] = useState(startPage);
  const [size, setSize] = useState({ width: 0, height: 0, dpr: 1 });
  const rootRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const count = doc.pages.length;
  const index = Math.min(page, count - 1);
  const go = (to: number) => setPage(Math.max(0, Math.min(count - 1, to)));

  useEffect(() => {
    const root = rootRef.current!;
    // The preview may be in a window of its own.
    const document = root.ownerDocument;
    const window = document.defaultView!;
    const before = document.activeElement as HTMLElement | null;
    root.focus();
    // Where full screen is refused (iPhones), the view still covers the window.
    root.requestFullscreen?.().catch(() => {});
    const onChange = () => {
      if (!document.fullscreenElement) onClose();
    };
    const onResize = () => setSize({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio });
    onResize();
    document.addEventListener("fullscreenchange", onChange);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      window.removeEventListener("resize", onResize);
      if (document.fullscreenElement) void document.exitFullscreen();
      before?.focus();
    };
  }, [onClose]);

  useEffect(() => {
    const p = doc.pages[index];
    if (!p || !size.width) return;
    let stale = false;
    const scale = Math.min(size.width / p.width, size.height / p.height);
    void doc
      .use(async (session) => {
        if (stale) return;
        const canvas = await renderPage(doc, session, index, Math.min(scale * size.dpr, maxScaleFor(p)));
        canvas.style.width = `${p.width * scale}px`;
        // Emptied canvases free their memory at once.
        const unused = stale ? canvas : pageRef.current?.querySelector("canvas");
        if (!stale) pageRef.current?.replaceChildren(canvas);
        if (unused) unused.width = unused.height = 0;
      })
      .catch((e) => console.warn("Presentation page failed:", e));
    return () => {
      stale = true;
    };
  }, [doc, index, size]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") onClose();
    else if (e.key === "Tab") (e.target === closeRef.current ? rootRef : closeRef).current?.focus();
    else if (e.target === closeRef.current && (e.key === " " || e.key === "Enter")) return;
    else if (NEXT.includes(e.key)) go(index + 1);
    else if (PREVIOUS.includes(e.key)) go(index - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(count - 1);
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Presentation"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onClick={(e) => go(index + (e.clientX < size.width / 3 ? -1 : 1))}
      className="group fixed inset-0 z-50 flex items-center justify-center bg-black outline-none"
    >
      <div ref={pageRef} />
      <p role="status" className="sr-only">{`Page ${index + 1} of ${count}`}</p>
      <button
        ref={closeRef}
        type="button"
        aria-label="Close presentation"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className={cx(
          iconButtonClasses(),
          "absolute top-2 right-2 bg-raised opacity-0 group-hover:opacity-60 hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-60",
        )}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}
