import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { toggleComment } from "@codemirror/commands";
import {
  TYPST_COLOURS,
  bold,
  findLabels,
  highlight,
  insertReference,
  italic,
  math,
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
  type TypstColour,
} from "./formatCommands";
import { refusalMessage } from "./refusalMessage";
import { applyFormatDetailed } from "./formatRun";
import { cx } from "@/components/ui/cx";

const IS_MAC = typeof navigator !== "undefined" && navigator.platform.includes("Mac");

function shortcut(key: string): string {
  return IS_MAC ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;
}
function headingShortcut(n: number): string {
  return IS_MAC ? `⌥⌘${n}` : `Ctrl+Alt+${n}`;
}

const SWATCH: Record<TypstColour, string> = {
  red: "#ff4136",
  orange: "#ff851b",
  green: "#2ecc40",
  blue: "#0074d9",
  purple: "#b10dc9",
  gray: "#aaaaaa",
};
const COLOUR_NAME: Record<TypstColour, string> = {
  red: "Red",
  orange: "Orange",
  green: "Green",
  blue: "Blue",
  purple: "Purple",
  gray: "Gray",
};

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
    <svg
      aria-hidden="true"
      viewBox="0 0 10 10"
      className="size-2.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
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
  onClose: () => void;
  focusEditor: () => void;
  children: ReactNode;
}

const GROUP_SEL = '[role="group"]';

function Menu({ label, trigger, panelRef: ref, describedBy, onClose, focusEditor, children }: MenuProps) {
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
    el.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [trigger, ref]);

  // D-031 (a): any non-escape, non-pick close sends focus to the editor only if focus is inside the menu.
  useEffect(() => {
    const closeOther = () => {
      if (ref.current?.contains(document.activeElement)) focusEditor();
      onClose();
    };
    const down = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || trigger.contains(t)) return;
      closeOther();
    };
    const scroll = (e: Event) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      closeOther();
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
  }, [trigger, onClose, focusEditor, ref]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      trigger.focus();
      onClose();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      trigger.focus();
      onClose();
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const group = active?.closest<HTMLElement>(GROUP_SEL) ?? null;
    if (group && ref.current?.contains(group) && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const sw = Array.from(group.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      const i = sw.indexOf(active as HTMLElement);
      const n = e.key === "ArrowRight" ? (i + 1) % sw.length : (i - 1 + sw.length) % sw.length;
      sw[n].focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    // The swatch group is a single stop in vertical navigation.
    const stops = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).filter(
      (it) => {
        const g = it.closest(GROUP_SEL);
        return !g || g.querySelector('[role="menuitem"]') === it;
      },
    );
    if (stops.length === 0) return;
    const cur = group ? (group.querySelector('[role="menuitem"]') as HTMLElement) : active;
    const i = stops.indexOf(cur as HTMLElement);
    const next = e.key === "ArrowDown" ? (i + 1) % stops.length : (i - 1 + stops.length) % stops.length;
    stops[next].focus();
  };

  // D-031 (b): focus moving outside the menu and its trigger closes it (focus already left, so leave it alone).
  const onBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    const to = e.relatedTarget as Node | null;
    if (!to) return;
    if (ref.current?.contains(to) || trigger.contains(to)) return;
    onClose();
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

const Separator = () => <div aria-hidden="true" className="my-1 h-px bg-hairline" />;

export function FormatBar({ getView }: { getView: () => EditorView | null }) {
  const barRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [menu, setMenu] = useState<MenuState | null>(null);

  const [notice, setNotice] = useState("");
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showRefusal = useCallback((reason: string = "") => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(refusalMessage(reason));
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null;
      setNotice("");
    }, 3000);
  }, []);
  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );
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
        const r = applyFormatDetailed(v, fn);
        if (r.status === "refused") showRefusal(r.reason);
      }),
    [withView, showRefusal],
  );

  const panelRef = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const closeMenu = useCallback(() => setMenu(null), []);
  const focusEditor = useCallback(() => getView()?.focus(), [getView]);

  const pick = (fn: () => void) => {
    setMenu(null);
    fn();
  };

  const openMenu = (kind: MenuKind, trigger: HTMLElement) => {
    if (menu?.kind === kind) {
      if (panelRef.current?.contains(document.activeElement)) focusEditor();
      setMenu(null);
      return;
    }
    const labels = kind === "ref" ? findLabels(getView()?.state.doc.toString() ?? "") : [];
    setMenu({ kind, trigger, labels });
  };

  const buttons = () => Array.from(barRef.current?.querySelectorAll<HTMLButtonElement>("button[data-cell]") ?? []);

  const onBarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    let n = -1;
    if (e.key === "ArrowRight") n = (i + 1) % list.length;
    else if (e.key === "ArrowLeft") n = (i - 1 + list.length) % list.length;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = list.length - 1;
    if (n < 0) return;
    e.preventDefault();
    list[n].focus();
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

  const menuItem = (label: ReactNode, onPick: () => void, hint?: string, cls?: string) => (
    <button
      type="button"
      role="menuitem"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => pick(onPick)}
      className={cx(ITEM, cls)}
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
  const headings: Array<[string, 0 | 1 | 2 | 3, string]> = [
    ["Normal text", 0, ""],
    ["Heading 1", 1, "font-bold"],
    ["Heading 2", 2, "font-semibold"],
    ["Heading 3", 3, "font-medium"],
  ];

  let menuBody: ReactNode = null;
  let menuLabel = "";
  if (menu?.kind === "style") {
    menuLabel = "Text style";
    menuBody = (
      <>
        {styleItems.map(([l, fn]) => (
          <span key={l} className="contents">
            {menuItem(l, () => runFormat(fn))}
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
              aria-label={COLOUR_NAME[c]}
              title={COLOUR_NAME[c]}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(() => runFormat((s) => setTextColour(s, c)))}
              className={SWATCH_BTN}
            >
              <span
                aria-hidden="true"
                className="size-3.5 rounded-full shadow-[inset_0_0_0_1px_var(--hairline)] pointer-coarse:size-4"
                style={{ backgroundColor: SWATCH[c] }}
              />
            </button>
          ))}
        </div>
      </>
    );
  } else if (menu?.kind === "heading") {
    menuLabel = "Heading";
    menuBody = headings.map(([l, n, w]) => (
      <span key={n} className="contents">
        {menuItem(<span className={w}>{l}</span>, () => runFormat((s) => setHeading(s, n)), headingShortcut(n))}
      </span>
    ));
  } else if (menu?.kind === "ref") {
    menuLabel = "Reference";
    menuBody = (
      <>
        {menuItem("Insert @", () => runFormat((s) => insertReference(s, null)))}
        <Separator />
        {menu.labels.length === 0 ? (
          <>
            <p id={hintId} className="max-w-60 px-2.5 py-1.5 text-[13px] leading-5 text-subtle">
              No labels in this file yet. Label a figure, then pick it here:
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
              {menuItem(<span className="min-w-0 truncate font-mono">@{l}</span>, () =>
                runFormat((s) => insertReference(s, l)),
              )}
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
      <div className={GROUP}>
        {cell(
          "Text style",
          null,
          (e) => openMenu("style", e.currentTarget),
          <>
            <span aria-hidden="true" className="font-medium">
              Ag
            </span>
            <Chevron />
          </>,
          "style",
        )}
      </div>
      <div className={GROUP}>
        {cell(
          "Bold",
          shortcut("b"),
          () => runFormat(bold),
          <span aria-hidden="true" className="font-bold">
            B
          </span>,
        )}
        {cell(
          "Italic",
          shortcut("i"),
          () => runFormat(italic),
          <span aria-hidden="true" className="font-mono font-medium italic">
            I
          </span>,
        )}
        {cell(
          "Underline",
          shortcut("u"),
          () => runFormat(underline),
          <span aria-hidden="true" className="font-medium underline decoration-[1.5px] underline-offset-[2.5px]">
            U
          </span>,
        )}
      </div>
      <div className={GROUP}>
        {cell(
          "Heading",
          null,
          (e) => openMenu("heading", e.currentTarget),
          <>
            <span aria-hidden="true" className="font-semibold">
              H
            </span>
            <Chevron />
          </>,
          "heading",
        )}
        {cell(
          "Bullet list",
          null,
          () => runFormat((s) => toggleList(s, "-")),
          <svg {...ICON}>
            <path d="M6.5 4h7M6.5 8h7M6.5 12h7" />
            <circle cx="3" cy="4" r="1.1" fill="currentColor" stroke="none" />
            <circle cx="3" cy="8" r="1.1" fill="currentColor" stroke="none" />
            <circle cx="3" cy="12" r="1.1" fill="currentColor" stroke="none" />
          </svg>,
        )}
        {cell(
          "Numbered list",
          null,
          () => runFormat((s) => toggleList(s, "+")),
          <svg {...ICON}>
            <path d="M7 4h6.5M7 8h6.5M7 12h6.5" />
            <path d="M2.4 3.1 3.5 2.5v3.4" strokeWidth={1.2} />
            <path d="M2.3 10.6c.2-.6.7-.9 1.3-.9.7 0 1.2.4 1.2 1 0 .5-.3.8-.8 1.3l-1.6 1.5h2.5" strokeWidth={1.2} />
          </svg>,
        )}
        {cell(
          "Math",
          null,
          () => runFormat(math),
          <svg {...ICON}>
            <path d="M11.75 4.75V3.5h-7.5L8.5 8l-4.25 4.5h7.5v-1.25" />
          </svg>,
        )}
        {cell(
          "Code",
          null,
          () => runFormat(toggleRaw),
          <svg {...ICON}>
            <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
          </svg>,
        )}
        {cell(
          "Reference",
          null,
          (e) => openMenu("ref", e.currentTarget),
          <>
            <span aria-hidden="true" className="font-medium">
              @
            </span>
            <Chevron />
          </>,
          "ref",
        )}
      </div>
      <div className={GROUP}>
        {cell(
          "Comment",
          shortcut("/"),
          () =>
            withView((v) => {
              toggleComment(v);
            }),
          <svg {...ICON}>
            <path d="M4.25 13 7.75 3M8.25 13l3.5-10" />
          </svg>,
        )}
      </div>
      <span aria-hidden="true" className="w-[18px] shrink-0" />
      {menu && (
        <Menu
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
