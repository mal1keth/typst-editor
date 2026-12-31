import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import {
  TYPST_COLOURS,
  bold,
  highlight,
  insertReference,
  italic,
  math,
  setFont,
  setHeading,
  setTextColour,
  smallCaps,
  strike,
  subscript,
  superscript,
  toggleList,
  toggleRaw,
  underline,
  type FormatFn,
  type HeadingLevel,
  type TypstColour,
} from "./formatCommands";
import { refusalMessage } from "./refusalMessage";
import { applyFormat, toggleCommentIsolated } from "./formatRun";
import { cx } from "@/components/ui/cx";
import { findLabels } from "@/lib/references";

const IS_MAC = typeof navigator !== "undefined" && navigator.platform.includes("Mac");

function shortcut(key: string): string {
  return IS_MAC ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;
}
function headingShortcut(n: number): string {
  return IS_MAC ? `⌥⌘${n}` : `Ctrl+Alt+${n}`;
}

const COLOURS: Record<TypstColour, { name: string; swatch: string }> = {
  red: { name: "Red", swatch: "#ff4136" },
  orange: { name: "Orange", swatch: "#ff851b" },
  green: { name: "Green", swatch: "#2ecc40" },
  blue: { name: "Blue", swatch: "#0074d9" },
  purple: { name: "Purple", swatch: "#b10dc9" },
  gray: { name: "Gray", swatch: "#aaaaaa" },
};

/** The text fonts every project has (workers/textFonts.ts). */
const FONTS = ["Libertinus Serif", "New Computer Modern", "Noto Sans", "DejaVu Sans Mono"];

/** A menu of thousands of buttons would be slow, and no one reads that far. */
const MAX_LABELS = 200;

const CELL =
  "inline-flex min-w-7 items-center justify-center px-1.5 text-[13px] leading-none text-muted select-none " +
  "first:rounded-l-[calc(var(--radius-control)-1px)] last:rounded-r-[calc(var(--radius-control)-1px)] " +
  "hover:bg-ink/[.06] hover:text-ink active:bg-ink/[.10] active:text-ink " +
  "focus-visible:text-ink focus-visible:outline-offset-[-2px] " +
  "pointer-coarse:min-w-11 pointer-coarse:text-[15px]";
const TRIGGER = "gap-0.5 pl-2 pr-1.5 aria-expanded:bg-ink/[.08] aria-expanded:text-ink";
const GROUP =
  "flex h-7 shrink-0 items-stretch divide-x divide-hairline rounded-control border border-hairline bg-surface pointer-coarse:h-[46px]";
const PANEL =
  "fixed z-50 w-max min-w-44 max-w-72 max-h-80 overflow-y-auto overscroll-contain rounded-card border border-raised-edge bg-raised p-1 shadow-raised";
const ITEM =
  "flex h-8 w-full items-center justify-between gap-6 rounded-control px-2.5 text-left text-[13px] text-ink hover:bg-ink/[.06] focus-visible:bg-ink/[.06] focus-visible:outline-offset-[-2px] pointer-coarse:h-11";
const SWATCH_BTN =
  "inline-flex size-8 items-center justify-center rounded-control hover:bg-ink/[.06] focus-visible:bg-ink/[.06] focus-visible:outline-offset-[-2px] pointer-coarse:size-11";

const ICON = {
  "aria-hidden": true,
  viewBox: "0 0 16 16",
  className: "size-4 pointer-coarse:size-[18px]",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

function Chevron() {
  return (
    <svg {...ICON} viewBox="0 0 10 10" className="size-2.5">
      <path d="M2.25 3.75 5 6.5l2.75-2.75" />
    </svg>
  );
}

type MenuKind = "style" | "heading" | "ref";
interface MenuState {
  kind: MenuKind;
  trigger: HTMLElement;
  labels: string[];
}

interface MenuProps {
  label: string;
  trigger: HTMLElement;
  panelRef: React.RefObject<HTMLDivElement | null>;
  describedBy?: string;
  /** The menu is placed again when this changes, because its height does. */
  entries: number;
  onClose: () => void;
  focusEditor: () => void;
  children: ReactNode;
}

const GROUP_SEL = '[role="group"]';

const menuItems = (el: Element | null) => Array.from(el?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);

/** Focuses the element `step` places after `from`, round the ends; from none, the first on a step forward. */
function focusNext(list: HTMLElement[], from: Element | null, step: 1 | -1) {
  const i = list.indexOf(from as HTMLElement);
  list[(i + step + list.length) % list.length]?.focus();
}

function Menu({ label, trigger, panelRef: ref, describedBy, entries, onClose, focusEditor, children }: MenuProps) {
  const [initial] = useState<{ left: number; top: number }>(() => {
    const r = trigger.getBoundingClientRect();
    return { left: r.left, top: r.bottom + 4 };
  });

  // D-031 (d): measure after render, clamp horizontally, flip above if it would overflow the bottom.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = trigger.getBoundingClientRect();
    const place = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - 8 - w));
      let top = r.bottom + 4;
      if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - 4 - h);
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
      return w;
    };
    const w0 = place();
    if (el.offsetWidth !== w0) place();
  }, [trigger, ref, entries]);
  useLayoutEffect(() => menuItems(ref.current)[0]?.focus({ preventScroll: true }), [ref]);

  const isOutside = useCallback((t: Node) => !ref.current?.contains(t) && !trigger.contains(t), [ref, trigger]);

  // D-031 (a): any non-escape, non-pick close sends focus to the editor only if focus is inside the menu.
  useEffect(() => {
    const closeOther = () => {
      if (ref.current?.contains(document.activeElement)) focusEditor();
      onClose();
    };
    const down = (e: MouseEvent | TouchEvent) => {
      if (isOutside(e.target as Node)) closeOther();
    };
    const scroll = (e: Event) => {
      if (!(e.target instanceof Node && ref.current?.contains(e.target))) closeOther();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("touchstart", down);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", closeOther);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("touchstart", down);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", closeOther);
    };
  }, [isOutside, onClose, focusEditor, ref]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      if (e.key === "Escape") e.stopPropagation();
      trigger.focus();
      onClose();
      return;
    }
    const active = document.activeElement;
    const group = active?.closest<HTMLElement>(GROUP_SEL) ?? null;
    if (group && ref.current?.contains(group) && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      focusNext(menuItems(group), active, e.key === "ArrowRight" ? 1 : -1);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    // The swatch group is a single stop in vertical navigation.
    const stops = menuItems(ref.current).filter((it) => {
      const g = it.closest(GROUP_SEL);
      return !g || menuItems(g)[0] === it;
    });
    focusNext(stops, group ? menuItems(group)[0] : active, e.key === "ArrowDown" ? 1 : -1);
  };

  // D-031 (b): focus moving outside the menu and its trigger closes it (focus already left, so leave it alone).
  const onBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (e.relatedTarget && isOutside(e.relatedTarget)) onClose();
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      aria-describedby={describedBy}
      className={PANEL}
      style={{ left: initial.left, top: initial.top, maxWidth: "calc(100vw - 16px)" }}
      onMouseDown={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      {children}
    </div>,
    document.body,
  );
}

/** A letter as a button's icon. */
const Glyph = ({ className, children }: { className: string; children: ReactNode }) => (
  <span aria-hidden="true" className={className}>
    {children}
  </span>
);

const Separator = () => <div aria-hidden="true" className="my-1 h-px bg-hairline" />;

interface Props {
  getView: () => EditorView | null;
  /** What `@` can name in the project's other files. */
  otherReferences?: () => Promise<string[]>;
  /** Families of the project's own fonts. */
  projectFonts?: string[];
  /** Scrolls the preview to this offset of the open file. */
  onShowInPreview?: (offset: number, getText: () => string) => void;
  /** Writes a comment for the others on the selection. */
  onComment?: () => void;
}

export function FormatBar({ getView, otherReferences, projectFonts = [], onShowInPreview, onComment }: Props) {
  const barRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [menu, setMenu] = useState<MenuState | null>(null);

  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showRefusal = useCallback((reason: string = "") => {
    clearTimeout(noticeTimer.current);
    setNotice(refusalMessage(reason));
    noticeTimer.current = setTimeout(() => setNotice(""), 3000);
  }, []);
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  useEffect(() => {
    const onRefused = (e: Event) => {
      const dom = getView()?.dom;
      if (dom && e.target instanceof Node && dom.contains(e.target)) showRefusal((e as CustomEvent<{ reason?: string }>).detail?.reason);
    };
    document.addEventListener("tp-format-refused", onRefused);
    return () => document.removeEventListener("tp-format-refused", onRefused);
  }, [getView, showRefusal]);

  const withView = useCallback(
    (fn: (v: EditorView) => void) => {
      const v = getView();
      if (!v) return;
      fn(v);
      v.focus();
    },
    [getView],
  );
  const runFormat = useCallback(
    (fn: FormatFn) =>
      withView((v) => {
        const r = applyFormat(v, fn);
        if (r.status === "refused") showRefusal(r.reason);
      }),
    [withView, showRefusal],
  );

  const panelRef = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const closeMenu = useCallback(() => setMenu(null), []);
  const focusEditor = useCallback(() => getView()?.focus(), [getView]);

  const pick = (fn: FormatFn) => {
    setMenu(null);
    runFormat(fn);
  };

  const openMenu = (kind: MenuKind, trigger: HTMLElement) => {
    if (menu?.kind === kind) {
      if (panelRef.current?.contains(document.activeElement)) focusEditor();
      setMenu(null);
      return;
    }
    const labels = kind === "ref" ? findLabels(getView()?.state.doc.toString() ?? "") : [];
    setMenu({ kind, trigger, labels });
    if (kind !== "ref") return;
    void otherReferences?.().then((names) => {
      const others = names.filter((n) => !labels.includes(n));
      if (others.length > 0) setMenu((m) => (m?.labels === labels ? { ...m, labels: [...labels, ...others].slice(0, MAX_LABELS) } : m));
    });
  };

  const onBarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>("button[data-cell]") ?? []);
    const focused = document.activeElement;
    if (!list.includes(focused as HTMLButtonElement)) return;
    if (e.key === "ArrowRight") focusNext(list, focused, 1);
    else if (e.key === "ArrowLeft") focusNext(list, focused, -1);
    else if (e.key === "Home") list[0].focus();
    else if (e.key === "End") list.at(-1)!.focus();
    else return;
    e.preventDefault();
  };

  let idx = 0;
  const cell = (
    label: string,
    key: string | null,
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => void,
    children: ReactNode,
    menuKind?: MenuKind,
  ) => {
    const i = idx++;
    const title = key ? `${label} (${key})` : label;
    return (
      <button
        type="button"
        data-cell=""
        aria-label={label}
        title={title}
        tabIndex={i === active ? 0 : -1}
        aria-haspopup={menuKind ? "menu" : undefined}
        aria-expanded={menuKind ? menu?.kind === menuKind : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onFocus={() => setActive(i)}
        onClick={onClick}
        className={cx(CELL, menuKind && TRIGGER)}
      >
        {children}
      </button>
    );
  };

  const formatCell = (label: string, key: string | null, fn: FormatFn, icon: ReactNode) =>
    cell(label, key, () => runFormat(fn), icon);
  const menuCell = (label: string, kind: MenuKind, letter: ReactNode) =>
    cell(
      label,
      null,
      (e) => openMenu(kind, e.currentTarget),
      <>
        {letter}
        <Chevron />
      </>,
      kind,
    );

  const menuItem = (label: ReactNode, fn: FormatFn, hint?: string) => (
    <button
      type="button"
      role="menuitem"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => pick(fn)}
      className={ITEM}
    >
      {label}
      {hint && <span className="text-[12px] text-subtle">{hint}</span>}
    </button>
  );

  const styleItems: Array<[string, FormatFn]> = [
    ["Strikethrough", strike],
    ["Highlight", highlight],
    ["Superscript", superscript],
    ["Subscript", subscript],
    ["Small caps", smallCaps],
  ];
  const headings: Array<[string, HeadingLevel, string]> = [
    ["Normal text", 0, ""],
    ["Heading 1", 1, "font-bold"],
    ["Heading 2", 2, "font-semibold"],
    ["Heading 3", 3, "font-medium"],
    ["Heading 4", 4, ""],
    ["Heading 5", 5, ""],
    ["Heading 6", 6, ""],
  ];

  let menuBody: ReactNode = null;
  let menuLabel = "";
  if (menu?.kind === "style") {
    menuLabel = "Text style";
    menuBody = (
      <>
        {styleItems.map(([l, fn]) => (
          <span key={l} className="contents">
            {menuItem(l, fn)}
          </span>
        ))}
        <Separator />
        <p aria-hidden="true" className="px-2.5 pt-1 text-[13px] leading-5 text-subtle">
          Text colour
        </p>
        <div role="group" aria-label="Text colour" className="flex gap-0.5 px-0.5">
          {TYPST_COLOURS.map((c) => (
            <button
              key={c}
              type="button"
              role="menuitem"
              aria-label={COLOURS[c].name}
              title={COLOURS[c].name}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick((s) => setTextColour(s, c))}
              className={SWATCH_BTN}
            >
              <span
                aria-hidden="true"
                className="size-3.5 rounded-full shadow-[inset_0_0_0_1px_var(--hairline)] pointer-coarse:size-4"
                style={{ backgroundColor: COLOURS[c].swatch }}
              />
            </button>
          ))}
        </div>
        <Separator />
        <p aria-hidden="true" className="px-2.5 pt-1 text-[13px] leading-5 text-subtle">
          Font
        </p>
        {[...new Set([...FONTS, ...projectFonts])].map((font) => (
          <span key={font} className="contents">
            {menuItem(<span><span className="sr-only">Font </span>{font}</span>, (s) => setFont(s, font))}
          </span>
        ))}
      </>
    );
  } else if (menu?.kind === "heading") {
    menuLabel = "Heading";
    menuBody = headings.map(([l, n, w]) => (
      <span key={n} className="contents">
        {menuItem(<span className={w}>{l}</span>, (s) => setHeading(s, n), headingShortcut(n))}
      </span>
    ));
  } else if (menu?.kind === "ref") {
    menuLabel = "Reference";
    menuBody = (
      <>
        {menuItem("Insert @", (s) => insertReference(s, null))}
        <Separator />
        {menu.labels.length === 0 ? (
          <>
            <p id={hintId} className="max-w-60 px-2.5 py-1.5 text-[13px] leading-5 text-subtle">
              No labels yet. Label a figure, then pick it here:
            </p>
            <p className="px-2.5 pb-1.5 font-mono text-[13px] leading-5 text-muted">
              #figure(rect(), caption: [A box]) &lt;box&gt;
            </p>
            <p className="max-w-60 px-2.5 py-1.5 text-[13px] leading-5 text-subtle">
              Headings need numbering before you can reference them:
            </p>
            <p className="px-2.5 pb-1.5 font-mono text-[13px] leading-5 text-muted">
              {'#set heading(numbering: "1.")'}
            </p>
          </>
        ) : (
          menu.labels.map((l) => (
            <span key={l} className="contents">
              {menuItem(<span className="min-w-0 truncate font-mono">@{l}</span>, (s) => insertReference(s, l))}
            </span>
          ))
        )}
      </>
    );
  }

  return (
    <div className="relative shrink-0">
    <div
      ref={barRef}
      role="toolbar"
      aria-label="Formatting"
      aria-orientation="horizontal"
      onKeyDown={onBarKeyDown}
      className="flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_right,#000_calc(100%_-_24px),transparent)]"
    >
      <div className={GROUP}>{menuCell("Text style", "style", <Glyph className="font-medium">Ag</Glyph>)}</div>
      <div className={GROUP}>
        {formatCell("Bold", shortcut("b"), bold, <Glyph className="font-bold">B</Glyph>)}
        {formatCell("Italic", shortcut("i"), italic, <Glyph className="font-mono font-medium italic">I</Glyph>)}
        {formatCell(
          "Underline",
          shortcut("u"),
          underline,
          <Glyph className="font-medium underline decoration-[1.5px] underline-offset-[2.5px]">U</Glyph>,
        )}
      </div>
      <div className={GROUP}>
        {menuCell("Heading", "heading", <Glyph className="font-semibold">H</Glyph>)}
        {formatCell(
          "Bullet list",
          null,
          (s) => toggleList(s, "-"),
          <svg {...ICON}>
            <path d="M6.5 4h7M6.5 8h7M6.5 12h7" />
            <circle cx="3" cy="4" r="1.1" fill="currentColor" stroke="none" />
            <circle cx="3" cy="8" r="1.1" fill="currentColor" stroke="none" />
            <circle cx="3" cy="12" r="1.1" fill="currentColor" stroke="none" />
          </svg>,
        )}
        {formatCell(
          "Numbered list",
          null,
          (s) => toggleList(s, "+"),
          <svg {...ICON}>
            <path d="M7 4h6.5M7 8h6.5M7 12h6.5" />
            <path d="M2.4 3.1 3.5 2.5v3.4" strokeWidth={1.2} />
            <path d="M2.3 10.6c.2-.6.7-.9 1.3-.9.7 0 1.2.4 1.2 1 0 .5-.3.8-.8 1.3l-1.6 1.5h2.5" strokeWidth={1.2} />
          </svg>,
        )}
        {formatCell(
          "Math",
          null,
          math,
          <svg {...ICON}>
            <path d="M11.75 4.75V3.5h-7.5L8.5 8l-4.25 4.5h7.5v-1.25" />
          </svg>,
        )}
        {formatCell(
          "Code",
          null,
          toggleRaw,
          <svg {...ICON}>
            <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
          </svg>,
        )}
        {menuCell("Reference", "ref", <Glyph className="font-medium">@</Glyph>)}
      </div>
      <div className={GROUP}>
        {cell(
          "Comment",
          shortcut("/"),
          () => withView(toggleCommentIsolated),
          <svg {...ICON}>
            <path d="M4.25 13 7.75 3M8.25 13l3.5-10" />
          </svg>,
        )}
        {onComment &&
          cell(
            "Comment on the selection",
            IS_MAC ? "⌥⌘M" : "Ctrl+Alt+M",
            onComment,
            <svg {...ICON}>
              <path d="M2.75 3.25h10.5v7.5H8l-2.75 2.5v-2.5h-2.5z" />
            </svg>,
          )}
        {onShowInPreview &&
          cell(
            "Show cursor in preview",
            null,
            () => {
              const v = getView();
              if (v) onShowInPreview(v.state.selection.main.head, () => v.state.doc.toString());
            },
            <svg {...ICON}>
              <path d="M2 8h7M6.5 5.5 9 8l-2.5 2.5M8 2.75h5.25v10.5H8" />
            </svg>,
          )}
      </div>
      <span aria-hidden="true" className="w-[18px] shrink-0" />
      {menu && (
        <Menu
          entries={menu.labels.length}
          label={menuLabel}
          trigger={menu.trigger}
          panelRef={panelRef}
          describedBy={menu.kind === "ref" && menu.labels.length === 0 ? hintId : undefined}
          onClose={closeMenu}
          focusEditor={focusEditor}
        >
          {menuBody}
        </Menu>
      )}
    </div>
      <div
        role="status"
        aria-live="polite"
        className={
          notice
            ? "absolute right-0 top-full z-30 mt-1 rounded-control border border-raised-edge bg-raised px-2 py-1 text-[12px] text-muted shadow-raised"
            : undefined
        }
      >
        {notice}
      </div>
    </div>
  );
}
