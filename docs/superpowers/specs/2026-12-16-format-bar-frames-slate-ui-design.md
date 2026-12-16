> Design reference from the 2026-12-16 build. Paths under `/private/tmp/...` (mocks, comps, screenshots) were working files and are not kept; the text is the source.

# UI design: format bar, pane frames and Slate

Date: 2026-12-16. Author: product design. For the root planner of `fun-ui-templates`.

Sections 1, 2 and 3 replace the visual parts of D-005, D-006 and D-008 in `docs/superpowers/specs/2026-12-16-format-bar-themes-templates-decisions.md`. Everything
in those decisions about commands, keyboard handling, portals, ARIA roles and data attributes stays as
drafted. Where a visual decision needs a behaviour or markup change, the line starts with **Behaviour:**
and section 6 lists them all.

How this was checked: I built a static HTML mock with exactly these values and rendered it in Chromium on
macOS (through Aside) at 1x and 2x, in Paper light, Paper dark, Slate light and Slate dark, plus a 390 px
touch layout. The mock is plain CSS, so the Tailwind class strings below have not been through the build.
Two of them use arbitrary properties and are marked "check in the build".

- Mock: `/private/tmp/claude-501/s/362332880261/scratchpad/design/mock/index.html` (with `tokens.css` next to it)
- Screenshots: `/private/tmp/claude-501/s/362332880261/scratchpad/design/shots/`
- Contrast script: `/private/tmp/claude-501/s/362332880261/scratchpad/design/final.py`

The mock and screenshots are a reference for proportions and colour. Where they differ from this file,
this file wins.

---

## 1. Format bar (replaces "Look", "Glyphs" and the menu classes in D-005)

The bar is a quiet strip of bordered surface groups sitting directly on the ground colour. It uses tokens
only, so it needs no per-palette or per-mode rules. The only literal colours are the six text-colour
swatches, which show Typst's own output colours.

### 1.1 Sizes

| Part | Mouse or trackpad | Touch (`pointer-coarse`) |
|---|---|---|
| Bar height | 28 px. It has no height of its own: it is as tall as its groups | 46 px |
| Space above and below the bar | 8 px above (the pane's `p-2`), 8 px below (`gap-2`) | same |
| Gap between groups | 6 px | 6 px |
| Group | 28 px tall including its 1 px border, radius 6 px | 46 px tall |
| Cell (one button) | 26 px tall, at least 28 px wide, 6 px side padding | 44 px tall, at least 44 px wide |
| Divider between cells | 1 px hairline | same |
| Letter glyphs | 13 px | 15 px |
| Drawn icons | 16 px box, 1.5 px stroke | 18 px box |
| Menu chevron | 10 px box, 1.5 px stroke | same |

### 1.2 Classes

**Bar** (the `role="toolbar"` element):

```
flex shrink-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_right,#000_calc(100%_-_24px),transparent)]
```

- No `h-9`, no `pointer-coarse:h-12`, no background, no border.
- The scrollbar is hidden. A classic scrollbar (Windows, Linux) would otherwise fill half of a 28 px bar.
- The mask fades the last 24 px of the bar to transparent. When the groups fit, the fade covers empty
  space and nothing shows. When they do not fit, the cut-off group fades out, which is the cue that the
  row scrolls. Check in the build: the compiled CSS must be
  `mask-image: linear-gradient(to right, #000 calc(100% - 24px), transparent)` (with the `-webkit-` form
  too if the build's browser targets need it).
- **Behaviour (markup only):** the bar's last child is a spacer,
  `<span aria-hidden="true" className="w-[18px] shrink-0" />`. With the 6 px gap it makes 24 px, so the
  last group can scroll clear of the fade.

**Group:**

```
flex h-7 shrink-0 items-stretch divide-x divide-hairline rounded-control border border-hairline bg-surface pointer-coarse:h-[46px]
```

- No `overflow-hidden`. The end cells carry the inner radius instead (below), so nothing needs clipping.
- Every button is a direct child of its group. Menus are portalled, so triggers need no wrapper.

**Cell** (every button in the bar, menu triggers included):

```
inline-flex min-w-7 items-center justify-center px-1.5 text-[13px] leading-none text-muted select-none
first:rounded-l-[calc(var(--radius-control)-1px)] last:rounded-r-[calc(var(--radius-control)-1px)]
hover:bg-ink/[.06] hover:text-ink active:bg-ink/[.10] active:text-ink
focus-visible:text-ink focus-visible:outline-offset-[-2px]
pointer-coarse:min-w-11 pointer-coarse:text-[15px]
```

- No height class: `items-stretch` on the group makes each cell 26 px (44 px on touch).
- No transition and no press transform. Hover and press change the fill at once, like the other ghost
  controls in the editor chrome. A scale or shift would knock the dividers out of line.

**Menu trigger** (Ag, H, @) adds:

```
gap-0.5 pl-2 pr-1.5 aria-expanded:bg-ink/[.08] aria-expanded:text-ink
```

### 1.3 Glyphs

Letters are live text in a `<span aria-hidden="true">`. Icons are inline SVG. All glyphs take the cell's
colour (`currentColor`).

| Control | Kind | Exact glyph |
|---|---|---|
| Text style | letters | `Ag`, class `font-medium`, followed by the chevron |
| Bold | letter | `B`, class `font-bold` |
| Italic | letter | `I`, class `font-mono font-medium italic` |
| Underline | letter | `U`, class `font-medium underline decoration-[1.5px] underline-offset-[2.5px]` |
| Heading | letter | `H`, class `font-semibold`, followed by the chevron |
| Bullet list | icon | below |
| Numbered list | icon | below |
| Math | icon | a drawn sigma, below |
| Raw / code | icon | below |
| Reference | letter | `@`, class `font-medium`, followed by the chevron |
| Comment | icon | two slashes, below |

The letters use the UI font (they inherit `font-sans`), except the italic `I`. A sans-serif italic capital
I is a bare slanted stroke and reads as a slash. The mono `I` has slab serifs in every font of the
`font-mono` stack, and it is the same face in which the code card below shows `_emphasis_`.

Every icon: `aria-hidden="true" viewBox="0 0 16 16" className="size-4 pointer-coarse:size-[18px]"
fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"`.

| Icon | Contents |
|---|---|
| Bullet list | `<path d="M6.5 4h7M6.5 8h7M6.5 12h7" />` and three dots `<circle cx="3" cy="4" r="1.1" fill="currentColor" stroke="none" />`, the same at `cy="8"` and `cy="12"` |
| Numbered list | `<path d="M7 4h6.5M7 8h6.5M7 12h6.5" />`, then with `strokeWidth="1.2"`: `<path d="M2.4 3.1 3.5 2.5v3.4" />` and `<path d="M2.3 10.6c.2-.6.7-.9 1.3-.9.7 0 1.2.4 1.2 1 0 .5-.3.8-.8 1.3l-1.6 1.5h2.5" />` |
| Math (sigma) | `<path d="M11.75 4.75V3.5h-7.5L8.5 8l-4.25 4.5h7.5v-1.25" />` |
| Raw / code | `<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />` |
| Comment | `<path d="M4.25 13 7.75 3M8.25 13l3.5-10" />` |
| Chevron | `viewBox="0 0 10 10" className="size-2.5"`, same stroke attributes, `<path d="M2.25 3.75 5 6.5l2.75-2.75" />`. It does not grow on touch |

### 1.4 States

| State | Look |
|---|---|
| Rest | glyph `muted`, cell transparent on the group's `surface` |
| Hover (devices that hover) | cell fill ink at 6 %, glyph `ink` |
| Pressed (`:active`) | cell fill ink at 10 %, glyph `ink` |
| Menu open (`aria-expanded="true"`) | cell fill ink at 8 %, glyph `ink`. This is the same "on" fill as the History button and the segmented controls |
| Keyboard focus (`:focus-visible`) | the app's 2 px accent ring, drawn inside the cell (offset -2 px), glyph `ink`. The ring follows the end cells' radius |
| Disabled | there is none. Read-only editors do not render the bar. Do not style a disabled state |
| Active formatting | there is none. The buttons are commands, not toggles, so B does not light up inside bold text |

### 1.5 Menus

One recipe for all three menus. It is the file tree context menu's recipe (`FileTree.tsx`), so the app
keeps a single command-menu look.

**Panel:**

```
fixed z-50 min-w-44 max-w-72 max-h-80 overflow-y-auto overscroll-contain rounded-card border border-raised-edge bg-raised p-1 shadow-raised
```

- 4 px below the trigger, left edges aligned (as drafted). No open or close animation, like the More menu.
- No visible title. "Text style" is the menu's accessible name only.

**Item** (`role="menuitem"`):

```
flex h-8 w-full items-center justify-between gap-6 rounded-control px-2.5 text-left text-[13px] text-ink hover:bg-ink/[.06] focus-visible:bg-ink/[.06] focus-visible:outline-offset-[-2px] pointer-coarse:h-11
```

- 32 px rows, 44 px on touch.
- Keyboard focus shows the 6 % fill and the accent ring inside the row. A menu opened with the mouse
  shows no ring on its first item; only the hovered row is filled.

**Shortcut hint** (H menu), the item's second child: `<span className="text-[12px] text-subtle">`.
Text: `⌥⌘0` to `⌥⌘3` on Mac, `Ctrl+Alt+0` to `Ctrl+Alt+3` elsewhere.

**H menu labels:** "Normal text" (no weight class), "Heading 1" `font-bold`, "Heading 2" `font-semibold`,
"Heading 3" `font-medium`. Same size for all, so the rows stay equal.

**Separator:** `<div aria-hidden="true" className="my-1 h-px bg-hairline" />`.

**Ag menu:** the five style items, a separator, then:

- Caption: `<p className="px-2.5 pt-1 text-[13px] leading-5 text-subtle">Text colour</p>`.
- Swatch row: `<div className="flex gap-0.5 px-0.5">` holding six buttons in the order red, orange,
  green, blue, purple, gray.
- Swatch button:
  `inline-flex size-8 items-center justify-center rounded-control hover:bg-ink/[.06] focus-visible:bg-ink/[.06] focus-visible:outline-offset-[-2px] pointer-coarse:size-11`.
- Dot inside it:
  `<span aria-hidden="true" className="size-3.5 rounded-full shadow-[inset_0_0_0_1px_var(--hairline)] pointer-coarse:size-4" style={{ backgroundColor }} />`
  with `#ff4136`, `#ff851b`, `#2ecc40`, `#0074d9`, `#b10dc9`, `#aaaaaa`.
- No "selected" swatch. The panel ends up about 216 px wide (288 px on touch) because of this row.

**@ menu:** "Insert @" first, a separator, then one item per label.

- Label item text is `@` plus the label name, in `<span className="min-w-0 truncate font-mono">`.
- With no labels, the separator is followed by the hint instead of items:
  `<p className="max-w-60 px-2.5 py-1.5 text-[13px] leading-5 text-subtle">No labels in this file yet. Add one after a heading:</p>`
  and under it `<p className="px-2.5 pb-1.5 font-mono text-[13px] leading-5 text-muted">= Intro &lt;intro&gt;</p>`.
- Long lists scroll inside the panel (`max-h-80`).

### 1.6 Touch screens and narrow panes

- The classes above already cover it. Size follows the pointer type, not the window width, as everywhere
  else in the editor chrome. A narrow desktop pane keeps the 28 px bar; a phone gets the 46 px bar.
- The bar is always one row. It scrolls sideways with no scrollbar and fades at its right edge. On a
  375 px phone the first two groups show in full and the third fades out.
- Hover fills do not stick on touch (Tailwind's `hover:` only applies on devices that hover). The pressed
  fill gives the tap feedback.
- Menus use 44 px rows and 44 px swatch cells and stay clamped to the viewport as drafted.

### 1.7 EditorPanel

As drafted, unchanged:

- Root: `flex h-full w-full flex-col gap-2`.
- Code card: `min-h-0 flex-1 overflow-hidden rounded-card border border-hairline bg-surface`.
- Editor theme: `"&": { height: "100%", borderRadius: "calc(var(--radius-card) - 1px)" }`, so the
  editor's inside focus ring follows the card's corners.

---

## 2. Pane frames (replaces the visual values in D-006)

The editor area becomes two cards on the ground colour with one 8 px gutter everywhere: 8 px from the
toolbar line, from the file tree line, from the window edges, and between the cards.

| Element | Decision |
|---|---|
| Gutter | 8 px (`p-2` on both panes; the handle between them is the 8 px gap) |
| Code card | `rounded-card` (8 px), `border border-hairline`, `bg-surface` |
| Compiler output card | exactly the code card's recipe. It is 8 px below the code card |
| Preview frame | `rounded-card` (8 px), `bg-well`, no border |
| Page | white, `box-shadow: var(--shadow-page)` (ring plus a soft shadow, section 3) |
| Resize handles | 8 px wide and see-through, with a small grip in the middle |

The frame takes the existing `well` token. In light modes it is a little darker than the ground and in
dark modes a little lighter, and in all four themes it is clearly not the ground (1.11 to 1.18 to 1).
That difference is the whole frame, so it gets no border. The code card keeps the hairline border
because surface and ground are close (1.06 to 1.14 to 1).

The frame's top edge lines up with the top of the format bar, not with the code card. That is intended:
the preview has no bar of its own in this release.

### EditorLayout.tsx (class-level edits)

- Editor `Panel`: `className={cx("p-2", !narrow && "pr-0", hideCode && "hidden")}` (as drafted).
- Preview `Panel`: `className={cx("p-2", !narrow && "pl-0", hidePreview && "hidden")}` (as drafted).
- Both handles (code/preview and code/compiler output): `variant="gutter"` (as drafted).
- Compiler output wrapper: `h-full overflow-hidden rounded-card border border-hairline bg-surface` (as
  drafted).
- New: the "Select a file to edit" placeholder becomes a card too, so the layout does not change shape
  when a file opens. Its `Panel` gets `className="p-2"` and its div becomes
  `flex h-full items-center justify-center rounded-card border border-hairline bg-surface text-[13px] text-subtle`.
- The history view, the sidebar and the loading screens are untouched.

### ResizeHandle.tsx, `variant="gutter"`

`"line"` stays the default and keeps today's look.

Handle element:

```
group shrink-0 bg-transparent focus-visible:outline-hidden
+ (hidden ? "hidden" : "flex items-center justify-center")
+ (orientation === "vertical" ? "w-2" : "h-2")
```

Grip, the handle's only child, `<span aria-hidden="true" />`:

```
rounded-full bg-hairline
group-data-[resize-handle-state=hover]:bg-control
group-data-[resize-handle-state=drag]:bg-accent
group-focus-visible:bg-accent
+ vertical:   "h-8 w-0.5 group-focus-visible:h-12 group-focus-visible:w-1"
+ horizontal: "h-0.5 w-8 group-focus-visible:h-1 group-focus-visible:w-12"
```

| State | Grip |
|---|---|
| Rest | 2 x 32 px, hairline colour. Faint, but it is there, like typst.app's |
| Hover | 2 x 32 px, `control` |
| Drag | 2 x 32 px, `accent` |
| Keyboard focus | 4 x 48 px, `accent`. The global outline is hidden on this element (`outline-hidden`, which still shows in forced-colours mode), because a ring around an 8 px strip as tall as the pane looks broken. The grip is the focus indicator (accent on ground is at least 5.6 to 1 in all four themes) |

No transitions.

**Behaviour:** for the gutter variant use `hitAreaMargins={{ coarse: 15, fine: 2 }}`. The handle is now
8 px wide, so 2 px either side keeps the 12 px hit area the Paper spec asks for. With today's 5.5 px it
would be 19 px and reach into the code card's scrollbar.

### PreviewPanel.tsx

- Scroll container: `h-full w-full overflow-auto rounded-card bg-well focus-visible:outline-offset-[-2px]`
  (adds `rounded-card` only).
- Page: `boxShadow: "var(--shadow-page, 0 0 0 1px var(--hairline))"` (as drafted).
- `PADDING` (24) and `PAGE_GAP` (16) stay. The shadow reaches 20 px below a page and 12 px to each side,
  so it stays inside the padding and is never clipped at 100 %.
- The overlays (Error, zoom, page count) need no change. They are positioned from the section, which is
  now inside the pane's padding, so they sit 12 px inside the frame.

---

## 3. Slate tokens and `--shadow-page` (replaces D-008)

`tokens.css` keeps every existing value. Add one line to each Paper block and add the two Slate blocks.
Update the header comment to mention `data-palette`.

### 3.1 Page shadow

One recipe in all four themes: the existing 1 px ring, a tight contact shadow, and a wide soft shadow
that falls below the page.

Add inside the Paper light block (`:root, [data-theme="light"]`):

```css
--shadow-page: 0 0 0 1px var(--hairline), 0 1px 2px rgb(31 27 22 / 0.05), 0 8px 20px -8px rgb(31 27 22 / 0.16);
```

Add inside the Paper dark block (`[data-theme="dark"]`):

```css
--shadow-page: 0 0 0 1px var(--hairline), 0 1px 2px rgb(0 0 0 / 0.25), 0 8px 20px -8px rgb(0 0 0 / 0.45);
```

Dark modes get a real shadow here even though `--shadow-raised` is `none` there. Menus in dark mode sit
on something their own colour, where a shadow does nothing. The page is white on a mid-dark frame, where
the shadow is visible and softens the hard white edge.

### 3.2 Slate light

Selector: `[data-palette="slate"][data-theme="light"], [data-palette="slate"] [data-theme="light"]`

```css
color-scheme: light;

--ground: #eef0f3;
--surface: #ffffff;
--raised: #ffffff;
--well: #dfe3e8;
--ink: #1a1e24;
--on-ink: #ffffff;
--muted: #49515b;
--subtle: #59616c;
--hairline: rgb(26 30 36 / 0.12); /* ink #1a1e24 at 12% */
--control: #7c848e;
--accent: #076874;
--danger: #b3241f;
--success: #1b6c36;
--warning: #845500;
--selection: #cde9ef;
--diff-add: #e0f2e4;
--diff-remove: #fbe6e4;

--syntax-keyword: #a92963;
--syntax-string: var(--success);
--syntax-comment: var(--subtle);
--syntax-fn: #335ab4;

--shadow-raised: 0 1px 2px rgb(26 30 36 / 0.06), 0 8px 24px -6px rgb(26 30 36 / 0.16);
--raised-edge: rgb(26 30 36 / 0.10);
--shadow-page: 0 0 0 1px var(--hairline), 0 1px 2px rgb(26 30 36 / 0.05), 0 8px 20px -8px rgb(26 30 36 / 0.18);
```

### 3.3 Slate dark

Selector: `[data-palette="slate"][data-theme="dark"], [data-palette="slate"] [data-theme="dark"]`

```css
color-scheme: dark;

--ground: #14181d;
--surface: #1b2025;
--raised: #272c32;
--well: #22272d;
--ink: #e4e8ed;
--on-ink: #14181d;
--muted: #a9b2be;
--subtle: #959fac;
--hairline: rgb(228 232 237 / 0.14); /* ink #e4e8ed at 14% */
--control: #6b7480;
--accent: #5ecad8;
--danger: #f58c7f;
--success: #86d29b;
--warning: #e9b860;
--selection: #224349;
--diff-add: #193220;
--diff-remove: #3f2221;

--syntax-keyword: #f193b7;
--syntax-string: var(--success);
--syntax-comment: var(--subtle);
--syntax-fn: #8eb1f1;

--shadow-raised: none;
--raised-edge: var(--hairline);
--shadow-page: 0 0 0 1px var(--hairline), 0 1px 2px rgb(0 0 0 / 0.25), 0 8px 20px -8px rgb(0 0 0 / 0.45);
```

### 3.4 What makes Slate its own palette

Sizes, radii, fonts and layout are shared with Paper. These are the colour decisions that keep Slate from
being Paper with the hue turned.

| Decision | Paper | Slate |
|---|---|---|
| Neutrals | warm (hue about 75), cream surface | one cool ramp (OKLCH hue about 255, chroma 0.005 to 0.022), pure white surface |
| Accent | blue | teal, hue 208, the hue of Typst's own `#239dad`, darkened or lightened until it passes on every background |
| Selection | pale blue | tinted with the accent: pale teal in light, deep teal in dark |
| Functions and labels | teal (the accent is blue) | blue (the accent is teal). In both palettes the accent stays out of the code, so it always means focus, link or drag |
| Keywords | rust | rose red. With blue functions and green strings this follows Typst's default code highlighting (keywords `#d73a49`, functions `#4b69c6`, strings `#298e0d`; recalled from Typst's source, not re-checked today), shifted in lightness until each passes |
| Raised edge, light | none, shadow only | a 1 px edge (ink at 10 %) plus the shadow. Menus on a white card stay crisp; Paper stays soft |
| Dark ladder | well and raised are nearly the same colour | ground < surface < well < raised, each step visible, so the zoom control and page count stand off the frame |
| Primary button text | cream (the ground colour) | white |

Construction, for the reviewer (OKLCH L, C, hue of the chosen hex):

| Token | Light | Dark |
|---|---|---|
| ground | 0.954, 0.005, 258 | 0.207, 0.012, 254 |
| surface | white | 0.241, 0.012, 248 |
| well | 0.914, 0.008, 254 | 0.270, 0.013, 253 |
| raised | white | 0.291, 0.013, 253 |
| ink | 0.234, 0.013, 258 | 0.929, 0.008, 254 |
| muted | 0.432, 0.019, 254 | 0.760, 0.020, 256 |
| subtle | 0.490, 0.020, 256 | 0.699, 0.022, 255 |
| control | 0.610, 0.018, 254 | 0.556, 0.022, 256 |
| accent | 0.474, 0.080, 209 | 0.781, 0.101, 207 |
| danger | 0.500, 0.180, 28 | 0.750, 0.130, 28 |
| success | 0.470, 0.115, 150 | 0.800, 0.109, 152 |
| warning | 0.490, 0.105, 72 | 0.809, 0.120, 80 |
| selection | 0.915, 0.031, 212 | 0.360, 0.040, 211 |
| syntax-keyword | 0.500, 0.170, 358 | 0.770, 0.120, 356 |
| syntax-fn | 0.490, 0.150, 264 | 0.759, 0.100, 262 |

Within a mode the chromatic colours sit in one narrow lightness band (0.47 to 0.50 in light, 0.75 to 0.81
in dark), so no one colour shouts.

---

## 4. Changes from the drafts, and why

### D-005 (format bar)

1. **Bar 28 px, not 36 px with 30 px groups.** The draft's `h-9` bar with `h-7` buttons plus borders left
   3 px of slack above and below, on top of the 8 px gutters. Now the bar is exactly its groups, so the
   rhythm is 8, 28, 8, the same 8 px as every other gap in the frame. 28 px is about what the typst.app
   reference shows, and a clear step down from the 32 px toolbar buttons.
2. **Gap between groups 6 px, not 8 px.** It matches the toolbar's `gap-1.5`, and the groups read as one
   strip, not four tiles.
3. **Glyphs are `muted` at rest and `ink` on hover, focus, press and open.** Eleven ink glyphs in a row
   compete with the code underneath. Muted is at least 6 to 1 on the surface in all four themes and is
   the idiom the segmented controls and the back link already use.
4. **Focus ring drawn inside the cell.** The global ring sits 2 px outside the element. The draft's
   `overflow-hidden` groups and the bar's `overflow-x-auto` would both clip it.
5. **Groups lose `overflow-hidden`; the end cells carry the radius.** Needed for the hover fill and ring
   to follow the corners.
6. **Hidden scrollbar, right-edge fade and a trailing spacer.** Plain `overflow-x-auto` shows a 15 px
   scrollbar in a 28 px bar on Windows and Linux, and gives no hint of more buttons on a phone.
7. **Touch: 46 px groups (44 px cells plus the border), 15 px letters, 18 px icons.** Same 46 px as the
   segmented controls on touch. The draft's 13 px glyphs look lost in a 44 px cell.
8. **Italic `I` in the mono font.** In the UI font it is a slanted stroke and reads as a slash.
9. **`Ag` at 13 px medium, not 12 px; `H` semibold; underline 1.5 px thick, 2.5 px below.** One size for
   all letters, and 12 px is the system's floor for meta text, not for controls.
10. **Sigma is drawn, not typed.** It sits between drawn icons, and a font glyph's weight and height
    change with every operating system. The spec lists it as a letter; the look is still a sigma.
11. **Icon stroke 1.5, not 1.6.** In a 16 px box this matches the weight of the medium letters.
12. **Comment is two slashes, not a speech bubble.** A speech bubble says "add a review comment" (which,
    as far as I recall, is what it does in typst.app). Here the button comments out lines with `//`, and
    its shortcut is Mod-/. The glyph now shows what the button does. If the owner wants the bubble for
    likeness, it is a one-path swap:
    `<path d="M3.5 3h9A1.5 1.5 0 0 1 14 4.5v5a1.5 1.5 0 0 1-1.5 1.5H8l-3 2.75V11H3.5A1.5 1.5 0 0 1 2 9.5v-5A1.5 1.5 0 0 1 3.5 3Z" />`.
13. **Menu rows use the file tree context menu's recipe** (32 px, `px-2.5`, `rounded-control`), plus
    defined shortcut hints, caption, swatch cells, a width cap and a scroll cap. The draft gave the panel
    only.
14. **Pressed, open and "no disabled, no active" states are defined.** The draft had hover only.

### D-006 (pane frames)

1. **The grip is visible at rest** (hairline colour). The draft and the spec made the handle invisible
   until hover. The owner's reference shows a thin grip, and a faint one tells people the gap can be
   dragged.
2. **Keyboard focus on the handle is a larger accent grip, with the outline switched off.** The draft
   did not say; the global ring around an 8 px wide, full-height strip overlaps both cards.
3. **Hit area 12 px for the gutter handle** (behaviour, section 6).
4. **The "Select a file" placeholder becomes a card.** The draft left it full-bleed, so the main area
   would change from an edge-to-edge panel to floating cards when a file opens.
5. Kept as drafted: 8 px gutter, 8 px radius, hairline border on the code and output cards, borderless
   `bg-well` frame, output card matching the code card.

### D-008 (tokens)

1. **Page shadow reshaped:** contact layer 0.05 (was 0.06), soft layer `0 8px 20px -8px` at 0.16 for
   Paper and 0.18 for Slate (was `0 6px 16px -6px` at 0.18). It is a little wider and lighter, closer to
   the "very soft" shadow in the reference. Dark modes get two layers at 0.25 and 0.45 (was one at 0.55),
   which no longer turns the 16 px gap between pages black.
2. **Keyword is rose red (`#a92963` / `#f193b7`), not violet (`#6d28d9` / `#c4a7ff`).** The Paper system
   rules out violet across the app ("No violet anywhere"), violet-700 on cool grey is the stock look of
   generated UIs, and Typst's own keyword colour is red. The rose sits 30 degrees of hue away from
   `danger` (32 in dark), which marks invalid syntax. Paper's rust and crimson are 21 apart in light and
   34 in dark.
3. **Functions are blue (`#335ab4` / `#8eb1f1`), not the accent teal.** See 3.4: the accent stays out of
   the code, as in Paper.
4. **Well is deeper in light (`#dfe3e8`, was `#e3e6eb`).** Against the ground it goes from 1.09 to 1.12
   to 1, a little more than Paper's 1.11. The frame is the thing the owner asked for, so it should not
   be the faintest element on screen.
5. **Selection is teal-tinted (`#cde9ef` / `#224349`), not blue-grey (`#d3e3ee` / `#34404d`).**
6. **Slate light gets a visible raised edge**, and its `--shadow-raised` contact layer drops to 0.06.
7. **Slate dark ladder re-ordered:** raised `#272c32` is now lighter than well `#22272d` (the draft had
   them 1.02 to 1 apart with raised barely lighter), and the neutrals carry a little more blue
   (chroma 0.012, was 0.009).
8. **Small retunes on the same hues:** ink `#1a1e24`, muted `#49515b`, subtle `#59616c` (darker, to hold
   4.86 on the deeper well), control `#7c848e` / `#6b7480` (3.31 and 3.46 at the tightest, close to
   Paper's 3.23 and 3.12; the draft's were 3.60 and 3.62, heavier than Paper's borders), accent
   `#076874` / `#5ecad8`, danger `#b3241f` / `#f58c7f`, success `#1b6c36` / `#86d29b`, warning
   `#845500` / `#e9b860`, diff rows `#e0f2e4` `#fbe6e4` / `#193220` `#3f2221`.
9. **On-ink is white in Slate light** (was the ground colour).

---

## 5. Contrast

Method: WCAG 2.x. Each sRGB channel c (0 to 1) becomes c / 12.92 if c <= 0.03928, else
((c + 0.055) / 1.055) ^ 2.4. L = 0.2126 R + 0.7152 G + 0.0722 B. Ratio = (L1 + 0.05) / (L2 + 0.05) with
L1 the lighter. Ratios below are cut to two decimals, never rounded up. The script reproduces the ratios
printed in the approved spec for the draft palette (ink 14.51, muted 6.93, subtle 5.11, accent 5.42), so
it measures the same way.

Every pair D-009 enforces passes in all four themes. The tightest Slate pairs are subtle on well in
light (4.86) and syntax-fn on selection in dark (4.93). The existing Paper tokens pass the new test as
they are; their tightest pairs are syntax-fn on selection in light (4.80) and subtle on well in dark
(4.77).

### Paper light

| Token | Value | on ground | on surface | on raised | on well | min |
|---|---|---|---|---|---|---|
| ink | `#1f1b16` | 15.46 | 16.85 | 16.85 | 13.91 | 13.91 |
| muted | `#5c544a` | 6.72 | 7.32 | 7.32 | 6.04 | 6.04 |
| subtle | `#6b6257` | 5.40 | 5.88 | 5.88 | 4.86 | 4.86 |
| accent | `#1d5fa8` | 5.82 | 6.35 | 6.35 | 5.24 | 5.24 |
| danger | `#a8202b` | 6.52 | 7.11 | 7.11 | 5.87 | 5.87 |
| success | `#2f6b3a` | 5.77 | 6.29 | 6.29 | 5.19 | 5.19 |
| warning | `#8a5a00` | 5.35 | 5.83 | 5.83 | 4.81 | 4.81 |
| syntax-keyword | `#8a3b12` | 6.98 | 7.61 | 7.61 | 6.28 | 6.28 |
| syntax-string (= success) | `#2f6b3a` | 5.77 | 6.29 | 6.29 | 5.19 | 5.19 |
| syntax-fn | `#0f6a6a` | 5.76 | 6.28 | 6.28 | 5.18 | 5.18 |
| syntax-comment (= subtle) | `#6b6257` | 5.40 | 5.88 | 5.88 | 4.86 | 4.86 |

| Pair | Ratio | Needs |
|---|---|---|
| ink on selection | 12.89 | 4.5 |
| syntax-string on selection | 4.81 | 4.5 |
| syntax-fn on selection | 4.80 | 4.5 |
| on-ink on ink | 15.46 | 4.5 |
| ink on diff-add | 14.56 | 4.5 |
| ink on diff-remove | 14.24 | 4.5 |
| control on ground | 3.23 | 3 |
| control on surface | 3.52 | 3 |

Not enforced, for information: syntax-keyword on selection 5.82, syntax-comment on selection 4.50, danger on selection 5.44, accent on selection 4.86, control on well 2.90, control on raised 3.52, well against ground 1.11, surface against ground 1.08, raised against surface 1.00, raised against well 1.21, selection against surface 1.30, page white on well 1.23.

Relative luminance: ground 0.8987, surface 0.9835, raised 0.9835, well 0.8031, ink 0.0113, on-ink 0.8987, muted 0.0911, subtle 0.1255, control 0.2434, accent 0.1127, danger 0.0953, success 0.1143, warning 0.1272, selection 0.7409, diff-add 0.8435, diff-remove 0.8235, syntax-keyword 0.0857, syntax-fn 0.1145.

### Paper dark

| Token | Value | on ground | on surface | on raised | on well | min |
|---|---|---|---|---|---|---|
| ink | `#ede7dd` | 14.38 | 13.46 | 12.33 | 12.17 | 12.17 |
| muted | `#b0a698` | 7.37 | 6.90 | 6.32 | 6.24 | 6.24 |
| subtle | `#9a9083` | 5.63 | 5.27 | 4.83 | 4.77 | 4.77 |
| accent | `#8ab8ee` | 8.56 | 8.02 | 7.34 | 7.25 | 7.25 |
| danger | `#f28d8d` | 7.55 | 7.07 | 6.48 | 6.39 | 6.39 |
| success | `#9fcf9a` | 9.99 | 9.35 | 8.57 | 8.46 | 8.46 |
| warning | `#e2b45a` | 9.18 | 8.60 | 7.88 | 7.78 | 7.78 |
| syntax-keyword | `#e8a172` | 8.23 | 7.70 | 7.06 | 6.97 | 6.97 |
| syntax-string (= success) | `#9fcf9a` | 9.99 | 9.35 | 8.57 | 8.46 | 8.46 |
| syntax-fn | `#6fc7c0` | 8.93 | 8.36 | 7.66 | 7.56 | 7.56 |
| syntax-comment (= subtle) | `#9a9083` | 5.63 | 5.27 | 4.83 | 4.77 | 4.77 |

| Pair | Ratio | Needs |
|---|---|---|
| ink on selection | 7.79 | 4.5 |
| syntax-string on selection | 5.41 | 4.5 |
| syntax-fn on selection | 4.84 | 4.5 |
| on-ink on ink | 14.38 | 4.5 |
| ink on diff-add | 10.89 | 4.5 |
| ink on diff-remove | 11.33 | 4.5 |
| control on ground | 3.33 | 3 |
| control on surface | 3.12 | 3 |

Not enforced, for information: syntax-keyword on selection 4.46, syntax-comment on selection 3.05, danger on selection 4.09, accent on selection 4.64, control on well 2.82, control on raised 2.86, well against ground 1.18, surface against ground 1.06, raised against surface 1.09, raised against well 1.01, selection against surface 1.72, page white on well 14.97.

Relative luminance: ground 0.0094, surface 0.0134, raised 0.0192, well 0.0201, ink 0.8038, on-ink 0.0094, muted 0.3877, subtle 0.2846, control 0.1481, accent 0.4586, danger 0.3985, success 0.5433, warning 0.4955, selection 0.0595, diff-add 0.0283, diff-remove 0.0253, syntax-keyword 0.4386, syntax-fn 0.4803.

### Slate light

| Token | Value | on ground | on surface | on raised | on well | min |
|---|---|---|---|---|---|---|
| ink | `#1a1e24` | 14.65 | 16.73 | 16.73 | 12.97 | 12.97 |
| muted | `#49515b` | 7.04 | 8.04 | 8.04 | 6.23 | 6.23 |
| subtle | `#59616c` | 5.48 | 6.26 | 6.26 | 4.86 | 4.86 |
| accent | `#076874` | 5.67 | 6.47 | 6.47 | 5.02 | 5.02 |
| danger | `#b3241f` | 5.76 | 6.58 | 6.58 | 5.10 | 5.10 |
| success | `#1b6c36` | 5.66 | 6.47 | 6.47 | 5.02 | 5.02 |
| warning | `#845500` | 5.60 | 6.40 | 6.40 | 4.96 | 4.96 |
| syntax-keyword | `#a92963` | 5.77 | 6.59 | 6.59 | 5.11 | 5.11 |
| syntax-string (= success) | `#1b6c36` | 5.66 | 6.47 | 6.47 | 5.02 | 5.02 |
| syntax-fn | `#335ab4` | 5.63 | 6.43 | 6.43 | 4.99 | 4.99 |
| syntax-comment (= subtle) | `#59616c` | 5.48 | 6.26 | 6.26 | 4.86 | 4.86 |

| Pair | Ratio | Needs |
|---|---|---|
| ink on selection | 13.14 | 4.5 |
| syntax-string on selection | 5.08 | 4.5 |
| syntax-fn on selection | 5.05 | 4.5 |
| on-ink on ink | 16.73 | 4.5 |
| ink on diff-add | 14.33 | 4.5 |
| ink on diff-remove | 13.97 | 4.5 |
| control on ground | 3.31 | 3 |
| control on surface | 3.78 | 3 |

Not enforced, for information: syntax-keyword on selection 5.18, syntax-comment on selection 4.92, danger on selection 5.17, accent on selection 5.08, control on well 2.93, control on raised 3.78, well against ground 1.12, surface against ground 1.14, raised against surface 1.00, raised against well 1.28, selection against surface 1.27, page white on well 1.28.

Relative luminance: ground 0.8697, surface 1.0000, raised 1.0000, well 0.7645, ink 0.0128, on-ink 1.0000, muted 0.0806, subtle 0.1176, control 0.2274, accent 0.1121, danger 0.1094, success 0.1122, warning 0.1140, selection 0.7749, diff-add 0.8495, diff-remove 0.8270, syntax-keyword 0.1092, syntax-fn 0.1131.

### Slate dark

| Token | Value | on ground | on surface | on raised | on well | min |
|---|---|---|---|---|---|---|
| ink | `#e4e8ed` | 14.48 | 13.33 | 11.43 | 12.22 | 11.43 |
| muted | `#a9b2be` | 8.31 | 7.65 | 6.56 | 7.01 | 6.56 |
| subtle | `#959fac` | 6.64 | 6.11 | 5.24 | 5.61 | 5.24 |
| accent | `#5ecad8` | 9.26 | 8.52 | 7.31 | 7.81 | 7.31 |
| danger | `#f58c7f` | 7.58 | 6.98 | 5.98 | 6.40 | 5.98 |
| success | `#86d29b` | 9.93 | 9.14 | 7.84 | 8.38 | 7.84 |
| warning | `#e9b860` | 9.75 | 8.97 | 7.69 | 8.22 | 7.69 |
| syntax-keyword | `#f193b7` | 8.14 | 7.49 | 6.43 | 6.87 | 6.43 |
| syntax-string (= success) | `#86d29b` | 9.93 | 9.14 | 7.84 | 8.38 | 7.84 |
| syntax-fn | `#8eb1f1` | 8.24 | 7.58 | 6.50 | 6.95 | 6.50 |
| syntax-comment (= subtle) | `#959fac` | 6.64 | 6.11 | 5.24 | 5.61 | 5.24 |

| Pair | Ratio | Needs |
|---|---|---|
| ink on selection | 8.67 | 4.5 |
| syntax-string on selection | 5.95 | 4.5 |
| syntax-fn on selection | 4.93 | 4.5 |
| on-ink on ink | 14.48 | 4.5 |
| ink on diff-add | 11.23 | 4.5 |
| ink on diff-remove | 11.67 | 4.5 |
| control on ground | 3.76 | 3 |
| control on surface | 3.46 | 3 |

Not enforced, for information: syntax-keyword on selection 4.87, syntax-comment on selection 3.98, danger on selection 4.54, accent on selection 5.54, control on well 3.17, control on raised 2.97, well against ground 1.18, surface against ground 1.08, raised against surface 1.16, raised against well 1.06, selection against surface 1.53, page white on well 15.04.

Relative luminance: ground 0.0089, surface 0.0140, raised 0.0246, well 0.0198, ink 0.8032, on-ink 0.0089, muted 0.4399, subtle 0.3416, control 0.1718, accent 0.4958, danger 0.3970, success 0.5353, warning 0.5245, selection 0.0484, diff-add 0.0259, diff-remove 0.0231, syntax-keyword 0.4299, syntax-fn 0.4355.

---

## 6. Behaviour changes and knock-on edits

Nothing here changes a command, a key binding or a portal.

1. **FormatBar markup:** one trailing spacer `<span aria-hidden="true">` in the bar (1.2).
2. **ResizeHandle:** `hitAreaMargins` fine margin 2 for the gutter variant, and the grip is a child
   element of the handle (section 2). The `"line"` variant is untouched.
3. **EditorLayout:** the "Select a file" `Panel` and its div get classes (section 2). D-006 said that
   placeholder was untouched.
4. **D-007, theme colour:** the Slate dark ground is now `#14181d`, not `#16191d`. `THEME_COLOR.slate.dark`
   in `lib/theme.ts` and the inline script in `index.html` must use `#14181d`. Slate light stays
   `#eef0f3`.
5. **Spec table:** the Slate colour table and the "Measured" list in
   `docs/superpowers/specs/2026-12-16-format-bar-slate-fun-templates-design.md` no longer match. The
   header of `tokens.css` says to change values there first, so update that table from 3.2 and 3.3.
6. **D-009:** no change. Every token in a checked pair is `#rrggbb` or a `var()` of one. `--hairline`
   and `--raised-edge` are `rgb()` values but are not in any checked pair.
7. **Editor theme:** no change. Keywords, comments and invalid syntax still switch to ink when selected
   (`inkWhenSelected`), which Slate dark needs for comments (3.98 on selection).
