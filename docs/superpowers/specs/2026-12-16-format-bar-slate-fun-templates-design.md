# Format bar, page frame, Slate theme and fun templates

Date: 2026-12-16. Status: draft for the owner's approval.

## Why

The owner wants the editor to feel more like typst.app: a formatting toolbar
above the code, and the grey outline around the preview page. They also want
more themes and more colourful, playful templates next to today's sober
accounting, legal and internal ones.

## Agreed scope (the owner's picks, 2026-12-16)

1. **Format bar** above the code, typst.app style.
2. **Page frame:** the preview sits in a rounded grey frame, and each page floats in it with a soft shadow.
   The owner asked for this in their own words. They did not pick the "preview bar", so zoom, Share and
   Download stay where they are today.
3. **One extra theme, Slate**, with a light and a dark version, next to today's Paper.
4. **Eight colourful templates** in a new "Personal" category:
   resume, certificate, event poster, birthday invitation, café menu, newsletter, slides and kids' maths worksheet.

## Out of scope

The following are left out:
- the preview bar (zoom, fit, Share, Download with a format menu);
- the left icon rail;
- the File/Edit/View/Help menu bar;
- the ↷ sync button. It needs click-to-jump, which the owner put on hold until there is a custom wasm build.

Also out of scope:
- any extra fonts;
- changes to the 15 existing templates;
- the Release 2 dialog redesign.

## Anti-goals

- Toolbar edits must never bypass CodeMirror. If they did, they would skip Yjs sync and undo.
- No template may need a Typst Universe package, a font we don't ship, or emoji.
- No colour pair in a theme may drop below WCAG AA (4.5:1 for text, 3:1 for control edges).
- Edits to `EditorLayout.tsx` and `PreviewPanel.tsx` stay class-level. Two other sessions' branches change
  those files (perf fixes, reconnect fix).

## Approaches considered

**Format bar placement.**
- *Chosen:* inside `EditorPanel`, which owns the CodeMirror view.
  - The bar gets the view directly, and `EditorPanel` stays memoised and isolated from compile updates.
  - Read-only editors simply don't render it.
- *Rejected:* in the top `Toolbar`.
  - The top bar would need the view passed up through `EditorLayout`.
  - That layout already re-renders on every compile result.

**Theme mechanism.**
- *Chosen:* a second attribute, `data-palette="paper|slate"` on `<html>`, next to the existing
  `data-theme="light|dark"`.
  - Mode and palette stay independent choices: Light/Dark/System × Paper/Slate.
  - Every component and the CodeMirror theme already read CSS variables, so nothing else changes.
- *Rejected:* folding the palette into `data-theme` ("slate-dark").
  - That would break every `[data-theme="dark"]` rule and the "system" resolution.

**Template styling.**
- *Chosen:* each new template is self-contained (its own `main.typ`, no `lib.typ`).
  - `lib.typ` is built for the LaTeX look (booktabs tables, New Computer Modern).
- *Rejected:* adding colour helpers to `lib.typ`.
  - That would force a sync into the 15 sober templates.
  - It would also collide with the placeholder-highlight change still waiting on `feat/templates-paper`.

## 1. Format bar

### Behaviour

Every button and shortcut runs a pure function: `EditorState` in, `TransactionSpec` (or `null`) out.
The function is dispatched on the view with:
- `userEvent: "input.format"`;
- `isolateHistory.of("full")`, so each click is exactly one undo step;
- `scrollIntoView: true`.

Because the edit goes through the view, the existing update listener sends it to Yjs like typed text. After a
click, focus returns to the editor. Buttons use `onMouseDown` + `preventDefault` so the editor keeps its
selection. All commands work per selection range (multiple cursors), via `state.changeByRange`.

| Control | Typst | Shortcut |
|---|---|---|
| Ag ▾ (text style menu) | Strikethrough `#strike[…]`, Highlight `#highlight[…]`, Superscript `#super[…]`, Subscript `#sub[…]`, Small caps `#smallcaps[…]`, Text colour `#text(fill: <c>)[…]` with six swatches: red, orange, green, blue, purple, gray (Typst's named colours) | none |
| B | `*…*` | Mod-B |
| I | `_…_` | Mod-I |
| U | `#underline[…]` | Mod-U |
| H ▾ | Normal text / Heading 1 / 2 / 3, set on every line the selection touches | Mod-Alt-0 / 1 / 2 / 3 |
| Bullet list | `- ` line prefix | none |
| Numbered list | `+ ` line prefix | none |
| Σ | inline math `$…$` | none |
| `<>` | raw: `` `…` `` on one line; a multi-line selection gets fenced with ```` ``` ```` lines | none |
| @ ▾ | a menu of the labels in the current file (`<name>`), plus "Insert @" | none |
| Comment | CodeMirror's `toggleComment` (`//`) | Mod-/ (already in the default keymap) |

Mod-I replaces CodeMirror's "select parent syntax", and Mod-U replaces "undo selection". The format keymap
runs at `Prec.high`.

**Wrapping rules** (`*`, `_`, `` ` ``, `$`, and the `#name[…]` functions):
1. **Non-empty selection.**
   - If the text just outside the selection is the opening and closing marker, remove them.
   - Otherwise, if the selection itself starts and ends with the markers, remove them.
   - Otherwise, wrap it. The selection then still covers the original text, inside the markers.
2. **Empty selection inside a word** (Unicode letters or digits): the word becomes the selection, and rule 1
   applies.
3. **Empty selection outside a word:** insert both markers and put the cursor between them.

**Text colour** wraps like a function. If the selection is already directly inside a `#text(fill: X)[…]`,
only the colour name is replaced; the calls never nest.

**Headings** replace any leading `=+ ` on each touched line with the chosen level ("Normal text" removes
it). Indentation is kept.

**Lists:**
- If every non-blank touched line already starts (after indentation) with the marker, the marker is removed.
- Otherwise each non-blank line gets the marker.
  - An existing `- `, `+ ` or `N. ` is replaced.
  - A line without one gets the marker inserted after its indentation.

**Labels** are found with `<([\p{L}\p{N}_][\p{L}\p{N}_\-.:]*)>` in the current file. They are unique, kept
in document order, and capped at 50. With no labels, the menu shows a hint: "No labels in this file yet.
Add one after a heading: `= Intro <intro>`".

### Look and placement

- **Placement:**
  - The bar sits on the ground colour above the code card, like typst.app.
  - Button groups are bordered surface "pills", separated by gaps: [Ag▾] [B I U] [H▾ • 1. Σ <> @▾] [Comment].
- **Accessibility:**
  - The bar is `role="toolbar" aria-label="Formatting"`, with a roving tabindex: one tab stop, and the
    arrow keys move between buttons.
  - Each button has an `aria-label` and a `title` that includes its shortcut.
  - Menus use the same disclosure pattern as the existing More menu (`useDisclosure`).
- **Size:**
  - The bar is 36 px tall, with 28 px buttons.
  - On touch screens (`pointer-coarse`) the buttons are 44 px.
  - The bar never wraps: it scrolls sideways on narrow screens.
- **Icons:** inline SVG like the rest of the app, with no icon library. Letters are used where typst.app uses
  letters (Ag, B, I, U, H, Σ, @).
- **Read-only editors** (shared read-only links, public templates for guests) have no bar.

## 2. Page frame and code card

- **Gutter:** the code pane and the preview pane each get an 8 px gutter on the ground colour.
- **Code card:** a rounded card (`rounded-card`, `bg-surface`, hairline border). The format bar sits above
  it, and the compiler output panel gets the same card treatment below it.
- **Preview frame:** the preview scroll area becomes a rounded `bg-well` frame with no border.
  - Pages stay white, with a soft shadow from a new token, `--shadow-page`, per palette and mode, plus the
    existing hairline ring.
  - The overlays (Error badge, zoom, page count) move inside the frame.
- **Resize handle:** the handle between code and preview becomes see-through in the gutter. It shows on
  hover, drag and keyboard focus.
- **Unchanged:** the file tree, the top toolbar and every zoom calculation. Zoom is measured from the scroll
  element, which stays the element that scrolls.

## 3. Slate theme

### Mechanism

- **Attribute:** `<html data-palette="paper|slate" data-theme="light|dark">`. Paper keeps today's tokens.
- **Selectors:** Slate overrides them with
  `[data-palette="slate"][data-theme="light"], [data-palette="slate"] [data-theme="light"]` and the same
  pair for dark, so the dev page's subtree switch still works.
- **Storage:** the choice is stored in `localStorage["palette"]`, defaulting to `"paper"`.
- **Code:** `lib/theme.ts` gets get/set/subscribe for the palette, alongside the mode.
- **Before first paint:** the inline script in `index.html` sets `data-palette`.
  - The `theme-color` meta uses the ground colour of the current palette and mode.
- **Picker:** a new `PaletteSwitch` radio group (Paper / Slate) appears everywhere `ThemeSwitch` does:
  the toolbar More menu, the public nav theme menu and Account settings.
  - Its group is labelled "Theme".
  - The existing Light/Dark/System group is relabelled "Mode".

### Slate colours

Final values (updated 2026-12-16): the design lead retuned the draft palette during the build. The table
below is what `tokens.css` holds, and `docs/superpowers/specs/2026-12-16-format-bar-frames-slate-ui-design.md` section 3 is the source.

| Token | Light | Dark |
|---|---|---|
| ground | #eef0f3 | #14181d |
| surface | #ffffff | #1b2025 |
| raised | #ffffff | #272c32 |
| well (preview frame) | #dfe3e8 | #22272d |
| ink | #1a1e24 | #e4e8ed |
| on-ink | #ffffff | #14181d |
| muted | #49515b | #a9b2be |
| subtle / syntax-comment | #59616c | #959fac |
| hairline | rgb(26 30 36 / .12) | rgb(228 232 237 / .14) |
| control | #7c848e | #6b7480 |
| accent | #076874 | #5ecad8 |
| danger | #b3241f | #f58c7f |
| success / syntax-string | #1b6c36 | #86d29b |
| warning | #845500 | #e9b860 |
| selection | #cde9ef | #224349 |
| syntax-keyword | #a92963 | #f193b7 |
| syntax-fn | #335ab4 | #8eb1f1 |
| diff-add / diff-remove | #e0f2e4 / #fbe6e4 | #193220 / #3f2221 |

`--shadow-page` exists in all four themes: a hairline ring, a contact shadow and a soft drop shadow.

**Measured** (WCAG ratio, lowest of ground, surface, raised and well):
- **Light:** ink 12.97, muted 6.23, subtle 4.86, accent 5.02, danger 5.10, success 5.02, warning 4.96,
  keyword 5.11, function 4.99.
- **Dark:** ink 11.43, muted 6.56, subtle 5.24, accent 7.31, danger 5.98, success 7.84, warning 7.69,
  keyword 6.43, function 6.50.
- **On the selection colour:**
  - **Light:** ink 13.14, string 5.08, function 5.05.
  - **Dark:** ink 8.67, string 5.95, function 4.93.
  - Comments in Slate dark are 3.98 on the selection. The editor already switches comments to ink when
    they're selected.
- **Controls:** 3.31 / 3.78 (light) and 3.76 / 3.46 (dark) on ground / surface.

`apps/web/src/styles/tokens.contrast.test.ts` parses `tokens.css` and checks these pairs for every palette
and mode.

**No gradients in templates:** the editor's live preview (the typst.ts canvas renderer) paints any gradient
fill black. PDF export and thumbnails are unaffected. Templates draw fades as stepped solid bands instead,
and `check.sh` rejects `gradient.`.

## 4. Fun templates

### Category and checks

- **Category:** a new one, `personal` (label "Personal"), last in tab order and with no caution note.
  It is added to:
  - the server's `TEMPLATE_CATEGORIES`;
  - the web `TemplateCategory` type and gallery list;
  - `check.sh`'s validation.
- **Fonts:** `template.json` may list `"fonts"`: family names from "Noto Sans", "Libertinus Serif",
  "New Computer Modern", "DejaVu Sans Mono".
  - `check.sh` then allows only those families' faces in the PDF, plus New Computer Modern Math if math is
    used. A missing glyph still shows up as a foreign font.
  - Without the field, the rule stays as it is today (New Computer Modern only).
  - The server ignores the field (zod strips unknown keys).
- **`lib.typ`:**
  - A template must carry an up-to-date `lib.typ` only if one of its `.typ` files imports it.
  - A template that doesn't import it must not have one.
  - `sync-lib.sh` copies only into templates that import it.
- **Browser check:** `templates/check-web.mjs` is new. It compiles each template with the same typst.ts web
  compiler wasm and the same fonts the editor's worker loads (typst.ts "text" assets plus
  `apps/web/public/fonts/typst`). It reports errors, warnings and page counts, and fails when a page count
  differs from the Typst CLI's.
- **Typst versions:** the templates are checked with Typst 0.14.2 (the version the Dockerfile pins for
  thumbnails) and the owner's local 0.15.1.

### Rules for every new template

- **Self-contained:**
  - It is one `main.typ` with no package imports and no images.
  - Decoration is drawn in Typst: shapes, `curve`, `polygon`, gradients, `rotate`, `place`.
  - Repeatable "randomness" uses a small fixed-seed generator.
- **Fonts:**
  - Families come only from the four above.
  - Weights are regular and bold only. Libertinus Semibold exists in the CLI but not in the browser.
  - Characters stay within Noto Sans's subset: Latin, Latin-1, Latin Extended-A, general punctuation, ₹ and
    ™.
  - No arrows, ✓, stars or emoji as glyphs; they are drawn instead.
- **Easy to fill in:** a comment header says what to fill in, followed by data blocks (`#let …`). The
  layout below only reads those values, the same way the accounting templates work.
- **Sample content:** all names, places and numbers are made up and plainly fictional, with `.example`
  domains and `+91 00000 00000`-style numbers. The tone is Indian but neutral.
- **Thumbnail:** page 1 must read well at 50 ppi (the thumbnail size). That means a big title, bold colour
  and few tiny details.
- **Character:** each template has its own palette and personality.

| Slug | Page | Pages | Idea |
|---|---|---|---|
| `resume` | A4 | 1 | Two columns: a coloured sidebar (photo-initials disc, contact, skills with drawn bars, languages) and a main column (summary, experience timeline with dots, education, projects). Teal and coral. |
| `certificate` | A4 landscape | 1 | Drawn double border with corner ornaments, a "Certificate of achievement" title, the recipient's name large, a seal drawn as a rosette, two signature lines. Navy and gold. |
| `event-poster` | A4 | 1 | Bold geometric composition (overlapping circles and stripes), a huge event title, a date/time/venue block, a call to action. Bright magenta, yellow and ink. |
| `birthday-invitation` | A5 | 1 | Confetti and balloons drawn in Typst (fixed seed), a playful heading ("You're invited!"), the name and age, a when/where block, RSVP details. Pastel gradient. |
| `cafe-menu` | A4 | 1–2 | Café name banner, sections (Coffee, Tea, Bites, Desserts) with dotted price leaders and prices in ₹, small "veg" markers drawn as shapes. Warm terracotta and cream. |
| `newsletter` | A4 | 2 | Masthead with issue number and date, a lead story, two columns, coloured section headers, a "this month" sidebar box, a footer. Green and blue. |
| `slides` | `presentation-16-9` | 6 | Title slide, agenda, two content slides, a big-number slide, a thank-you slide. Colour bar and slide numbers. A `slide` helper is defined in the file. No packages. |
| `kids-worksheet` | A4 | 1–2 | "Maths fun": a name and date line, addition and subtraction with big answer boxes, a counting exercise with drawn shapes, a colour-the-shape task, a star rating drawn as shapes. Primary colours, rounded. |

**Gallery cards:**
- The thumbnail box is A4 portrait and crops with `object-cover`.
- A landscape thumbnail (certificate, slides) is shown whole instead: centred on the well with the hairline
  edge.
- Portrait cards don't change.

## Verification

- **Web:** a test runner is added (vitest, the same as the server), with:
  - unit tests for the format commands, written from this spec before the code;
  - the contrast test.
  - CI runs both.
- **Checks that must pass:**
  - web type-check, build and lint;
  - server tests (the category change);
  - `templates/check.sh` with 0.14.2 and 0.15.1;
  - `templates/check-web.mjs`.
- **In the browser** (through Aside, the owner's browser tool): screenshots of:
  - the format bar;
  - Paper and Slate in light and dark with the page frame;
  - each new template in the gallery and the editor;
  - the phone layout with the bar.
- **On the dev server:** clicking each button applies the right markup, Ctrl+Z undoes it in one step, and
  a second browser session sees the edit (Yjs).

## Left to the builder

- Exact SVG icon drawings.
- The Slate `control` and diff colours, within the stated contrast rules.
- Each template's exact layout and copy, within its row above and the template rules.
- How `check-web.mjs` loads the wasm and fonts in Node.
