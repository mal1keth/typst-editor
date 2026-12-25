# Decision log: format bar, page frame, Slate theme and Personal templates

Code comments and test names cite these decisions as `D-0xx`. Later decisions supersede earlier ones where they say so.
Leaf ids (U-xx, T-xx) refer to the build run's work items, which are not kept.

## Before this log: Paper and the public templates (2026-12-03)
The choices of the redesign that came first, as far as they still explain the code.
- **Each visitor gets their own copy of a template.** One shared copy would be free to build, but the first visitor to
  delete the text would delete it for everyone.
- **A guest is a real user row** (`auth_provider = 'guest'`) with the normal cookie, so access, sync and history work
  unchanged and signing in only moves the projects. Copies owned by a system account, with links kept in the browser,
  would vanish when storage is cleared.
- **No registry packages in templates,** so they compile offline and never break when a package changes. The app loads
  one fixed font set; thumbnails use the same Noto Sans files plus the compiler's built-in fonts, so they match the
  preview.
- **No lawyer or accountant has checked the templates** (the owner's decision), so they say so and are never called
  "reviewed". Their sample data is plainly fictional.
- **Colour:** every colour is a token in `tokens.css`; light and dark share all sizes, radii and fonts. The accent is
  never a button fill: the one filled button per view is ink. No violet anywhere.
- **Type:** the serif is for headings, the wordmark and the document title, never for controls, the file tree or
  figures. 12 px is the smallest size and only for meta text (the history panel still uses 10 and 11 px).
- **Motion:** transform and opacity only, and nothing moves under `prefers-reduced-motion`. No gradients, glow or blur.
- **The PDF page stays white** in both modes.

## D-001: formatCommands.ts contract
Decision: new file `apps/web/src/components/Editor/formatCommands.ts`. It holds pure functions over
`EditorState` and never touches a view. It exports exactly:
```ts
import type { EditorState, TransactionSpec } from "@codemirror/state";
export type FormatFn = (state: EditorState) => TransactionSpec | null;
export type TypstColour = "red" | "orange" | "green" | "blue" | "purple" | "gray";
export const TYPST_COLOURS: readonly TypstColour[]; // in that order
export function toggleMarkup(state: EditorState, open: string, close: string): TransactionSpec | null;
export function toggleFunction(state: EditorState, name: string): TransactionSpec | null; // "#name[" … "]"
export function setTextColour(state: EditorState, colour: TypstColour): TransactionSpec | null;
export function setHeading(state: EditorState, level: 0 | 1 | 2 | 3): TransactionSpec | null;
export function toggleList(state: EditorState, marker: "-" | "+"): TransactionSpec | null;
export function toggleRaw(state: EditorState): TransactionSpec | null;
export function insertReference(state: EditorState, label: string | null): TransactionSpec | null;
export function findLabels(text: string): string[];
export const bold: FormatFn;        // toggleMarkup(s, "*", "*")
export const italic: FormatFn;      // toggleMarkup(s, "_", "_")
export const underline: FormatFn;   // toggleFunction(s, "underline")
export const strike: FormatFn;      // toggleFunction(s, "strike")
export const highlight: FormatFn;   // toggleFunction(s, "highlight")
export const superscript: FormatFn; // toggleFunction(s, "super")
export const subscript: FormatFn;   // toggleFunction(s, "sub")
export const smallCaps: FormatFn;   // toggleFunction(s, "smallcaps")
export const math: FormatFn;        // toggleMarkup(s, "$", "$")
```
A function returns `null` only when it would change nothing. Every non-null result is a full spec built with
`state.changeByRange` (or `state.changes` for the line commands), carrying D-002's metadata.
Why: the bar, the keymap and the tests all code against one contract.
Applies to: U-01, U-03, U-04

## D-002: Transaction metadata
Decision: every non-null `TransactionSpec` from formatCommands includes:
- `userEvent: "input.format"`;
- `annotations: isolateHistory.of("full")` (from `@codemirror/commands`), so one command is one undo step;
- `scrollIntoView: true`.

Dispatching on the view is the only way an edit happens. The existing update listener then forwards it to
Yjs exactly like typing. Never write to Yjs or the store directly.
Applies to: U-01, U-03, U-04

## D-003: Wrapping rules
Decision: these apply to toggleMarkup, toggleFunction and setTextColour, per selection range.
- `open`/`close` for toggleFunction are `#${name}[` and `]`.
- "Word char" means `/[\p{L}\p{N}]/u`.

1. **Non-empty range [from, to):**
   - (a) **Unwrap outside:** if `doc[from-open.length, from) === open` and
     `doc[to, to+close.length) === close`, delete both markers. The new range is
     `[from-open.length, to-open.length]`.
   - (b) **Unwrap inside:** otherwise, if the selected text starts with `open`, ends with `close`, and
     `length >= open.length + close.length`, delete those markers. The new range is
     `[from, to-open.length-close.length]`.
   - (c) **Wrap:** otherwise, insert `open` at `from` and `close` at `to`. The new range is
     `[from+open.length, to+open.length]`, i.e. the original text, still selected.
2. **Empty range inside a word:** the cursor at pos touches a word char (the char before or the char at pos).
   - The word is the maximal run of word chars that contains it.
   - Apply 1(a) or 1(c) to the word's range. 1(b) cannot apply to a word.
   - The result is an empty cursor at the same place in the text: `pos-open.length` after unwrapping,
     `pos+open.length` after wrapping.
3. **Empty range outside a word:** insert `open+close` at pos. The cursor goes to `pos+open.length`.

**setTextColour(c):**
- If the text just before `from` matches `/#text\(fill: (red|orange|green|blue|purple|gray)\)\[$/` and the
  text at `to` starts with `]`, replace only the colour word. The range keeps covering the same text, so it
  shifts by the length difference.
- Otherwise wrap like toggleFunction, with `open = "#text(fill: " + c + ")["`, following rules 1(c), 2 and 3.
  (Unwrapping by colour is not offered.)
Applies to: U-01, U-03

## D-004: Line commands (heading, list, raw)
Decision:

**Touched lines:** every line from `lineAt(from)` to `lineAt(to)` of each range, except that a line where
`to === line.from` and `to > from` is excluded. Duplicates across ranges are merged. Ranges are mapped
through the changes (`ChangeSet.mapPos`, default assoc).

**setHeading(level):**
- For each touched line, strip a leading `/^(\s*)(=+)(?:\s+|$)/` (keep the indentation), then, if level > 0,
  insert `"=".repeat(level) + " "` after the indentation.
- When more than one line is touched, blank lines are skipped. A single blank line does get the prefix.
- Return null if no line changes.

**toggleList(marker):** non-blank touched lines are the targets.
- If every target matches `/^\s*` + escaped marker + `\s/`, remove the marker and exactly one following
  space.
- Otherwise, on each target, replace an existing `/^(\s*)(-|\+|\d+\.)\s+/` marker and its spaces with
  `marker + " "`, or insert `marker + " "` after the indentation.
- If there are no targets (only blank lines), insert `marker + " "` at the cursor's line start. The cursor
  ends after it.

**toggleRaw:**
- If a non-empty range spans more than one line, it becomes fenced:
  - **Unwrap:** if the line just before the first touched line is exactly ```` ``` ```` (or starts with
    ```` ``` ```` followed by a language tag) and the line just after the last touched line is exactly
    ```` ``` ````, delete both fence lines, including their line breaks.
  - **Wrap:** otherwise insert ```` ```\n ```` at the first touched line's start and ```` \n``` ```` at the
    last touched line's end.
- Otherwise behave exactly as `toggleMarkup(state, "`", "`")`.

**insertReference(label):**
- Replace each range with `"@" + label`, or with `"@"` when label is null.
- Prefix one space if the char before `from` is a word char.
- The cursor ends after the inserted text.

**findLabels(text):**
- Matches of `/<([\p{L}\p{N}_][\p{L}\p{N}_\-.:]*)>/gu`, group 1.
- Unique, in first-seen order, at most 50.
Applies to: U-01, U-03

## D-005: Format bar UI
Why it lives in `EditorPanel`, not `Toolbar`: the panel owns the editor view, and `EditorLayout` renders again on
every compile.

Decision:

**Files:**
- `apps/web/src/components/Editor/FormatBar.tsx`, exporting
  `function FormatBar(props: { getView: () => EditorView | null }): JSX.Element`.
- `apps/web/src/components/Editor/formatKeymap.ts`, exporting `const formatKeymap: KeyBinding[]`.

**Running a command:** `const v = getView(); if (!v) return; const spec = fn(v.state); if (spec) v.dispatch(spec); v.focus();`.
- Every button has `onMouseDown={(e) => e.preventDefault()}`, so the editor keeps its selection.

**Comment:** the button runs `toggleComment` from `@codemirror/commands` on the view, then focuses it.

**Groups, left to right, with a gap of 8 px:**
1. [Ag ▾] — a menu titled "Text style":
   - Strikethrough, Highlight, Superscript, Subscript, Small caps;
   - then a "Text colour" row with six swatch buttons, aria-labels "Red" … "Gray". Their dot colours are
     Typst's named colours: red #ff4136, orange #ff851b, green #2ecc40, blue #0074d9, purple #b10dc9,
     gray #aaaaaa.
2. [B] [I] [U].
3. [H ▾] [Bullet list] [Numbered list] [Σ math] [<> code] [@ ▾].
   - The H menu: Normal text, Heading 1, Heading 2, Heading 3, each showing its shortcut.
   - The @ menu: an "Insert @" item, then one item per label from `findLabels(view.state.doc.toString())`,
     computed when the menu opens and shown in the mono font.
     - With no labels, the item list is followed by the hint "No labels in this file yet. Add one after a
       heading: = Intro <intro>".
4. [Comment].

**Look:**
- Bar: `role="toolbar" aria-label="Formatting" aria-orientation="horizontal"`, classes
  `flex h-9 shrink-0 items-center gap-2 overflow-x-auto pointer-coarse:h-12`.
- Groups: `flex shrink-0 items-stretch divide-x divide-hairline overflow-hidden rounded-control border border-hairline bg-surface`.
- Buttons: `inline-flex h-7 min-w-7 items-center justify-center px-1.5 text-[13px] text-ink hover:bg-ink/[.06] pointer-coarse:h-11 pointer-coarse:min-w-11`.
  - Each has an `aria-label` and a `title` with its shortcut: "Bold (⌘B)" on Mac
    (`navigator.platform.includes("Mac")`), "Bold (Ctrl+B)" elsewhere.
  - Menu triggers have `aria-haspopup="menu"` and `aria-expanded`.

**Glyphs:**
- Letters, in the UI font: "Ag" at 12 px, bold "B", italic "I", underlined "U", "H", "Σ", "@".
- Inline 16 px SVGs (stroke currentColor, strokeWidth 1.6) for:
  - bullet list (three dots plus lines);
  - numbered list;
  - code (`<` `>` chevrons);
  - comment (speech bubble);
  - the small ▾ chevron on menu triggers.

**Keyboard (roving tabindex):**
- Exactly one button has `tabIndex 0`, the last one focused (initially the first); the rest have -1.
- ArrowLeft/ArrowRight move with wrap-around; Home and End jump to the ends.

**Menus:**
- They render through a React portal into `document.body`.
- Position: `position: fixed`, at the trigger's `getBoundingClientRect()` bottom + 4 px, left-aligned,
  clamped inside the viewport with an 8 px margin. Classes:
  `z-50 min-w-44 rounded-card border border-raised-edge bg-raised p-1 shadow-raised`.
- `role="menu"`, with items `role="menuitem"` (swatches too).
- On open, focus goes to the first item. ArrowUp/ArrowDown move, with wrap-around.
- Escape closes the menu and focuses the trigger.
- It also closes on:
  - a click outside it;
  - window scroll or resize;
  - picking an item (the item's command runs, then the editor is focused).

**Keymap (`formatKeymap`):**
- Mod-b bold, Mod-i italic, Mod-u underline.
- Mod-Alt-0 / Mod-Alt-1 / Mod-Alt-2 / Mod-Alt-3 → setHeading 0/1/2/3.
- Each `run` dispatches the spec if it is non-null and returns true.

**EditorPanel:**
- It adds `Prec.high(keymap.of(formatKeymap))` before the default keymaps, only when not readOnly.
- Its root becomes `<div className="flex h-full w-full flex-col gap-2">`, holding
  `{!readOnly && <FormatBar getView={() => viewRef.current} />}`, then the CodeMirror container
  `<div ref={containerRef} className="min-h-0 flex-1 overflow-hidden rounded-card border border-hairline bg-surface" />`.
- The editor theme gets `"&": { height: "100%", borderRadius: "calc(var(--radius-card) - 1px)" }`.
- `EditorPanel` stays `memo` with the same props.
Applies to: U-04

## D-006: Pane frames
Decision (class-level edits only; other sessions' branches touch these files):

**EditorLayout.tsx:**
- The editor `Panel` (id "editor", the one holding EditorPanel) gets `className={cx("p-2", !narrow && "pr-0", hideCode && "hidden")}`.
- The preview `Panel` gets `className={cx("p-2", !narrow && "pl-0", hidePreview && "hidden")}`.
- The ResizeHandle between them gets `variant="gutter"`.
- Inside the editor's vertical PanelGroup:
  - the handle above the compiler output gets `variant="gutter"`;
  - `CompilerOutputPanel` is wrapped in
    `<div className="h-full overflow-hidden rounded-card border border-hairline bg-surface">`.
- Nothing else in the file changes. The "Select a file" placeholder and the history view are untouched.

**ResizeHandle.tsx:**
- New optional prop `variant?: "line" | "gutter"`, default `"line"`, which is today's look, unchanged.
- `"gutter"`:
  - The handle is 8 px wide or tall (`w-2` / `h-2`) and transparent.
  - A centred 2 px indicator bar (`rounded-full`, 32 px long) shows only when the handle state is hover
    (`bg-control`) or drag (`bg-accent`), or on `focus-visible` (`bg-accent`).

**PreviewPanel.tsx:**
- The scroll container's className gains `rounded-card`. It stays `bg-well`.
- The page div's `boxShadow` becomes `"var(--shadow-page, 0 0 0 1px var(--hairline))"`.
- No other change: the zoom maths, overlays and PADDING stay as they are.
Applies to: U-07, U-05 (defines --shadow-page)

## D-007: Palette mechanism
Why its own attribute: folded into `data-theme` ("slate-dark") it would break every `[data-theme="dark"]` rule and
the "system" setting.

Decision:

**Attributes on `<html>`:**
- `data-palette="paper|slate"` next to the existing `data-theme="light|dark"`.
- Paper is the default. A missing attribute means Paper.

**lib/theme.ts adds:**
```ts
export type PaletteChoice = "paper" | "slate";
export const PALETTES: readonly { value: PaletteChoice; label: string }[]; // Paper, Slate
export function getPaletteChoice(): PaletteChoice;   // localStorage "palette", default "paper"; page choice wins, as for the mode
export function setPaletteChoice(choice: PaletteChoice): void; // store (try/catch), apply, notify
export function subscribePaletteChoice(listener: () => void): () => void;
export function applyPalette(choice: PaletteChoice): void; // sets dataset.palette, refreshes theme-color
```

**Theme colour meta:**
- `THEME_COLOR` becomes keyed by palette, then by mode.
  - paper: light #f6f3ee, dark #1b1814.
  - slate: light #eef0f3, dark #16191d.
- `setDocumentTheme` reads the current palette from `document.documentElement.dataset.palette`.

**Startup:**
- `main.tsx` calls `applyPalette(getPaletteChoice())` next to `applyTheme`.
- The inline script in `index.html` also reads `localStorage.palette` (only "paper" or "slate", else
  "paper") and sets `data-palette` before paint.
  - It picks the theme-color from the same four values.
  - Keep the comment saying the script mirrors theme.ts.

**Picker:** new `apps/web/src/components/ui/PaletteSwitch.tsx`.
- Same markup and classes as ThemeSwitch: a native radio group with options Paper and Slate.
- Props `{ label?: string = "Theme"; className?: string }`.

**Where it appears:** wherever ThemeSwitch appears (Toolbar More menu, PublicNav theme menu, AccountSettings).
- PaletteSwitch shows first, with the visible heading "Theme".
- ThemeSwitch follows, with the visible heading "Mode" (pass `label="Mode"`).
- In AccountSettings the existing "Appearance" heading stays. Show PaletteSwitch above ThemeSwitch inside
  it, labelled "Theme" and "Mode".

**Out of scope:** cross-tab sync.
Applies to: U-06

## D-008: Slate tokens and --shadow-page
Decision: tokens.css keeps every existing block unchanged, plus:
- `--shadow-page` added inside the Paper light block:
  `0 0 0 1px var(--hairline), 0 1px 2px rgb(31 27 22 / 0.06), 0 6px 16px -6px rgb(31 27 22 / 0.18)`.
- `--shadow-page` added inside the Paper dark block: `0 0 0 1px var(--hairline), 0 6px 18px -6px rgb(0 0 0 / 0.55)`.
- Two new blocks.

**Slate light.** Selector:
`[data-palette="slate"][data-theme="light"], [data-palette="slate"] [data-theme="light"]`.
```
color-scheme: light; --ground:#eef0f3; --surface:#ffffff; --raised:#ffffff; --well:#e3e6eb; --ink:#1b1f24;
--on-ink:#eef0f3; --muted:#4a525c; --subtle:#5d6670; --hairline:rgb(27 31 36 / 0.12); --control:#767e88;
--accent:#0f6b78; --danger:#b3261e; --success:#2e6b3a; --warning:#8a5a00; --selection:#d3e3ee;
--diff-add:#e5efe6; --diff-remove:#f6e5e3; --syntax-keyword:#6d28d9; --syntax-string:var(--success);
--syntax-comment:var(--subtle); --syntax-fn:#0f6b78;
--shadow-raised:0 1px 2px rgb(27 31 36 / 0.08), 0 8px 24px -6px rgb(27 31 36 / 0.14); --raised-edge:transparent;
--shadow-page:0 0 0 1px var(--hairline), 0 1px 2px rgb(27 31 36 / 0.06), 0 6px 16px -6px rgb(27 31 36 / 0.18);
```

**Slate dark.** Selector: `[data-palette="slate"][data-theme="dark"], [data-palette="slate"] [data-theme="dark"]`.
```
color-scheme: dark; --ground:#16191d; --surface:#1d2126; --raised:#252a30; --well:#23282e; --ink:#e6e9ed;
--on-ink:#16191d; --muted:#aab2bc; --subtle:#939ca7; --hairline:rgb(230 233 237 / 0.14); --control:#707883;
--accent:#6cc5d1; --danger:#f28b82; --success:#8fd19e; --warning:#e6b45a; --selection:#34404d;
--diff-add:#22302a; --diff-remove:#3a2725; --syntax-keyword:#c4a7ff; --syntax-string:var(--success);
--syntax-comment:var(--subtle); --syntax-fn:#6cc5d1; --shadow-raised:none; --raised-edge:var(--hairline);
--shadow-page:0 0 0 1px var(--hairline), 0 6px 18px -6px rgb(0 0 0 / 0.55);
```

Update the header comment of tokens.css to mention `data-palette`.
Applies to: U-05, U-02 (the test reads these), U-07

## D-009: Contrast test
Decision: `apps/web/src/styles/tokens.contrast.test.ts` (vitest, node environment) reads
`process.env.TOKENS_CSS ?? <apps/web>/src/styles/tokens.css`.

**Parsing:**
- Parse rule blocks `selectorList { decls }`. Comments are stripped and selectors split on commas and
  trimmed.

**Resolving one palette and mode:**
1. Start from the block whose selector list contains `[data-theme="light"]` alone (Paper light).
2. If the mode is dark, overlay the block whose selector list contains `[data-theme="dark"]` alone.
3. Overlay every block whose selector list contains `[data-palette="<p>"][data-theme="<mode>"]`.
4. Resolve `var(--x)` recursively.

**Coverage:** palettes `["paper", "slate"]`, modes `["light", "dark"]`.
- Each `describe`/`it` name includes the palette and the mode, so `-t paper` and `-t slate` select them.
- For "slate", assert that at least one slate block was found.

**Pairs, by WCAG 2.x relative luminance** (only `#rrggbb` is needed; fail on any unparseable value in a
checked pair):
- (a) ≥ 4.5: ink, muted, subtle, accent, danger, success, warning, syntax-keyword, syntax-string,
  syntax-fn, syntax-comment, each on ground, surface, raised and well.
- (b) ≥ 4.5: ink, syntax-string and syntax-fn on selection.
- (c) ≥ 4.5: on-ink on ink.
- (d) ≥ 4.5: ink on diff-add and on diff-remove.
- (e) ≥ 3: control on ground and on surface.

Failure messages name the palette, mode, pair and measured ratio.
Applies to: U-02, U-05

## D-010: Web test runner
Decision:
- `apps/web/package.json` gets the devDependency `"vitest": "^5.1.2"` (the server's version) and the script
  `"test": "vitest run"`.
- New `apps/web/vitest.config.ts`:
  `defineConfig({ resolve: { alias: { "@": path.resolve(__dirname, "./src") } }, test: { environment: "node", include: ["src/**/*.test.ts"] } })`
  from "vitest/config".
- Test files live next to their code as `*.test.ts`.
- `.github/workflows/ci.yml` gets the step `- name: Web tests` / `run: pnpm --filter @typst-editor/web test`,
  right after "Server tests".
- Update `pnpm-lock.yaml` with `pnpm install`.
Applies to: U-01

## D-011: "personal" template category
Decision:

**Server:**
- `apps/server/src/lib/templates.ts`: `TEMPLATE_CATEGORIES = ["accounting", "legal", "internal", "personal"]`.
- `apps/server/src/lib/html-meta.ts` CATEGORY_META gains `personal` with:
  - title `Personal templates · ${SITE_NAME}`;
  - description "Resumes, certificates, posters, invitations, menus, newsletters, slides and worksheets in colour. Edit in your browser and download the PDF. No account needed."
- GALLERY_META is unchanged.
- `apps/server/test/html-meta.test.ts`'s category loop includes "personal".

**Web:**
- `apps/web/src/lib/api.ts`: `TemplateCategory` adds `"personal"`.
- `apps/web/src/lib/templates.ts`: append `{ key: "personal", label: "Personal" }`. `templateNote` returns null
  for it, which is already the default branch.

**check.sh:** its JSON validation accepts "personal".
Applies to: T-00, T-11…T-18

## D-012: template.json "fonts" and check.sh font rule
Decision: `template.json` may have an optional `"fonts"`.
- It is a non-empty array of unique strings from: "Noto Sans", "Libertinus Serif", "New Computer Modern",
  "DejaVu Sans Mono".
- check.sh validates it. The server ignores it (zod strips unknown keys); don't change the server schema.

**check_fonts** (PDF BaseFont names are a 6-letter subset prefix + name, optionally with `-Identity-H`):
- **Without "fonts":** today's rule exactly (NewCM10 Regular/Bold/Italic/BoldItalic only).
- **With "fonts":** allowed names are the listed families' faces:
  - New Computer Modern → `NewCM10-(Regular|Bold|Italic|BoldItalic)`;
  - Noto Sans → `NotoSans-(Regular|Bold|Italic|BoldItalic)`;
  - Libertinus Serif → `LibertinusSerif-(Regular|Bold|Italic|BoldItalic)`;
  - DejaVu Sans Mono → `DejaVuSansMono(-Bold|-Oblique|-BoldOblique)?`;
  - plus, always, the math faces `NewCMMath-(Regular|Book)`.
- Verify the real names Typst 0.14.2 and 0.15.1 write by compiling a probe document. If they differ from
  these patterns, use the real names and say so in the report.
- Semibold Libertinus is deliberately not allowed: the browser's font set lacks it.
Applies to: T-00, T-11…T-18

## D-013: lib.typ only where imported
Decision: a template directory "imports lib" if and only if any of its `*.typ` files other than `lib.typ`
contains the text `"lib.typ"`.
- `sync-lib.sh` (sync mode) copies `_shared/lib.typ` only into importers.
- `sync-lib.sh --check` fails when an importer's copy differs or is missing, and also when a non-importer
  has a `lib.typ`. The message is: "templates/<slug>/lib.typ exists but no file imports it".
- The 15 existing templates all import it, so nothing changes for them.
Applies to: T-00, T-11…T-18

## D-014: templates/check-web.mjs
Decision: `node templates/check-web.mjs [slug ...]` compiles the templates (all when no slug is given) with
the browser's compiler, in Node.
1. Load the compiler from apps/web's node_modules (resolve from `apps/web/package.json` with `createRequire`):
   - typst.ts: `@myriaddreamin/typst.ts` (ESM `createTypstCompiler`, `initOptions`);
   - the wasm bytes: `@myriaddreamin/typst-ts-web-compiler/pkg/typst_ts_web_compiler_bg.wasm`.
2. Initialise: `c.init({ getModule: () => wasmBytes, beforeBuild: [initOptions.loadFonts(bundled, { assets: ["text"] })] })`.
   - `bundled` = the bytes of the four `apps/web/public/fonts/typst/NotoSans-*.ttf` files.
   - The "text" assets are typst.ts's default fonts, fetched from jsDelivr (network needed), the same as the
     worker.
3. For each template:
   - Call `c.reset()`.
   - Add every `.typ` file under the template directory with `c.addSource("/" + relPath, text)`.
   - Compile `{ mainFilePath: "/" + mainFile, format: 1, diagnostics: "full" }` (1 = PDF). `mainFile` comes
     from template.json, default main.typ.
   - **Fail** on a thrown error, a missing result, or any diagnostic (error or warning). Print the
     diagnostics.
4. **Page count:** from the PDF text (latin1), the `/Count N` of the object with `/Type /Pages` that has no
   `/Parent`. The largest `/Count` is acceptable.
5. **CLI baseline:**
   - Run `${TYPST_BIN:-typst} compile --root <dir> --font-path apps/web/public/fonts/typst --ignore-system-fonts <dir>/<mainFile> <tmp>.pdf`.
   - Count its pages the same way. Fail if the counts differ.
6. **Output:**
   - one line per template: `ok   <slug>  web <n>, cli <m> pages` or `FAIL <slug>: <reason>`;
   - then the summary, and exit code 1 if anything failed.
   - Temp files go in `os.tmpdir()` and are removed.

The wasm-bindgen "deprecated parameters" console line is harmless.
Applies to: T-01, T-11…T-18

## D-015: Rules for the eight new templates
Why the Personal templates don't use `lib.typ`: it is built for the LaTeX look.

Decision: each is `templates/<slug>/` with exactly `template.json` and `main.typ`. No lib.typ, no other files.

**template.json:**
```
{ "name": "...", "category": "personal", "description": "<= 90 chars", "order": <n>, "updated": "2026-12", "fonts": [...] }
```

**main.typ:**
- **Header comment,** in the style of the existing templates:
  - first line: `// <Name>`;
  - then a blank comment line and what to fill in;
  - then "All names, places and numbers here are made up."
- **Data and colours:**
  - Next come the data blocks (`#let` dictionaries/arrays) and a `#let colours = (...)` palette dict, so a
    user can restyle by editing one place.
  - The layout after them reads only those values.
- **Text:** `#set text(lang: "en")`.
- **Fonts:**
  - Only the families in its `fonts`, at weights "regular" and "bold" only. No semibold, medium, light or
    numeric weights other than 400/700.
  - Styles: normal or italic.
- **Characters:**
  - Only U+0020–007E, U+00A0–017F, U+2010–2027, U+2030–203A, U+20A8, U+20B9 (₹), U+2122, U+2212.
  - No arrows, no ✓/✗, no stars/hearts or emoji as text: draw them with `polygon`, `curve`, `circle`,
    `ellipse`, `rect` or `line`.
- **Forbidden:**
  - `image()`, `read()`, `datetime.today()`;
  - any import or package;
  - anything that differs between runs.
- **Randomness:** pseudo-random decoration uses a fixed-seed LCG, e.g. `s = calc.rem(s * 1103515245 + 12345, 2147483648)`.
- **Compatibility:**
  - It must compile with no warnings on Typst 0.14.2 (thumbnails), Typst 0.15.1 (the owner's CLI) and the
    browser compiler (check-web.mjs), with the same page count.
  - Use `curve` (not the deprecated `path`) and `gradient.linear/radial`.
- **Sample content:**
  - Made-up but realistic, and Indian-flavoured where natural (names, ₹ prices, cities).
  - `.example` email domains and URLs; phone numbers `+91 00000 00000`.
- **Thumbnail:** it must look good at 50 ppi (the thumbnail). Render
  `typst compile --format png --pages 1 --ppi 50 main.typ /tmp/<slug>-thumb.png` and look at the image.
  - The title must be readable at that size.
  - Also render every page at 100 ppi and look for overlaps, overflow, clipped text and unintended page breaks.
  - Fix what you find.
- **Character:** colourful and playful, with its own palette and personality, unlike the sober LaTeX look of
  the existing templates.
Applies to: T-11…T-18

## D-016: Landscape thumbnails in gallery cards
Decision: in `apps/web/src/components/Templates/TemplateCard.tsx`:
- Keep a `landscape` boolean state, set in the img `onLoad` from `naturalWidth > naturalHeight`.
- **Landscape:** the img classes become
  `absolute inset-x-3 top-1/2 h-auto w-[calc(100%-1.5rem)] -translate-y-1/2 bg-white shadow-[0_0_0_1px_var(--hairline)]`.
  The whole page shows, centred on the well.
- **Otherwise:** today's classes, unchanged.
- No other change.
Applies to: T-02

## D-017: Branch and leaf naming
Decision: leaf ids are U-xx (UI) and T-xx (templates), so worker branches `swarm/<id>-a<n>` never collide
with other sessions' `swarm/A-*`, `swarm/B-*` and `swarm/C-*` branches. The integration branch is
`swarm/fun-ui-templates`.
Applies to: all

## D-018: Line commands map ranges with assoc 1
Supersedes: the mapping clause of D-004 ("ChangeSet.mapPos, default assoc").
Decision: setHeading, toggleList and toggleRaw map every selection edge with `changes.mapPos(pos, 1)`. A
prefix or fence inserted exactly at a cursor or range edge then lands before it. Two examples:
- setHeading(1) on "‸abc" gives "= ‸abc";
- fencing "x‹a\nb›" gives "```\nx‹a\nb›\n```".
Deletions map unambiguously either way.
Why: the cursor should follow the text the user was on, not stay in front of a marker the command just added.
Applies to: U-08, U-03

## D-019: Math faces allowed with "fonts"
Supersedes: the math-faces clause of D-012.
Decision: when template.json lists "fonts", check.sh also allows `NewCMMath-(Regular|Book|Bold)`, each with
the optional `-Identity-H` suffix. Typst writes NewCMMath-Bold for maths inside bold text, and typst.ts
loads that face too.
Without "fonts", the rule stays exactly NewCM10 Regular/Bold/Italic/BoldItalic, with no math faces. The
check.sh header comment and the check_fonts comment must say exactly this.
Applies to: T-03, T-11…T-18

## D-020: Template tooling sees every file a template ships
Decision:
- **sync-lib.sh:** a template directory imports lib if any `*.typ` file anywhere under it (recursive), other
  than its own top-level `lib.typ`, contains the text `lib.typ"`. That matches `"lib.typ"`, `"/lib.typ"` and
  `"../lib.typ"`. The copy target stays `<slug>/lib.typ`. The header comment says this exactly.
- **check-web.mjs:** add every `.typ` file under the template directory, recursively, with `addSource`.
  Every other file (except `template.json`) goes in with `c.mapShadow("/" + relPath, bytes)`, as the
  editor's worker does for binary files.
Supersedes: the import test in D-013 and step 3 of D-014.
Applies to: T-03

## D-021: ₹ is always set in Noto Sans
Decision: in every new template, any text containing ₹ is set in Noto Sans, whatever the surrounding font.
Libertinus Serif has ₹ only in Regular, and New Computer Modern lacks it in Bold Italic, so a serif ₹ falls
back to a foreign font and fails check_fonts.
Applies to: T-11…T-18

## D-022: The look of the templates was a design of its own
Decision: each of the eight templates follows its own art direction (palette, typography, layout, decoration,
thumbnail). It is built, so `templates/<slug>/main.typ` is the source now. What still binds a change:
- D-015's structure: data blocks and a `colours` dict at the top; the layout reads only those.
- Real, made-up sample content, never filler text.
- No template uses New Computer Modern: it is the look of the 15 older ones.
- Every text colour keeps its contrast against the background it sits on; "graphics only" colours never carry text.
Applies to: T-11…T-18

## D-026: Line commands map a range's start forward and its end backward
Supersedes: D-018.
Decision: setHeading, toggleList and toggleRaw map selection edges through their changes like this:
- an empty cursor maps with `changes.mapPos(pos, 1)`;
- in a non-empty range, the lower edge (`from`) maps with `mapPos(from, 1)` and the upper edge (`to`) with
  `mapPos(to, -1)`.
- The anchor/head direction is preserved: if `anchor > head`, the anchor is the upper edge.

So text inserted exactly at a range's start lands before the range, and text inserted exactly at its end
lands after it. Examples:
- setHeading(1) on "‸abc" gives "= ‸abc";
- toggleList("-") on "‸abc" gives "- ‸abc";
- fencing "‹a\nb›" gives "```\n‹a\nb›\n```";
- fencing "x‹a\nb›" gives "```\nx‹a\nb›\n```".
Why: D-018 used assoc 1 for both edges, which pushed a range ending at a line end past the closing fence.
Applies to: U-08, U-03

## D-023: Format bar visuals
Supersedes: the "Look", "Glyphs" and menu-class parts of D-005. The rest of D-005 stands.
Decision: the sizes, classes, glyphs and states are the ones in `FormatBar.tsx`. The reasons:
- The bar is exactly as tall as its groups (28 px, 46 px on touch), so every gap in the frame is the same 8 px.
- Glyphs are `muted` at rest: eleven ink glyphs in a row compete with the code below.
- The focus ring is drawn inside the cell, and the end cells carry the radius instead of `overflow-hidden` on the
  group, because the scrolling bar would clip a ring outside it.
- The scrollbar is hidden (on Windows and Linux it would fill half the bar). The faded right edge shows that the row
  scrolls, and the trailing spacer lets the last group scroll clear of the fade.
- The italic `I` is in the mono font: in the UI font it is a bare slanted stroke and reads as a slash. The sigma is
  drawn, because a font glyph changes with the operating system.
- Comment is two slashes, not a speech bubble, which would say "add a review comment".
- There is no "active" state: the buttons are commands, not toggles. Read-only editors have no bar, so there is no
  disabled state.
Applies to: U-04

## D-024: Pane frames
Supersedes: the visual values in D-006.
Decision: the code card, the output card and the preview frame sit on the ground colour with one 8 px gutter. The
reasons:
- The preview frame has no border: its `well` colour is the frame. The code card has one, because surface and ground
  are too close.
- The resize handle shows a faint grip at rest, so people see that the gap can be dragged. On keyboard focus the grip
  itself grows and turns accent, because a ring around an 8 px strip as tall as the pane overlaps both cards.
- The gutter handle uses `hitAreaMargins={{ coarse: 15, fine: 2 }}`: 12 px in all, without reaching into the code
  card's scrollbar.
- The "Select a file to edit" placeholder is a card too, so the layout keeps its shape when a file opens.
Applies to: U-09

## D-025: Slate tokens
Supersedes: D-008's values. Selectors and structure stand.
Decision: `apps/web/src/styles/tokens.css` is the source of every Paper and Slate value, and D-009's test holds the
contrast. The reasons behind Slate's values:
- It is not Paper with the hue turned: cool neutrals, a teal accent (the hue of Typst's `#239dad`), a selection
  tinted with the accent, and, in light mode, white text on primary buttons.
- The accent stays out of the code in both palettes, so it always means focus, link or drag. That is why functions are
  teal in Paper, whose accent is blue, and blue in Slate, whose accent is teal.
- Keywords are rose red, not violet: violet is ruled out across the app, and Typst's own keyword colour is red. The rose
  stays 30 degrees of hue away from `danger`, which marks invalid syntax.
- Dark modes give the page a real shadow although menus have none: the white page sits on a mid-dark frame, where a
  shadow shows and softens the edge.
The Slate dark ground is `#14181d`, also as D-007's theme colour (`THEME_COLOR` in `lib/theme.ts` and the inline script
in `index.html`).
Applies to: U-05, U-09

## D-027: setTextColour on a cursor inside a word checks the word's range
Supersedes: the replacement condition of D-003 for empty cursors.
Decision: for an empty cursor inside a word (D-003 rule 2), setTextColour runs the colour-replacement check
on the word's range instead of the cursor position. If the text before the word matches
`/#text\(fill: (red|orange|green|blue|purple|gray)\)\[$/` and the text after it starts with `]`, only the
colour word is replaced and the cursor stays in the same place in the text. Two examples:
- `"#text(fill: red)[he‸llo]"` with blue gives `"#text(fill: blue)[he‸llo]"`;
- with red, it returns null.
Otherwise D-003 applies unchanged.
Applies to: U-10

## D-028: Template tooling details
Supersedes: parts of D-020.
Decision:
- **check-web.mjs:**
  - Its recursive walk must call itself under its current name.
  - It mirrors the server's `collectTemplateEntries`: it uses `lstat`, skips symbolic links, and skips any
    file or directory whose name starts with ".".
- **sync-lib.sh:** a template imports lib if one of its `*.typ` files contains a quoted path whose last
  segment is exactly `lib.typ`. The file must not itself be named `lib.typ`, at any depth.
  - Grep with `-E '"(\.\./|/)*lib\.typ"'`. That matches `"lib.typ"`, `"/lib.typ"` and `"../lib.typ"`, and
    not `"table-lib.typ"` or `"mylib.typ"`.
  - The copy target stays `<slug>/lib.typ`.
Applies to: T-04

## D-029: No gradients in templates
Decision: the editor's live preview (typst.ts canvas renderer) paints any gradient fill solid black, whether
the gradient is on the page, a rect or text. PDF export and thumbnails are fine; the preview is not.
- Templates must not use `gradient.` at all. Where a design asks for a gradient, draw it as stepped solid
  bands.
- birthday-invitation: draw its background in `page(background: ...)` as 64 equal-height full-width rects.
  Band i (0 to 63) gets `color.mix((colours.peach, 100% - t), (colours.lilac, t))` with t = i / 63 × 100%.
  The page fill stays `colours.peach` as a base.
- `check.sh` fails any template whose `.typ` files contain `gradient.` (outside comments is not required:
  any occurrence fails), with the message "templates/<slug> uses a gradient; the editor preview paints
  gradients black (D-029)". Its header comment lists the rule.
Supersedes: the gradient clause of D-015.
Applies to: T-05

## D-030: Format command robustness
Supersedes: the word-char definition and the unwrap conditions of D-003, the findLabels regex of D-004, and
insertReference's spacing.
Decision:

**(a) Word chars.**
- A word char is `/[\p{L}\p{M}\p{N}]/u`.
- An apostrophe (`'` or `’`) also counts as a word char when the characters on both sides of it are
  letters.
- findLabels uses `/<([\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_\-.:]*)>/gu`.

**(b) Unwrap only real pairs.**
- **Symmetric markers** (open === close: `*`, `_`, `` ` ``, `$`):
  - Rule 1(b) applies only if the inner text (the selection without its first and last marker) contains no
    `open`.
  - Rule 1(a) applies only if all of these hold:
    - the selection contains no `open`;
    - the char before the outer `open` is absent or not a word char;
    - the char after the outer `close` is absent or not a word char.
- **Function wrappers** (`#name[` … `]`, including `#text(fill: X)[`): rules 1(a) and 1(b) apply only if
  the inner text's square brackets balance. Scan left to right: never more `]` than `[`, and equal counts at
  the end.
- Otherwise rule 1(c) wraps.

**(c) Empty pair toggles off.**
- An empty cursor with `open` just before it and `close` just after it deletes both.
- The cursor goes to `pos - open.length`.
- This check runs before rules 2 and 3.

**(d) Direction.** Every non-empty range a command returns keeps the original range's anchor/head direction.

**(e) insertReference** adds one space before the inserted text when the char before is a word char, and
one space after it when the char after the range is a word char. The cursor ends after the label, before
that trailing space.

**(f) findLabels** blanks out these before matching:
- line comments (`//` to end of line);
- block comments (`/* … */`);
- raw text: fenced blocks between ```` ``` ```` lines, and single-backtick spans.

**(g) toggleList:** a line that is exactly the marker, optionally indented, with nothing after it, counts as
having the marker. Removing it leaves the indentation.
Applies to: U-11

## D-031: Format bar menu focus, keyboard and placement
Supersedes: the menu closing and focus parts of D-005, and the clamping in D-005/D-023.
Decision:

**(a) Where focus goes on close.**
- Escape: focus the trigger.
- Picking an item: focus the editor.
- Any other close (trigger clicked again, outside click, scroll, resize, focus leaving the menu): if focus is
  inside the menu at that moment, focus the editor view. Otherwise leave focus alone.

**(b) Leaving the menu.**
- Tab or Shift+Tab inside a menu: preventDefault, close it, focus the trigger.
- Focus moving to anything outside the menu and its trigger closes the menu.

**(c) No side effects in state updaters.** Focus calls happen in event handlers or effects, never inside a
setState updater.

**(d) Placement.**
- Measure the panel in a layout effect after it renders, then clamp: `left = max(8, min(triggerLeft, innerWidth - 8 - width))`.
- Re-measure once more if the width changed after moving.
- If the panel would overflow the bottom, open it above the trigger instead (`top = triggerTop - 4 - height`,
  at least 8).

**(e) Comment tooltip.** The Comment button's title shows its shortcut: "Comment (⌘/)" on Mac,
"Comment (Ctrl+/)" elsewhere.

**(f) Accessibility.**
- The six swatches sit in a `role="group"` with `aria-label="Text colour"`.
  - Inside the group, ArrowLeft and ArrowRight move between swatches.
  - ArrowUp and ArrowDown move to the previous or next menu item outside the group.
  - The visible "Text colour" caption gets `aria-hidden="true"`.
- The @ menu's empty-state hint gets an id, and the menu element points at it with `aria-describedby`.
Applies to: U-12

## D-032: Menu panel width does not depend on its position
Decision: the format bar's menu panel gets the Tailwind class `w-max` and the inline style
`maxWidth: "calc(100vw - 16px)"`. Its existing min-w and max-w classes stay. Its width is then its content
width, and moving it does not change it, so D-031(d)'s clamp leaves the 8 px margin. Observed before this:
a 375 px phone, the @ menu at the end of the bar, right gap 0.
Applies to: U-13

## D-033: Wrapping never produces markup that breaks or changes meaning
Source: PR #5 review, I-1 and M-2. Checked against Typst 0.15.1:
- `foo_*bar*` fails with "unclosed delimiter", while `*foo_bar*` compiles;
- `a*b*c` does not bold;
- `my_#emph[var]_name` loses its underscores;
- `my#strong[var]name` works;
- `#strong[*Note:* see the *appendix*]` works;
- `#strong[foo *b]ar* baz` fails.
Supersedes: the word-char definition in D-030(a), and rules 1(c) and 3 of D-003.
Decision:

**(a) Word chars.**
- Base word chars are `/[\p{L}\p{M}\p{N}]/u`.
- `'`, `’` and `_` also count as word chars when the characters on both sides are base word chars. So
  `foo_bar`, `user_id` and `x_1` are one word.

**(b) Before wrapping a non-empty range** (rule 1(c), after rules 1(a) and 1(b) were tried), the command
refuses that range, leaving it unchanged, when any of these hold:
1. The selected text has an odd count of `*`, of `$`, of `` ` ``, or of "free" `_`. A free `_` is one not
   between two base word chars.
2. The selected text's square brackets don't balance (as in D-030(b)).
3. The char just before `from` is one of `* _ $ `` ` `` and the char before that is a base word char; or the
   char just after `to` is one of those and the char after that is a base word char.
4. For symmetric markers only (`*`, `_`, `$`, `` ` ``): the char just before `from` equals `open`, or the
   char just after `to` equals `close`.
5. Math (`$`) or inline raw (`` ` ``): the selection contains its own marker, or contains a blank line
   (`\n[ \t]*\n`). There is no function form for these.

**(c) Function form for bold and italic.** Bold wraps with `#strong[` … `]` and italic with `#emph[` … `]`,
instead of `*`/`_`, when any of these hold:
- the selection contains that command's own marker (bold: `*`; italic: a free `_`);
- the selection contains a blank line;
- the char just before `from`, or just after `to`, is a base word char (a wrap inside a word).
Otherwise the markup form is used, as before. Unwrapping (rules 1(a) and 1(b)) still recognises only the
markup form for `*` and `_`. The function wrappers (underline and the others) unwrap as before.

**(d) Empty cursors.**
- D-030(c) (an empty pair toggles off) applies only when the char before `open` and the char after `close`
  are not base word chars.
- Rule 3 (insert an empty pair) refuses when the char just before the cursor, or the char at it, is one of
  `* _ $ `` ` ``.

**(e) Unwrap-outside (1(a)) for symmetric markers** additionally requires:
- the char before the outer `open` is absent, whitespace, or one of `( [ { " ' “ ‘`;
- the char after the outer `close` is absent, whitespace, or one of `. , ; : ! ? ) ] } " ' ” ’`.

**(f) Return value.** If every range is refused, the command returns null. A refused range is otherwise
left exactly as it was.

Examples (‹ › is a selection, ‸ a cursor):
- `foo_b‸ar` with bold gives `*foo_b‸ar*`;
- `my_‹var›_name` with italic or bold gives null;
- `my‹var›name` with bold gives `my#strong[‹var›]name`;
- `‹*Note:* see the *appendix*›` with bold gives `#strong[‹*Note:* see the *appendix*›]`;
- `‹$a$ and $b$›` with math gives null;
- `$(a)$‹ and ›$(b)$` with math gives null;
- `2*‸*3` with bold gives null;
- `$a$‸$b$` with math gives null;
- `foo ‹*b›ar* baz` with bold gives null;
- `_b‸ar_` with bold gives `_*b‸ar*_`.
Applies to: R-01, R-02

## D-034: Reference insertion, the @ hint and no-op headings
Source: PR #5 review, M-6 and M-7.
Decision:

**(a) insertReference.** When the char just before `from` is `@`, insert only the label: no second `@` and
no leading space. The trailing-space rule of D-030(e) still applies.

**(b) The @ menu's empty-state hint** reads exactly as follows. Every snippet compiles.
- First line, as text: "No labels in this file yet. Label a figure, then pick it here:"
- Then, in mono: `#figure(rect(), caption: [A box]) <box>`
- Then, as text: "Headings need numbering before you can reference them:"
- Then, in mono: `#set heading(numbering: "1.")`
The menu's `aria-describedby` keeps pointing at the hint's container.

**(c) setHeading.** A line that has no heading prefix and is asked for level 0 is left alone. If no line
changes, return null. This restores D-004's "null when nothing changes".
Applies to: R-01, R-02

## D-035: Sample names that resemble real organisations
Source: PR #5 review, M-8, plus a web check of every organisation name in the eight templates on
2026-12-16. These are replaced:
- in `templates/resume/main.typ`:
  - "Kirana Kart, Hyderabad" (close to Zepto's former legal name) becomes "Bluebell Bazaar, Hyderabad";
  - "Paisa Path, Bengaluru" (a personal-finance blog called PaisaPath exists) becomes "Moonlit Mango Labs,
    Bengaluru";
  - "Malnad College of Engineering" (a real college in Hassan) becomes "Chamundi Hills College of
    Engineering", keeping the city;
  - "Deccan Institute of Design" (close to the real INIFD Deccan) becomes "Western Ghats School of Design",
    keeping the city;
  - the project "Namma Bus Board" (close to the real Namma BMTC app) becomes "Pocket Stop";
- in `templates/certificate/main.typ`: "Aravalli Public School" (real "Aravali Public School"s exist in
  Rajasthan) becomes "Jharokha Hill School".

Everything else is kept: Studio Tamarind and Kaapi Corner (no real match found), and Peepal Grove, Sunset
Sounds, Gulmohar Park Amphitheatre and Kochi Coastal Clean-up (generic, fictional context). People's names
are common names with no other identifiers.

**Each new name keeps** the existing case style (for example upper-cased in headers), and the layout must
not change page counts.
Applies to: R-03

## D-036: Tests that compile the commands' output
Source: PR #5 review, "Tests".
Decision: new file `apps/web/src/components/Editor/formatCommands.compile.test.ts` (vitest, node environment).

**Compiler set-up.**
- It uses the typst.ts web compiler from `apps/web`'s node_modules, the same packages and recipe as
  `templates/check-web.mjs`.
- It is initialised in `beforeAll` with only the four `apps/web/public/fonts/typst/NotoSans-*.ttf` files.
  The default font assets are not fetched: no network.
- Timeouts are 60 s for `beforeAll` and 20 s per test.

**Each case** is an input in the ‹ › ‸ notation, a command, and either "compiles" or "null":
- First assert that the input document (with the header `#set text(font: "Noto Sans")` prepended) compiles
  with no error and no warning.
- For "compiles", the command returns non-null, and the resulting document, with the same header, compiles
  with no error and no warning.
- For "null", the command returns null.
- Use `diagnostics: "full"` and fail with the diagnostics' text.

**At least 45 cases**, covering every exported command and every D-033 example, plus at least:
- bold, italic, underline and highlight with a cursor in a plain word, in a snake_case word, and in a
  Devanagari word;
- a selection inside a sentence and a selection inside a word;
- the PR review's examples:
  - `foo_bar`;
  - the three D-030 lock-ins;
  - `2**3`;
  - `$(a)$ and $(b)$`;
  - partial markup;
  - two paragraphs, where bold gives `#strong[...]` and math gives null;
- setHeading 0 to 3 on plain and heading lines;
- toggleList on/off with `-` and `+`;
- toggleRaw single-line and multi-line (fence and unfence);
- setTextColour wrap and replace;
- insertReference into a document that contains `#figure(rect(), caption: [A box]) <box>`:
  - after a space;
  - inside a word;
  - right after a typed `@`.
Applies to: R-01

## D-037: Which markers count, and lone markers
Source: R-02's question and a compile check on Typst 0.15.1:
- `a b*c d` and `#underline[b*c]` compile (a `*` inside a word is literal);
- `#underline[b *c]`, `***` and `#strong[*]` fail with "unclosed delimiter";
- `#underline[a_b]` compiles, while `#underline[a _b]` fails.
Clarifies D-033(b)1.
Decision:
- **What counts:** the odd-count check counts free `*` and free `_` (a free marker is one not between two base
  word chars), and every `$` and every `` ` ``.
- **Where it applies:** to every wrap command: bold, italic, math, inline raw, the `#name[…]` function
  wrappers and setTextColour.
- **Lone markers:** bold on `‹*›` returns null. The old test "wraps a lone marker instead of unwrapping it"
  now expects null.
- **insertReference(null) after `@`:** returns null when the char just before `from` is `@`, because there is
  nothing to insert.
Applies to: R-02

## D-038: Typst syntax access for format commands
Source: PR #5 second re-review (I-A, I-B, I-C); the owner's coordinator asked for a
generate → validate → fall back → refuse design.
Facts:
- `codemirror-lang-typst` 0.4.0 ships Typst's own parser (`typst-syntax`) as wasm:
  `wasm/typst_syntax.js` exports `TypstWasmParser`.
  - `new TypstWasmParser(text).tree()` returns `{ kind: number, length, erroneous?, error?: { message }, children }`.
  - Lengths are UTF-16 code units (verified with Devanagari text).
  - `TypstWasmParser.get_node_types()` returns `[name, id]` pairs ("Error", "LineComment", "BlockComment",
    "Markup", "Text", "Strong", "Emph", "FuncCall", "FieldAccess", "Semicolon", …).
  - Each parser must be `free()`d.
- The parser loads in vitest with `vite-plugin-wasm` and `server.deps.inline: ["codemirror-lang-typst"]`
  (verified).
Decision:

**Module.** New `apps/web/src/components/Editor/typstSyntax.ts`.
- It imports `TypstWasmParser` through the alias `typst-syntax-wasm`, which both `vite.config.ts` and
  `vitest.config.ts` resolve to `<apps/web>/node_modules/codemirror-lang-typst/wasm/typst_syntax.js`.
- `vitest.config.ts` gets `plugins: [wasm()]` and `test.server.deps.inline: ["codemirror-lang-typst"]`.

**Exports:**
```ts
export interface TNode { kind: string; from: number; to: number; error: string | null; children: TNode[] }
export function parseTypst(text: string): TNode;   // absolute UTF-16 offsets; names via get_node_types; always frees the parser
export function collectErrors(root: TNode): { from: number; to: number; message: string }[];
export function collectComments(root: TNode): { from: number; to: number }[];   // LineComment and BlockComment
export interface Leaf { from: number; to: number; kind: string; path: string }  // path = ancestor kinds below the root, joined by "/"
export function leaves(root: TNode): Leaf[];
export function pathTo(root: TNode, from: number, to: number): TNode[];  // root … deepest node with node.from <= from && to <= node.to
```

**Tests** (`typstSyntax.test.ts`):
- `x *ab* y` has a Strong at 2..6;
- `foo_*bar*` has the error "unclosed delimiter";
- `and/*or*` has a BlockComment;
- `#underline[c].yaml` has a FieldAccess whose child is a FuncCall;
- `#strong[x];y` gives a FuncCall followed by a Semicolon;
- offsets in `कि *ताब*` are correct.
Applies to: V-01

## D-039: Format results can be a refusal
Supersedes: the return type in D-001.
Decision: new file `apps/web/src/components/Editor/formatResult.ts`:
```ts
import type { TransactionSpec } from "@codemirror/state";
export interface FormatRefusal { refused: true; reason: string }
export type FormatResult = TransactionSpec | FormatRefusal | null;
export function isRefusal(r: FormatResult): r is FormatRefusal;
export const REFUSAL_MESSAGE = "Can't format this selection here.";
```
- `null` means there was nothing to do.
- A refusal means the command could not produce valid markup here, and the UI must say so.
- A spec is dispatched.
- Every format command (and `FormatFn`) returns `FormatResult`.
Applies to: V-01, V-02, V-04

## D-040: Generate, validate, fall back, refuse
Supersedes: D-003's rules 1(a), 1(b) and 3 for deciding unwraps, and D-030(b)/(c), D-033(b)-(e) and D-037.
Kept: D-002 metadata, D-003 rule 2 (a cursor in a word acts on the word), D-033(a) word chars, D-026 and
D-030(d) direction, D-027 colour-in-word, D-030(e)-(g) and D-034.
Decision: every command builds candidate edits, validates each with D-041 in order, and dispatches the
first valid one. If none is valid, it returns a refusal.

**1. Toggle off (tried first).**
- Parse the document. If the selection, or the cursor or word, lies inside the content of a node of the
  command's own kind, the only candidate is removing that node's wrapper. The node kinds are:
  - bold: `Strong`, or a `FuncCall` named `strong`;
  - italic: `Emph`, or a `FuncCall` named `emph`;
  - function wrappers: a `FuncCall` with that name;
  - math: an inline `Equation`;
  - inline raw: an inline `Raw`.
- To remove the wrapper, delete the markers, or `#name[` and `]` plus a `;` directly after the `]`. The
  content stays.
- This makes the bar's own `#strong[…]` toggle off (M-7), and works next to `।`, `—`, `…`, `%` and `-` (M-1).

**2. Wrap candidates, in order:**
- bold and italic: `*x*` / `_x_`, then `#strong[x];` / `#emph[x];`;
- underline, strike, highlight, superscript, subscript and small caps: `#name[x]`, then `#name[x];`;
- setTextColour:
  - inside an existing `#text(fill: C)[…]` (the selection or word is inside its content), replace only C;
  - otherwise `#text(fill: c)[x]`, then `#text(fill: c)[x];`;
- math: `$x$` only;
- inline raw: `` `x` `` only;
- empty cursor outside a word: the empty pair (`**`, `__`, `$$`, ` `` `, `#name[]`). Then the function form
  with `;`, where one exists.

**3. Line commands** (setHeading, toggleList, multi-line toggleRaw): one candidate each, as in D-004 and
D-026.
- For toggleRaw, an unfence is decided by the tree: the selection must lie in one fenced `Raw` node, and its
  own fence lines are removed (fixes M-4).
- If validation fails, refuse. A multi-bullet or heading selection that can't be done cleanly is refused
  (M-3).

**4. insertReference:** one candidate (D-030(e), D-034). Validate it, and refuse if it fails.

**5. Several ranges:** build the combined edit and validate it once. If it is invalid, refuse the whole
command.
Applies to: V-02

## D-041: The validator
Decision: `validateEdit(before: string, after: string, info)` lives in a new
`apps/web/src/components/Editor/formatValidate.ts`.
- `info` gives the edit's span in `before`, the same span in `after`, and the expectation: a wrap with its
  selection and form, an unwrap, a line command with its target lines and expected line kinds, a replace, or
  an insert.
- It parses `before` and `after` with D-038.
- A candidate is valid only if all of these hold:
  - **(a) No new errors:** `collectErrors(after).length <= collectErrors(before).length`, and no error lies
    inside the edit span in `after`.
  - **(b) No new comments:** the comment count and the total comment length are unchanged (fixes I-A).
  - **(c) Wraps produce exactly one wrapper node.**
    - *Markup form:* a `Strong`, `Emph`, inline `Equation` or inline `Raw` node exactly covers the
      wrapper, and its parent is a `Markup` node.
    - *Function form:* a `Hash` leaf at the wrapper start is followed by a `FuncCall` node that ends at the
      `]`. Its parent is `Markup`, not `FieldAccess`, `FuncCall` or anything else (fixes I-B).
    - *Either form:* the content of that node (the `Markup` inside the delimiters or content block) covers
      exactly the selected text.
  - **(d) Text outside the edit keeps its meaning.** Take every leaf of `before` that ends at or before the
    edit start, or starts at or after the edit end. Map its position into `after`. It must have the same
    text, kind and path in `after`. (A comment swallowing text, or emphasis flipping across the document,
    fails this.)
  - **(e) Line commands produce the expected kind on every target line.**
    - Each target line begins with the expected kind: `Heading` of level n, `ListItem`, `EnumItem`, plain
      text, or the fence.
    - Its text leaves, minus the markers, read the same as before.
    - Lines that aren't targets pass (d).
Applies to: V-02

## D-042: Visible feedback when a command refuses
Decision: in `FormatBar.tsx`:
- A `role="status" aria-live="polite"` element always exists, empty when idle.
- When a button, menu item or shortcut gets a refusal, it shows `REFUSAL_MESSAGE` for 3 s.
- Placement: the bar's root becomes `relative`, and the message sits under the bar's right end:
  `absolute right-0 top-full z-30 mt-1 rounded-control border border-raised-edge bg-raised px-2 py-1 text-[12px] text-muted shadow-raised`.
- Shortcuts: `formatKeymap.ts`, on a refusal, dispatches `new CustomEvent("tp-format-refused", { bubbles: true })`
  on `view.dom`. FormatBar listens on `document` and shows the message when `getView()?.dom` contains the
  event target.
- Editor focus is unchanged.
- No silent failures (M-5).
Applies to: V-04

## D-043: Fuzz test
Decision: new `apps/web/src/components/Editor/formatCommands.fuzz.test.ts`.

**Randomness.** A fixed-seed PRNG (mulberry32, seed 20261216).

**Cases.** At least 2,000 (2,500 by default). The test logs `fuzz cases: N` and `fuzz spec results: M`.

**Documents.** Each document is 1 to 4 lines. Fragments are drawn from:
- ASCII words and Devanagari words;
- snake_case words;
- the punctuation `/ . , ; : - — … % ।`;
- URLs (`https://x.example/a_b`);
- `usr/bin`, `config.yaml`, `init()`, `item[0]`;
- `*b*`, `_e_`, `$x$`, `` `c` ``, `#strong[s]`, `#emph[e];`;
- line prefixes `- `, `+ ` and `= `.

A document is kept only if it compiles cleanly; otherwise draw another.

**Selection and command.**
- The selection is a random empty cursor or range, never splitting a surrogate pair.
- The command is a random exported command, with random arguments for colour, level, marker and label.

**Oracle.**
- `null` or a refusal passes.
- A spec is applied, and the result must:
  1. compile with the typst.ts compiler offline, with Noto Sans, as in D-036, with no error and no
     warning (ignoring only the "no font could be found" math-font error);
  2. keep the same visible non-whitespace text in document order as before. Visible text is the
     concatenated text of leaves of kinds `Text`, `SmartQuote`, `Shorthand`, `Escape`, `MathText`,
     `MathIdent`, `RawTrimmed`, `Link` and `Ref`, outside comments. insertReference cases check only rule 1.

**Failures** print the case index, document, selection, command, output and diagnostics.

**Runtime.** It runs in the normal web test suite, with a timeout of at most 180 s.
Applies to: V-03

## D-044: Stricter validation (from the first fuzz run)
Source: the fuzz run at 374399a, which had 124 failures out of 2,500.
Supersedes: D-041(d).
Decision:

**(a) Character-level outside check.** Replaces the leaf-level D-041(d).
- For every character position `c` in `before` that lies outside the candidate's edit span, map it into
  `after`: unchanged before the span, shifted by the length change after it.
- The leaf containing `c` in `before` and the leaf containing the mapped position in `after` must have:
  - the same kind, treating Text and Space as one kind;
  - the same ancestor path.
- This covers leaves that straddle the edit boundary, so it catches each of these:
  - a `;` that shared a Text leaf with the word and became the `#sub[…];` terminator;
  - an edit that splits an `@ref`, a link, a label or a code identifier.

**(b) Grapheme boundaries.** Using `Intl.Segmenter(undefined, { granularity: "grapheme" })`, a non-empty
selection whose `from` or `to` falls inside a grapheme cluster (for example between a Devanagari consonant
and its vowel sign) is refused. Cursor-in-word ranges are always whole words.

**(c) Maths wraps.** A `$x$` candidate is valid only if every `MathIdent` leaf inside the new `Equation` is
exactly one character. Multi-letter identifiers are evaluated as variables, so `$foo_bar$` fails with
"unknown variable" at compile time, which the syntax tree can't see.

**(d)** D-041 (a), (b), (c) and (e) stand.
Applies to: V-05

## D-045: Fuzz oracle (refines D-043)
Supersedes: oracle 2 of D-043.
Decision:

**Edit span.** Compute it independently of the validator: the longest common prefix `p` and suffix `s` of
`before` and `after` give `[p, before.length - s)` in `before` and `[p, after.length - s)` in `after`.

**(a) Outside text, for every command.** Each character outside the span must be equally visible or
invisible in both documents, and must be the same character.
- "Visible" means inside a leaf of a visible kind: Text, SmartQuote, Shorthand, Escape, MathText,
  MathIdent, RawTrimmed, Link or Ref, and not inside a comment.
- This catches truncation, comments and swallowed characters.

**(b) Inside text, for formatting commands** (bold, italic, underline, strike, highlight, superscript,
subscript, small caps, setTextColour, setHeading, toggleList): the visible non-whitespace text of the whole
document must also be equal (the original D-043 oracle 2).

**(c) Literal commands.** For math, inline raw and toggleRaw (fence and unfence) only (a) applies, because
these deliberately show source text literally or as maths.

**(d) insertReference:** only (a) and compile.

**Unchanged:** the compile oracle, the seed, the case counts and the failure printing.
Applies to: V-06

## D-046: Fuzz oracle clarifications
Clarifies D-045.
Decision:
- **(a) Whitespace.** Oracle (a) checks visibility only for non-whitespace characters outside the span.
  Whitespace characters only need to be the same character. Typst's parser splits a space out of a Text leaf
  into a Space leaf when markup is inserted next to it, and both render the same.
- **(b) Generic commands.** `toggleMarkup` with `*` or `_`, and `toggleFunction` with any name, count as
  formatting commands, so they get oracle (b). `toggleMarkup` with `$` or `` ` `` is literal, so only (a)
  applies.
Applies to: V-06

## D-047: Whitespace in the outside check; warning-free empty pairs
Source: V-05's report, and a compile check on Typst 0.15.1: `a ** b` and `a __ b` warn "no text within
stars/underscores", while `#strong[]`, `#emph[]`, `$$`, ` `` ` and `#underline[]` compile cleanly.
Decision:
- **(a) Whitespace.** In D-044(a)'s per-character check, a whitespace character outside the edit span only
  needs to be the same character in `after`. Its kind (Text, Space or Parbreak) and path are not compared.
  Non-whitespace characters keep the full kind and path check. This restores headings and bullets added on a
  blank line between paragraphs. The two tests V-05 changed to "refused" go back to their original
  expectations: `a\n‸\nb` gives `a\n= ‸\nb` with setHeading(1), and `a\n- ‸\nb` with toggleList("-").
- **(b) Empty pairs.** For an empty cursor outside a word, bold and italic try `#strong[]` / `#emph[]`, then
  `#strong[];` / `#emph[];`. They never insert `**` or `__`. The cursor goes inside the brackets. Math, raw
  and the function wrappers are unchanged.
Applies to: V-07

## D-048: Narrow scope: inline commands stay inside one block, line commands touch only markers
Source: the third review of PR #5 (I-1 to I-3). The coordinator decided to narrow the scope instead of
adding special cases.
Decision:

**(a) Inline commands work within a single block.** These are bold, italic, underline, strike, highlight,
setTextColour, superscript, subscript, small caps, inline raw, math and insertReference. A block is the
content of one paragraph, one list item, one enum item or one heading.
- **Trim first:** trim leading and trailing whitespace and newlines from a non-empty selection. This covers
  triple-click.
- **One block only:** if the trimmed selection still crosses a block boundary, refuse.
- **Code statements:** never wrap any part of a code statement (a SetRule, ShowRule, LetBinding,
  ModuleImport or ModuleInclude node, or its line). Refuse.
- **Labels:** never wrap or move a label. If the selection overlaps a Label node at its start or end, shrink
  it to exclude the label and any whitespace before it. If the label is in the middle, refuse.
- **Blank lines:** a cursor on a blank line refuses.

**(b) Line commands work line by line:** setHeading levels and Normal text, bullets and numbers.
- They change only each target line's marker (`=…`, `- `, `+ `, `N. `).
- The rest of every line stays byte-identical.
- No other text is inserted, removed or moved.

**(c) The validator also checks block structure** (adds to D-041/D-044):
- Outside the edit, the document must keep the same paragraphs, list and enum items (each with the same
  nesting depth) and headings (each with the same level).
- Each must sit at its mapped start position. Compare by mapped start position, not by kind names in order.
Applies to: X-02

## D-049: Rendered-output fuzz oracle
Source: the third review, I-4. Checked: the Typst CLI's HTML export (`typst compile --features html
--format html`, 0.14.2 and 0.15.1) gives semantic structure:
- `<p>`, nested `<ul>`/`<ol>`/`<li>`, and `<hN>` for headings (`<h2>` for a level-1 heading), with
  numbering text;
- `<strong>`, `<em>`, `<s>`, `<mark>`, `<sup>`, `<sub>`, `<code>`, MathML;
- `<span style="text-decoration: underline">` and `<span style="font-variant-caps: small-caps">`;
- `<a>` for references and links;
- the effects of show rules such as `#show "cat": "dog"`.
Text colour is not shown. Each compile takes about 10 ms.
Decision: new `apps/web/src/components/Editor/formatCommands.render.fuzz.test.ts`. The D-043 fuzz file
stays as a second, cheaper check.

**Typst binary.** The CLI is found from `TYPST_BIN`, or `typst` on PATH. If neither exists, the test fails
with a clear message; it never skips. CI's web test job installs Typst 0.14.2, the same way the templates job
does.

**Generator.** A fixed seed, at least 5,000 cases. Documents mix:
- plain prose paragraphs and blank lines;
- nested bullet lists and numbered lists;
- headings with labels (`= Intro <intro>`), with `#set heading(numbering: "1.")` present in some documents;
- `#set`/`#show`/`#let` lines, with show rules whose effect is visible in HTML (`#show "cat": "dog"`,
  `#show emph: strong`);
- `@refs` to existing labels, URLs, raw blocks and inline raw, and maths;
- Devanagari, snake_case and the earlier punctuation set.

Selections include:
- triple-click shapes (a whole line plus its newline);
- whole paragraphs;
- ranges across two list items or headings;
- labels;
- blank lines;
- cursors and random ranges.

**Oracle,** for every spec result:
1. **typst.ts compile:** the edited document compiles with typst.ts as in D-036, including a final
   `#context panic(SENTINEL)` line so warnings surface. No errors, and no warnings except the D-036
   math-font one.
2. **CLI HTML:** compile both documents with the CLI to HTML. Ignore only the "html export is under active
   development" warning; any other warning or error fails.
3. **Blocks:** parse each HTML into blocks, in document order. Each block has a kind (`p`, `li` with depth
   and list type, or `h` with level) and normalised text content. The sequence of block kinds must be
   identical.
4. **Text:** every block's text must be identical, except that literal commands (math, inline raw,
   toggleRaw) may change the text of the one block that holds the selection.
5. **One new formatting node:** for bold, italic, underline, strike, highlight, superscript, subscript, small
   caps and inline raw, the block holding the selection gains exactly one new matching element (`strong`,
   `em`, underline span, `s`, `mark`, `sup`, `sub`, small-caps span, `code`). Its text equals the trimmed
   selection, or the cursor's word.
   - toggling off removes exactly one such element;
   - line commands change only the target blocks' kind or level;
   - setTextColour gets 1 to 4, since colour isn't visible in HTML.

**Refusal rate.**
- Report the refusal rate per command.
- On the plain-prose subset (single-paragraph documents of words, spaces and `. , ; : ! ? ' - ।`, with
  selections inside the paragraph), the refusal rate of each inline command must be at most 35%. Line
  commands must refuse 0%.
- The test fails if either limit is exceeded.

**Runtime.** Before documents are compiled once and cached. CLI compiles run in parallel (a pool of 8). The
test may take at most 240 s.
Applies to: X-01, X-02

## D-050: Parse only the affected blocks (performance)
Decision: if it is simple, the validator parses only the affected top-level blocks plus one block of margin
on each side, instead of the whole document several times per click. If it can't be done with confidence
that results stay identical, leave it as a listed follow-up.
Applies to: X-02

## D-051: Render-oracle clarifications
Clarifies D-049, from X-01's questions.
Decision:
- **(a) Typst version.** The render oracle uses Typst 0.15.1. Typst 0.14.2's HTML export drops every
  equation (with a warning), so maths would go unchecked. The oracle compares two compiles from the same CLI,
  so the version doesn't bias it. Thumbnails and the browser stay on 0.14.
  - CI's web test job installs Typst 0.15.1, with a sha256 check, instead of 0.14.2.
  - The test fails clearly if the CLI is older than 0.15.
- **(b) insertReference** may change the text of the one block holding the selection, as literal commands
  do.
- **(c) Line commands** (setHeading, toggleList, multi-line toggleRaw):
  - Every block that doesn't overlap a target line must stay identical: kind, level or depth, text, and
    order.
  - The target lines' text, without their markers, must be preserved, concatenated.
  - "On" commands (setHeading(n > 0), a list on, a fence) turn each target line into exactly one block of the
    requested kind. A fence turns all its target lines into one raw block.
  - "Off" commands (setHeading(0), a list off, an unfence) may merge target lines with each other, which is
    what the plain markup means. They must never merge with or re-nest a non-target block.
  - A merge with a non-target block (for example a heading turned off that joins the next paragraph, or a
    nested item turned off that joins its parent) is a failure. The command must refuse it.
- **(d) Maths** is exempt from the 35% plain-prose refusal limit. Refusing multi-letter prose words is
  required (D-044(c)). Its rate is still reported.
- **(e) X-01's other choices are accepted.** A `<p>` inside an `<li>` belongs to the item. Text outside
  p, li and h is one "outside" block. References read as `@label` for line commands, and heading numbering
  is ignored for them.
Applies to: X-01, X-02

## D-052: Shrink selections past block markers; three oracle bugs
Source: X-02's blocked report. The render fuzz had 28 failures left, all in D-049 step 5 (`expectedText`).
Decision:

**(a) Commands.** A non-empty selection used by an inline command is shrunk, in this order:
1. trim whitespace and newlines (D-048(a));
2. if it starts at or inside a line's block marker (a heading `=+ `, a list `- `, an enum `+ ` or `N. `,
   with any indentation), move its start past the marker and the space after it;
3. shrink off labels at its ends (D-048(a)).

If what remains is empty, refuse. So triple-clicking a heading or list item and pressing Bold wraps its
content: `- ‹buy milk›` gives `- *buy milk*`. This replaces X-02's strict refusal of selections that include
a marker.

**(b) Oracle bugs fixed** (formatCommands.render.fuzz.test.ts, `expectedText`). These correct the oracle;
they don't relax it.
1. **References.** A reference's rendered text is unpredictable ("Section 1", "Figure 1"). Detect it by the
   leaf kind `RefMarker`, or an ancestor `Ref`, not by a leaf of kind `Ref`, which never occurs.
   - When the expected element's selection contains a reference, check the element's existence and the
     selection's non-reference text, in order, instead of exact equality.
2. **Shrunk selections.** Expected text is computed from the selection after (a)'s shrinking: whitespace
   trimmed, the leading block marker dropped, labels at the ends dropped. This applies to inline raw too.
3. **Show-rule scope.** A string show rule (`#show "cat": "dog"`) applies only to text after the rule's
   line, as in Typst. Text before it is expected unchanged.
Applies to: X-01 (oracle), X-02 (commands)

## D-053: Content blocks are block containers
Source: the fourth review of PR #5, I-5. `collectBlocks` treats a content block (`#[…]`, `#text(…)[…]`,
`#box[…]`, any function's `[…]` argument) as part of one paragraph, so structure inside it goes unchecked.
Decision:
- **(a) Recursion.** When a ContentBlock's Markup holds block-level children (a Parbreak, ListItem,
  EnumItem, Heading or TermItem), `collectBlocks` recurses into it.
  - Its children become blocks of their own, keyed by their content-block nesting path, with list depth and
    heading level measured inside that block.
  - A ContentBlock with only inline content stays part of the enclosing paragraph.
  - The single-block rule for inline commands (D-048(a)) and the validator's structure check (D-048(c)) both
    use these blocks.
- **(b) Unclosed `[`.** Any edit whose span lies inside, or after the start of, a ContentBlock that has a
  syntax error (an unclosed `[`) is refused.
- **(c) Line commands** inside a content block follow D-048(b) and D-051(c) with the block-container
  structure. For example, "Normal text" on a heading inside `#[…]` that would join the next paragraph is
  refused.
Applies to: Y-02

## D-054: Quotes and element show rules belong in the oracle, not the product
Source: the fourth review, I-6 and N-8. Typst's HTML export resolves smart quotes per element, and shows
`#show emph: strong` as `<strong>`. The app's renderer (typst.ts PDF and canvas) shows neither difference:
570 refused selections gave identical PDF text.
Decision:
- **(a) Product.** Delete the smart-quote refusal and the refusal of a command whose own element is the
  target of an element show rule. Both block common edits for no rendering reason. Add tests:
  - Bold on `team` in `team's`;
  - Bold on a word inside `"…"` and inside `'…'`;
  - Bold on `don` in `don't`;
  - italic in a document with `#show emph: strong`.
  All of these are accepted.
- **(b) Oracle: quotes.** Every text comparison normalises quote characters (`' ‘ ’ ‚ " “ ” „` to one
  single-quote and one double-quote form) before comparing.
- **(c) Oracle: element show rules.** When element show rules of the form `#show A: B` (both of strong,
  emph, underline, strike, highlight, super, sub, smallcaps) are in effect at the edit, which means before
  its line and in the same scope, the expected element in step 5 is mapped through them.
  - Map through the chain: `emph` with `#show emph: strong` expects `strong`.
  - Any other show rule on the command's element (a function, a `set` in the rule, a selector with `.where`)
    skips step 5's element-kind check for that case. The structure and text checks still run.
- **(d) Double-click metric.** The realistic report the reviewer wrote becomes a fixture:
  `apps/web/src/components/Editor/__fixtures__/realistic-report.typ`.
  - For every word, the selection is CodeMirror's `EditorState.wordAt` range, built with the editor's real
    extensions (no multiple selections). Bold, italic, underline and setTextColour each run on it.
  - The render fuzz test reports the refusal rate for each.
  - The test fails if any of those four refuses more than 8% of words.
  - Every accepted result must pass the oracle (steps 1 to 5).
Applies to: Y-01 (oracle), Y-02 (product)

## D-055: Partial parsing, with an equivalence guarantee (was D-050)
Supersedes: D-050.
Decision:
- **Slicing.** The validator parses only the affected region. That region is the top-level blocks overlapping
  the edit, plus one top-level block on each side, cut at top-level Parbreak boundaries of `before`.
  - A cut is valid only where the boundary is a Parbreak directly in the root Markup: not inside a content
    block, raw, equation or code.
  - If there are no valid cut points, parse the whole document.
  - A Parbreak before a comment is no cut point: an indented paragraph after the comment joins the list before it.
  - **Amended 2026-12-25: what a region can't show.** Typst pairs `[` with `]` across any number of paragraphs, and
    reads a `[` without its `]` as text, not as an error. So the whole document is parsed when it has a syntax error, or
    when the region, before or after the edit, has an unpaired `[` or `]` at its top level. Bold on a paragraph `a [`
    is such an edit: the `[` moves into the bold text, and the `]` it paired with becomes an error.
    `formatValidate.slice.test.ts` has a row for each of these rules.
  - Tried and too weak: parsing the whole document only when the region itself shows a syntax error (97 differences in
    568,500 random edits, each a lone `[` that pairs with a stray `]` beyond the region).
  - Checked against the whole-document check: 2,173,049 random edits and 248,696 edits the commands made in documents
    full of brackets, no difference. Before the amendment the same edits gave 981 and 1,149 differences; of these, 483
    and 944 let an edit through that breaks the document.
  - Cost: in a 550,000-character document a bold click takes about 260-350 ms instead of 35-50 ms when the document has a
    syntax error or an unpaired bracket stands next to the click.
- **Equivalence test.** A new test, `formatValidate.equivalence.test.ts`, runs every candidate the D-043 and
  render fuzz generators produce (at least 5,000) through the sliced and the whole-document validator. The
  two decisions must be identical.
- **Timing.**
  - Measure the time per click on a 550,000-character document (the realistic report repeated) for bold on
    one word, with and without slicing.
  - Report the median of 20 clicks.
  - The test asserts the sliced median is below 50 ms on CI hardware, or 25% of the whole-document time,
    whichever is larger.
- **Fallback.** If equivalence can't be reached, keep whole-document parsing, report why, and leave the timing
  as a follow-up.
Applies to: Y-03

## D-056: The timing bound applies to the validator
Clarifies D-055, from Y-03's question.
Facts: on a 550,000-character document, sliced validation gives identical decisions on 5,678 candidates
(2,963 of them sliced) and cuts the validator's time per click from about 218 ms to about 3 ms. A whole bold
click falls from about 299 ms to about 82 ms. The rest is `formatCommands`' own whole-document parse for its
command context, which is outside this change.
Decision:
- **What is asserted.** The timing test asserts the bound on the validator's time per click: the median,
  over 20 bold clicks, of the time spent inside `validateEdit`, below 50 ms or 25% of the whole-document
  validator time, whichever is larger.
- **What is printed.** Both whole-click medians are printed but not asserted.
- **Follow-up.** Removing the context parse (reusing the editor's syntax tree, or slicing the command
  context too) is a listed follow-up.
- **Default.** The sliced validator becomes the default.
Applies to: Y-03

## D-057: Unknown calls are inline; box and footnote content is its own scope (I-7)
From the round-5 review (I-7).
Facts:
- In round 4, any `#call` in markup whose callee was not on `INLINE_FUNCS` became an "x" block and closed the
  paragraph. In Typst most calls render inline: `#lorem(5)`, `#footnote[…]`, user functions such as
  `#let tag(x) = [(#x)]`, and method chains such as `#datetime(…).display()`. So "Normal text" on
  `= Introduc‸tion\n#lorem(12)` was accepted, although the heading text then joins the next paragraph.
- Y-02 (D-053(a)) visited a `#box[…]` holding blocks as a flattening container that shares the outer
  paragraph. So `= Ti‸tle\n#box[\n- a\n- b\n]` → Normal text was accepted and renders "• a / Title • b";
  round 4 refused it.
Decision:
- **(a) Block calls are an allowlist; every other call is inline.** A call in markup is an "x" block (and
  closes the paragraph) only when its callee is a known block-level function: `figure`, `table`, `grid`,
  `block`, `align`, `place`, `v`, `pagebreak`, `colbreak`, `columns`, `image`, `outline`, `bibliography`,
  plus `heading`, `par`, `parbreak`, `list`, `enum`, `terms`, `stack`, `pad`, `rect`, `square`, `circle`,
  `ellipse`, `line`, `polygon`, `path`, `curve`; or it is `raw`, `math.equation` or `quote` with
  `block: true`. Each entry is pinned by a known-answer test against the pinned compiler: `A #f(…) B`
  renders A and B in separate paragraphs. An entry the compiler disagrees with is dropped, and the test
  says why. Any other callee, including user functions, method chains and names the validator can't
  resolve, extends the current paragraph. The same test pins a sample of inline callees (`lorem`, `box`,
  `footnote`, `strong`, `h`, `text`, `link`, a user function, `datetime(…).display()`) as sharing A's
  paragraph.
- **(b) `#box[…]` and `#footnote[…]` are their own scope.** The call extends the outer paragraph over its
  whole span, from `#` to its end. Each content argument is visited as its own scope with a fresh paragraph
  state, so text outside the call never joins blocks inside it, and the outer paragraph stays open across
  the call, as it does in Typst.
- **(c) Other inline calls keep D-053(a).** A content argument holding blocks in any other inline call
  (`#strong[\n- a\n]`, `#tag[\n- a\n]`) is still visited as a flattening container: its blocks sit in the
  flow.
- **(d) Tests.** The nine I-7 scenarios from the review become unit tests, each refused. Round 4's box
  cases keep their round-4 results.
- **(e) Oracle first.** `genStructured` gains lines that start with `#lorem(5)`, `#footnote[A note.]`, a
  `#let` user function call, `#box[#rect(width: 2cm, height: 8pt)]`, `#box[\n- a\n]` and
  `#datetime(year: 2024, month: 1, day: 1).display()`, placed right after headings and list items and on
  the line before them. Before the fix a 5,000-case run must show accepted joins; after it, every invariant
  is 0.
- **Follow-ups, not this round.** Shadowed names (`#let figure = …`), show rules that turn an inline
  element into a block (`#show box: block`), and user functions that return blocks are treated by name.
  Treating a block as inline only refuses more, so these are listed rather than fixed.
Applies to: Z-01, Z-02
Amended after Z-02:
- `path` is off the block list. In Typst 0.15.1 it is the file-path type, and `A #path("i.svg") B`
  renders in one paragraph; the known-answer test pins it as inline.
- A block that only encloses a line command's target line, with every enclosed position in an inner block,
  is not a target. Without this, bullet off on `- a` inside `#box[\n- a\n]` was accepted.
- A box or footnote call counts towards the `/k` scope counter only when an argument holds blocks, which
  keeps the sliced and whole-document validators identical.
- Z-01's oracle changes: the footnote section is skipped, a footnote marker isn't a user "sup", and HTML
  export's "ignored" warning for shapes is allowed.

## D-058: typst.app's rules, unless ours is strictly better
From Adi (2026-12-17): "use the same rules as typst.app unless what we make can be strictly better".
Facts:
- typst.app's buttons never refuse. They wrap the selection in markup, or with a bare cursor the run of
  letters, commas and full stops around it, and leave mistakes to the preview (webapp-issues #324, #661,
  #821). In its Playground: bold across two paragraphs leaves two unclosed delimiters and a frozen preview;
  `*don*'t`; `_word_` + italic → `__word__`; bold on `x` in `$x + y$` → `$*x* + y$`; bold on `text here` in
  `*bold text* here` → `*bold *text* here*`; bold in नमस्ते splits a character; a cursor before `_e_` →
  `**` with the cursor inside; bullet on `= Title` → `- = Title`; bold inside backticks → literal stars.
- Our refusal breakdown at 4a89775 (5,000 fuzz cases): 2,390 refusals, 81% justified, 62 false, 390 the
  oracle can't judge. The largest avoidable class is selections across blocks (515 refusals, about 22%):
  one wrapper breaks them, but one wrapper per block is valid.
Decision. A refusal stays only where typst.app's edit would also be wrong and no correct edit exists.
Otherwise:
- **(a) Across blocks: one wrap per block.** An inline command on a selection that spans several
  paragraphs, list items or headings formats each block's selected text separately, in one transaction
  (one undo step). Each segment is trimmed of whitespace and block markers and goes through the
  single-block logic and validator. Blank lines and lines holding only code statements are skipped. If any
  other segment is refused, the whole command is refused with that reason. Toggle: if every segment is
  already formatted, all are unformatted; otherwise the unformatted ones are formatted.
- **(b) Line commands keep the line its own block.** When "Normal text" or bullet/number off would make the
  line's text join a neighbouring paragraph (the I-7 family), insert a paragraph break (blank line) on the
  joining side instead of refusing, then validate again.
- **(c) List or enumeration on a heading** prefixes the marker, as typst.app does: `- = Title`.
- **(d) Bold, italic and underline inside maths** use maths functions: `$bold(x) + y$`, `italic(x)`,
  `underline(x)`; pressing again removes them. Other commands keep their current behaviour in maths.
- **(e) A selection partly inside a wrapper of the same kind extends it:** bold on `text here` in
  `*bold text* here` gives `*bold text here*`.
- **(f) A partial selection inside a link (bare URL or `#link`), a reference (`@plan`) or inline raw snaps to
  the whole element**, then the command applies to it.
- **(g) A bare cursor that isn't inside a word** (between spaces, or touching markup such as `_e_`) gets an
  empty wrapper with the cursor inside, as typst.app does. This replaces Z-04's inner-word target; inside a
  word nothing changes (`don't`, नमस्ते, `_word_` unwrap stay ours).
- **(h) False refusals the breakdown found:** content in block functions (a figure caption) is treated as
  paragraphs (N-9), and bullet off on a sole list item inside a content block is accepted when the oracle
  shows it renders correctly (N-9/N-15).
- **Still refused, with a message (Adi, 2026-12-17: "Refuse, with message").** Words in code statements,
  label names, list number markers, the maths button on a multi-letter word, whitespace-only selections and
  a cursor on a blank line. typst.app edits these into compile errors or invisible changes, so a refusal
  that says why is strictly better.
- **(i) Refusals say why.** Today every refusal shows "Can't format this selection here." Each internal
  reason maps to a short plain message that says why and, where it can, what to do instead (for example
  code, a label, a list marker, a maths word, nothing selected). Unknown reasons keep the generic message.
- **Oracle.** The render fuzz judges each new behaviour by its intent (each block's text formatted; the
  converted line its own block; `x` bold in maths; the union formatted; the whole element formatted; an
  empty wrapper and no other change). Unit tests for every case above fail before the change.
Applies to: Q-01 … Q-08
Amended after integration (Q-08):
- **A link, reference or raw span counts as one word.** A bare cursor inside one is "inside a word", so (f)
  applies and the whole element is formatted; (g)'s empty wrapper would sit inside the URL and break the
  link.
- **An empty wrapper may show a space for now.** An empty wrapper inserted just before `#footnote` keeps
  the space that Typst otherwise removes before the footnote mark. It goes once text is typed into the
  wrapper, and typst.app's `**` does the same, so it isn't a regression. The oracle allows whitespace-only
  changes right next to an inserted empty wrapper, and nothing else.
- **Footnote text is judged.** Edits inside `#footnote[…]` are compared against the footnote's own text.
- **Follow-up, not this change:** across blocks, each segment gets a plain wrap or unwrap. (d) maths
  functions and (e) wrapper extension don't run per segment yet; such a selection is refused when a
  segment needs them.


## D-059: Review minors of PR #5, folded into the D-058 branch
From the independent review of `8bd6558..ac68c03` (no Critical or Important issues).
Decision:
- **(a) The comment button works.** `codemirror-lang-typst` has no `languageDataProp`, so
  `languageDataAt("commentTokens")` is empty and `toggleComment` does nothing. `typstLanguage()` provides
  comment tokens through `EditorState.languageData` (line `//`, block `/* */`). The comment edit is
  dispatched with `isolateHistory.of("full")`, so a click right after typing is its own undo step.
- **(b) The undo test's capture boundary is real.** `lib0/time` binds `Date.now` at load, so
  `vi.setSystemTime` doesn't move Yjs's clock. The boundary case sets
  `um.lastChange -= um.captureTimeout + 100` (or uses real timers), and the comment says so.
- **(c) `std.`-qualified names count.** `#std.box[…]` and `#std.footnote[…]` get D-057(b)'s own scope;
  `std.X` matches the block list as `X`. User wrappers such as `#let card(b) = box(stroke: 1pt, b)` are a
  known gap. Correction to D-057's follow-up note: treating a call as inline does not only refuse more.
  When a user function puts its content in a box, the validator flattens that content into the flow and
  can accept a join, e.g. "Title" joining "after." in `= Ti‸tle\n#card[\n- a\n- b\n] after.`
- **(d) More block-level built-ins.** `rotate`, `scale`, `move`, `skew`, `repeat`, `title`, `layout`,
  `place.flush` and `polygon.regular` join the block list, each pinned by a known-answer call against the
  compiler like the others; an entry the compiler disagrees with is dropped with a note.
- **(e) `owns` is linear.** The owned set is built once per span instead of per position. Bullet off with
  select-all over 6,000 items must be no slower than it was at round 4 (about 1.0 s), checked by a timing
  test with the same bound style as D-056.
- **(f) A cursor touching `*e*` gets an empty wrapper.** This is D-058(g) (typst.app's behaviour) for every
  command, not only `_…_`; Z-04's inner-word target is gone. A test pins `x ‸*e* y` with strike.
- **(g) Narrower oracle exemptions.** The "ignored during HTML export" warning is allowed only for the
  elements known to be dropped (shapes such as `rect`, and `underline` in MathML), and the footnote
  section is compared, not skipped. Any other ignored element fails.
Applies to: S-01, S-02, S-03

## Known limits (from the last review, 2026-12-17)
- The live preview doesn't draw text strokes (the invitation's outlines); the PDF and the thumbnail do.
- `templates/check-web.mjs` is not in CI: it downloads typst.ts's default fonts.
- Two cursors inside one word would apply a command twice. The editor doesn't allow several cursors today.
- The label scan is a regular expression: it offers labels inside strings and maths, and treats `https://` as a comment.
- A second refusal within 3 s isn't announced to screen readers.
- A word that contains ZWNJ or ZWJ is only partly formatted.
- Everything after a content block with a syntax error is refused, and container brackets count as text, so some
  refusals are false.
- Names decide what is a block (D-057): a shadowed name (`#let figure = …`), a user function that returns a block, or a
  show rule that turns an inline element into a block is judged wrongly. A skipped test pins the user-function case.
- A numbered list on an explicitly numbered item renumbers it. On a
  `/ Term:` line, headings and a selection that includes the `/` are refused.
- Raw and maths accept selections with quotes that then render differently; the render oracle can't see it.
- An empty wrapper just before a footnote shows a space until text is typed.
