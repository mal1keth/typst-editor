# Format bar, page frame, Slate theme and Personal templates: report (2026-12-16)

The design is in `docs/superpowers/specs/2026-12-16-format-bar-slate-fun-templates-design.md`, approved by
the owner on 2026-12-16. Everything below is on branch `feat/format-bar-themes-templates`, cut from `origin/main` (Release 1).

## What was built

- **Format bar above the code** (`apps/web/src/components/Editor/FormatBar.tsx`, `formatKeymap.ts`,
  `formatCommands.ts`):
  - the buttons, as on typst.app: Ag text style (strike, highlight, superscript, subscript, small caps, six
    text colours), B, I, U, heading levels, bullet and numbered lists, math, code, @ reference (lists the
    file's labels) and comment;
  - selection-aware, with one undo step per click;
  - every edit goes through CodeMirror, so it syncs over Yjs like typing;
  - shortcuts: ⌘/Ctrl+B, I, U; ⌘/Ctrl+Alt+0 to 3 for headings; ⌘/Ctrl+/ for comments;
  - on touch screens it gets 44 px targets and one row that scrolls sideways;
  - read-only editors show no bar.
- **Page frame:**
  - the preview is a rounded grey frame, and pages float in it with a soft shadow;
  - the code and the compiler output are rounded cards on the ground colour, with 8 px gutters;
  - the resize handle is a see-through gutter with a small grip.
  - Edits to `EditorLayout.tsx` and `PreviewPanel.tsx` are class-level only.
- **Slate theme, light and dark**, next to Paper:
  - a "Theme" picker (Paper / Slate) sits above the existing switch, now labelled "Mode" (Light / Dark /
    System), in the toolbar More menu, the public nav and Account settings;
  - the choice is stored, applied before first paint, and sets the browser theme colour.
- **Eight Personal templates:** resume, certificate, event-poster, birthday-invitation, cafe-menu, newsletter,
  slides and kids-worksheet.
  - They are colourful and self-contained (no `lib.typ`, no packages, no images), with made-up sample content
    and one place to change the colours.
  - Landscape thumbnails (the certificate and the slides) now show whole in gallery cards.
- **Template tooling:**
  - the new `personal` category (server, web and checks);
  - an optional `"fonts"` list in `template.json`, enforced by `check.sh`;
  - `lib.typ` is required only where a template imports it;
  - a new `templates/check-web.mjs` compiles each template with the editor's own typst.ts compiler in Node
    and compares page counts with the Typst CLI;
  - `check.sh` now rejects gradients (see "Found along the way").
- **Web tests:** vitest in `apps/web`, wired into CI:
  - 96 format-command tests, written before the code;
  - 22 contrast tests that parse `tokens.css` and check WCAG AA pairs for every palette and mode.

## How it was checked

- **Final integration run:**
  - web: 118 tests, type-check, lint (0 errors) and build pass;
  - server: type-check and all 392 tests pass;
  - `check.sh` passes with Typst 0.14.2 (what thumbnails use) and 0.15.1;
  - `check-web.mjs`: all 23 templates compile in the browser compiler with the same page counts as both CLIs.
- **In the browser** (local dev server, through Aside), after each relevant merge:
  - **Format bar:**
    - Bold from the button and from ⌘B;
    - one undo per click;
    - ⌘⌥2 sets a level-2 heading;
    - Bold inside a Hindi word wraps the whole word.
  - **Menus:**
    - focus goes back to the editor or the button as designed;
    - Tab and Escape close them;
    - on a 375 px phone they stay inside the screen.
  - **Sync:** a toolbar edit made in one tab shows in a freshly opened second tab (it reached the server).
  - **Touch:** with touch emulation, the bar is 46 px tall.
- **Screenshots** (format bar and menus, Paper and Slate in light and dark, the phone layout, all eight
  templates in the app, CLI thumbnails) are in
  `~/Library/Application Support/Claude/side-session-notes/local_e35bba42-6c5e-4202-a4a4-8ec5ae7b495d/format-bar-themes-templates-shots/`.
- **Reviews:** independent reviewers read each wave three ways: against the spec, cold, and against the
  workers' evidence.
  - Their findings became fix leaves: tooling bugs, missing tests, unwrapping that broke markup, Devanagari
    words, menu focus and menu placement.
  - The wave-2 evidence review was skipped, because I re-ran those claims myself.

## Found along the way

- **The live preview paints gradients black.** The typst.ts canvas renderer does this for every gradient,
  in users' own documents too; PDF export and thumbnails are fine. The invitation's background is now drawn
  as stepped bands, and `check.sh` rejects `gradient.` in templates. This is worth a look upstream, or in
  the preview renderer, separately.
- **Text strokes don't show in the live preview either.** The invitation's white outlines around "KABIR" are
  missing there, though the PDF and thumbnail have them. The letters still read well.
- **Server timing tests are flaky under heavy load.** The rate-limit, templates-routes and ws-guest-limit
  tests time out under load on `main` too. They passed cleanly on a quiet machine.

## Not done or left open

- **Gallery intro text:** it still says "Business documents… for Indian businesses", which no longer covers
  the Personal tab.
- **`check-web.mjs` is not in CI.** It needs network access for typst.ts's default fonts.
- **Cross-tab sync:** theme and palette changes don't sync across tabs (same as before).
- **Contrast test selectors:** the contrast test matches selectors by exact text.
- **Reference menu:** when scanning for labels, it treats a line with `https://` as a comment.
- **Placeholder-highlight commit:** `a1e3ad6` (placeholder highlighting in `lib.typ`) is only on local
  `feat/templates-paper`, not on `main`.
- **Swarm files:** the decision log and the two design specs are in `docs/superpowers/specs/` (`2026-12-16-*-decisions.md`, `*-ui-design.md`, `*-art-direction.md`).
  The build plan, ledger and field guide were scratch and are not in the repo.

## After the PR review (2026-12-16)

An independent Opus review of PR #5 found one Important issue and eleven Minor ones. These are fixed on the
branch (decisions D-033 to D-036):
- **Underscores:** `_` inside a word counts as part of it, so Bold in `foo_bar` gives `*foo_bar*`.
- **Wrapping never breaks markup:** when markup would break or change meaning, the commands use
  `#strong[…]`/`#emph[…]` or do nothing.
- **Unwrap joins nothing:** unwrapping no longer merges neighbouring equations or `2**3`.
- **Reference menu:** picking a label after a typed `@` no longer gives `@@label`, and the empty-state hint
  suggests a figure label (with the heading-numbering note).
- **No empty edits:** "Normal text" on a plain line does nothing.
- **Sample names:** five names that resembled real organisations were renamed (D-035).
- **Compile tests:** a new test compiles every command's output with the real Typst compiler.

Left as follow-ups:
- **Syntax context:** commands still don't *choose* behaviour by context. The validator now refuses edits
  that would break code, URLs, labels or references, so the remaining gap is a usability one, not a
  correctness one.
- **Multiple cursors:** the editor doesn't allow them today; the command code handles them, but two cursors
  in one word would double-apply.
- **Phone keyboards:** untested on real devices: soft-keyboard selection, IME composition, and the bar
  while the keyboard is open.
- **Read-only:** read-only safety rests on the mount-time prop only.
- **Label false positives:** label scanning still uses a regex: labels inside strings and math are offered.

## Second re-review: validate before dispatch (2026-12-16)

The second Opus re-review found three more ways a button could break a document:
- **Comments:** `*` or `_` next to `/` opened a block comment.
- **Field access:** `#underline[x]` followed by `.yaml`, `(`, or `[` parsed as a field access or a call.
- **Colour:** the colour menu skipped the safety rules.

Rather than add more special cases, the format commands were redesigned (decisions D-038 to D-047).

**How a command now works:**
- It builds candidate edits:
  - toggling off first, when the selection is inside the command's own node in the syntax tree;
  - then the inline markup;
  - then the function form ending in `;`.
- It checks each candidate with Typst's own parser, the `typst-syntax` wasm that the editor already loads
  through `codemirror-lang-typst`. A candidate is rejected if any of these hold:
  - it adds a syntax error or a comment;
  - it doesn't produce exactly one wrapper node around the selection;
  - it changes the kind or context of any non-whitespace character outside the edit;
  - for maths, it creates a multi-letter identifier, which Typst would evaluate as a variable.
- It dispatches the first valid candidate, or refuses. A refusal shows "Can't format this selection here." in
  a polite live region under the bar, for buttons, menus and shortcuts alike.

**Fixed along the way:**
- Removing bold works next to `।`, `—`, `…`, `%` and `-`.
- Bold removes its own `#strong[…];` again.
- Multi-line heading and bullet selections are now done cleanly or refused.
- A selection that splits a Devanagari letter from its vowel sign is refused.
- Bold or Italic on an empty cursor inserts `#strong[]` / `#emph[]`, which compile without the "no text
  within stars" warning.

**A new fuzz test** (`formatCommands.fuzz.test.ts`, fixed seed, 2,500 cases):
- It generates short documents mixing prose, `/`, `.`, `_`, `*`, `$`, backticks, URLs, Devanagari, bullets,
  headings and existing `#strong[]`.
- It picks random selections and runs every command.
- Each edit must compile with typst.ts, leave every non-whitespace character outside the edit visible exactly
  as before, and, for formatting commands, keep the document's visible text.
- Before the redesign it failed 688 of 2,500 cases. Now it fails none: 1,287 edits, 32 no-ops and 1,181
  refusals.

**Trade-offs:**
- **Refusals:** the fuzz test's selections are deliberately awkward (half a link, part of a code call), so
  about half of its cases are refused. Ordinary word and phrase selections format as before.
- **A conservative check:** a second outside check, on the smallest changed span, refuses a few correct edits
  where the inserted closing text ends with the same character as the selection. One example: a selection
  ending in `;`.
- **Maths:** maths wraps only single-letter identifiers, so `$x$` and `$a + b$` work, but `$foo$` is refused.
- **No maths font offline:** with no maths font loaded offline, the maths cases in the compile and fuzz
  tests check everything except maths layout.

The branch also merges `origin/main` (the reconnect fix, PR #4) without conflicts.

## Third review: narrower scope and a rendered-output oracle (2026-12-17)

The third review found that the per-character check still let some structural changes through:
- triple-clicking a paragraph and pressing Bold merged it with the next one;
- a selection across two bullets re-nested them;
- wrapping a `#set` line cut its scope;
- Bold on a heading with a label detached the label.

It also found that the fuzz test couldn't see any of these.

**The scope is narrower now (D-048, D-052):**
- **Inline commands:** bold, italic, the wrappers, colour, maths, inline raw and reference work inside a
  single paragraph, list item or heading. A selection is trimmed of whitespace, moved past a leading `=`,
  `-`, `+` or `N.` marker, and shrunk off labels. If it still crosses a block, touches a
  `#set`/`#show`/`#let`/`#import`/`#include` line, or has a label in the middle, the command refuses.
  Triple-clicking a heading or bullet and pressing Bold wraps its content.
- **Line commands:** headings and lists change only each line's marker.
- **The validator** also checks that every block outside the edit keeps its kind, depth and level, at its
  mapped position.

**A new oracle,** `formatCommands.render.fuzz.test.ts` (D-049, D-051, D-052):
- It compiles the document before and after each edit with the Typst CLI's HTML export (Typst 0.15.1; CI
  installs it with a checksum) and compares the rendered blocks: paragraphs, list items with depth, headings
  with level, and their text.
- It also checks that the edit adds or removes exactly one formatting element holding the selected text, and
  that typst.ts compiles the result with no warnings.
- Its generator covers blank lines, nested and numbered lists, labelled headings, `#set`/`#show`/`#let`
  lines with visible show rules, references, URLs, raw text and maths.
- Before the fixes it caught every review class on the old code: 100 paragraph merges, 506 structure changes
  and 166 code-or-label breaks.
- Now none of its 5,000 cases fail.

**Refusal rates (all cases / plain prose):**

| Command | All cases | Plain prose |
|---|---|---|
| Bold | 50.4% | 10.3% |
| Italic | 50.7% | 11.0% |
| Underline | 52.5% | 15.9% |
| Strike | 43.1% | 6.7% |
| Highlight | 43.5% | 11.5% |
| Superscript | 46.9% | 10.1% |
| Subscript | 52.0% | 16.8% |
| Small caps | 44.2% | 8.3% |
| Colour | 51.9% | 13.3% |
| Code | 40.7% | 9.3% |
| Reference | 53.2% | 10.5% |
| Heading | 36.8% | 0% |
| List | 39.9% | 0% |
| Maths | 97.0% | 95.7% |

- On plain prose every inline command refuses less than the 35% limit. Line commands never refuse plain prose.
- Maths is exempt: it refuses multi-letter words by design.
- The "all cases" figures are high because the generator deliberately aims at awkward selections across
  markup.

**Still open:**
- **Validator parsing:** it still parses the whole document for each candidate (D-050, a follow-up).
- **Term lines:** `/ Term: …` stay refused.
- **Merged main:** the branch merges `origin/main` again (PR #6, the performance work). The only conflict
  was the web `test` script, which now runs both vitest and the new `node --test` render test.
- **PR #7 (the Yjs editor binding):** still open. When it merges, `main` gets merged here, and "one undo
  per click" is re-checked with `Y.UndoManager`.

## Fourth and fifth reviews (2026-12-17)

Fourth review (`8bd6558`):
- **I-5:** a content block that holds blocks (`#[…]` or a content argument) is a block container (D-053).
- **I-6 and N-8:** the quote and show-rule refusals are gone from the product. The oracle normalises smart
  quotes and follows `#show A: B` chains instead (D-054).
- **N-1:** the validator parses only the affected top-level blocks (D-055, D-056). Decisions are identical on
  5,678 candidates, and the validator's time per click on a 550,000-character document fell from about
  218 ms to 2.9 ms.
- `origin/main` (PRs #8 and #10) merged in.

Fifth review (`f735301`):
- **I-7 (D-057):** only known block-level functions close a paragraph. Every other call is inline, including
  `#lorem`, `#footnote`, user functions and method chains such as `#datetime(…).display()`. The content of
  `#box[…]` and `#footnote[…]` is its own scope, so text outside never joins the blocks inside.
  - A known-answer test against the compiler pins the block list (`formatValidate.blockfuncs.test.ts`).
    `path` was dropped: in Typst 0.15.1 it is the file-path type and renders inline.
  - The nine scenarios from the review are unit tests and all refuse. Each has a safe variant that is
    accepted.
  - One more rule was needed: a block that only encloses the target line, with everything inside it in an
    inner block, no longer counts as a target. Without it, bullet off on `- a` inside `#box[\n- a\n]` was
    accepted.
- **Oracle first:** the render fuzz now writes lines starting with `#lorem(5)`, `#footnote[…]`, a `#let`
  user function, `#box[#rect(…)]`, `#box[\n- a\n]` and `#datetime(…).display()` next to headings and list
  items. Before the fix, 106 of 5,000 cases failed (103 paragraph joins); after it, none. The oracle now
  skips the footnote section, doesn't read a footnote marker as superscript, and accepts HTML export's
  "ignored" warning for shapes.
- **Empty wrapper:** the new lines also found that bold or strike with the cursor touching `_e_` inserted
  an empty `#strong[]` or `#strike[]`. A cursor at the outer edge of emphasis now targets the word just
  inside, so `x ‸_e_ y` with bold gives `x _*e*_ y`. This covers every wrap command and has 34 unit tests.
- **Main merged:** PR #7 (Yjs binding), #9 (page cache), #11 (self-hosted wasm) and #13 (click-to-jump).
  - `EditorPanel` uses main's `editorExtensions()` and `bindEditor`. The format keymap is added at
    `Prec.high` in the panel when the editor is editable, and the toolbar dispatches through the bound view.
  - CodeMirror `history()` is not used; undo is `Y.UndoManager`.
  - `PreviewPanel` keeps click-to-jump and this branch's frame.
- **One click, one undo step:** `formatUndo.test.ts` builds a bound editor the way the app does and runs
  ten cases: bold on a selection (two insert points), bold on a cursor, unbold, italic, colour, heading,
  list over three lines, maths, reference and ⌘B. Each runs twice, with and without a pause after typing.
  - It checks that the edit reaches `Y.Text`, that the undo stack grows by one, that one undo restores the
    document as it was before the click, and that redo brings the click back.
  - The commands already tag each dispatch `isolateHistory: "full"`, which the binding turns into
    `stopCapturing()`. Removing that tag, or splitting a click into two transactions, fails the test.
  - The toolbar and the keymap now share `applyFormat` (`formatRun.ts`), so the test runs the click path.

**Checks**

After the fifth-review fixes and the merge of `origin/main` (PRs #7, #9, #11, #13), at `f735301`:
- **Web:**
  - 625/625 tests in 18 files, plus 19/19 `node --test`;
  - render fuzz: 0 of 5,000 fail at the default seed (I-1, I-2, I-3 and I-5 all 0);
  - sliced and whole validators: 0 differences on 5,666 candidates; validator 2.7 ms per click on a
    550,000-character document (230 ms whole), a whole bold click 84 ms;
  - refusal rate 47.8% over all cases, 11.8% on plain prose, 6.7% for double-clicked words on the realistic
    report; heading and list commands never refuse plain prose;
  - type-check passes; lint passes with 0 errors and the 2 react-hooks warnings that were already there;
    build passes.
- **Server:** type-check passes; 526/526 tests.
- **Templates:** `check.sh` passes on Typst 0.15.1; Typst 0.14.2 isn't installed on this machine, and no
  template has changed since `8bd6558`, where it passed; `check-web.mjs` reports all 23 templates ok.
- **Wasm (PR #10):** build-guards and pin tests 19/19; `smoke.mjs` OK.
- **Second fuzz seed (20261218):** 2 of 5,000 fail; both are listed under follow-ups.
- **Not re-checked by hand** in the browser after this merge; the undo and Yjs behaviour is covered by
  `formatUndo.test.ts`.

After the fourth-review fixes, at `8bd6558`:
- **Web:** 397/397 tests in 7 files, plus 4/4 `node --test`; render fuzz 0 of 5,000; type-check, lint
  (0 errors) and build pass.
- **Server:** 491/491 tests.
- **Templates:** `check.sh` passes on 0.15.1 and 0.14.2; `check-web.mjs` reports all 23 ok.

**Follow-ups** (the Minors still open after the fifth review, and edge cases):
- N-2: a second refusal within 3 s isn't announced to screen readers.
- N-3: unwrap doesn't check the structure inside the wrapper.
- N-4: a word containing ZWNJ or ZWJ is only partly formatted.
- N-5: the compile test still drops layout errors in documents that contain an equation.
- N-6 (M-9): the `aria-describedby` hint covers only the first sentence.
- N-7: a selection across two blocks refuses every inline command (by design, D-048(a)).
- N-9, the rest: content inside block functions (`#figure[…]`, `#align[…]`) is still opaque.
- N-10: numbered list on an explicitly numbered item renumbers it.
- N-11: triple-click or Shift+End on a `/ Term:` line refuses.
- N-12: regex show rules aren't protected.
- N-13: remaining gaps in the render oracle and test setup.
- N-14: toggleRaw and maths accept quote selections that change the rendered quotes; the oracle can't see it.
- N-15: container keys are ordinals and content-block brackets count as text, so some refusals are false.
- N-16: D-053(b) refuses everything after any content block that holds a syntax error.
- N-17: `#set par` and `#set align` inside an inline-only `#[…]` start paragraphs in Typst; the model keeps one.
- D-057: shadowed names (`#let figure = …`), show rules that turn an inline element into a block, and user
  functions that return blocks are judged by name.
- D-056: drop `formatCommands`' own whole-document parse for its command context.
- Fuzz seed 20261218: heading on a line holding only `#footnote[…]` (the oracle's numbering strip expects a
  space after the number), and raw on a list item inside `#box[…]` (fails before this round too).

## typst.app's rules (D-058, 2026-12-17)

Adi's rule: use the same rules as typst.app unless ours is strictly better. typst.app's buttons never
refuse; they wrap the selection and leave mistakes to the preview (webapp-issues #324, #661, #821, and a
Playground check of eleven cases). A refusal breakdown at `4a89775` found 2,390 refusals in 5,000 fuzz
cases: 81% justified, 62 false, and about 22% of all refusals were selections across blocks.

What changed (branch `feat/toolbar-typst-app-rules`, stacked on PR #5):
- **Across blocks:** each paragraph, item or heading gets its own wrap, in one undo step (Q-02).
- **Line commands:** "Normal text" and bullet off add a blank line instead of letting the text join the
  next paragraph; a list on a heading gives `- = Title`, as typst.app does (Q-03).
- **Maths:** bold, italic and underline use `bold(x)`, `italic(x)`, `underline(x)` (Q-04).
- **Wrappers:** a selection partly inside a same-kind wrapper extends it (Q-04).
- **Links, references, raw:** a partial selection or a cursor inside one formats the whole element (Q-04,
  Q-08).
- **Bare cursor outside a word:** an empty wrapper with the cursor inside, as typst.app does. This
  replaces Z-04's inner-word target (Q-04).
- **Block-function content:** figure captions and similar content are paragraphs; bullet off on a sole
  item inside a content block works (Q-05).
- **References:** "Insert reference" refuses inside maths, raw text and code strings (Q-07).
- **Refusals say why:** each reason maps to a plain message, e.g. "That's code, not text, so it can't be
  formatted." Where no correct edit exists, the button refuses with that message; Adi chose this (Q-06).
- **Oracle:** the render fuzz judges each new behaviour by intent, with a self-check of must-pass and
  must-fail outputs (Q-01, Q-08).

Results at `7f0715a` (same generator before and after):
- Render fuzz: 0 of 5,000 fail in every class.
- Refusal rate: 51.1% → 39.8% over all cases. Plain prose 12.2%, or 6.8% leaving out selections that
  split a character (the browser can't make those). Double-clicked words: 6.7% → 3.5%.
- Line commands: setHeading 44.8% → 40.1%, toggleList 56.8% → 16.1%; both 0% on plain prose.
- Web: 849/849 tests in 26 files, plus 19/19 `node --test`; type-check and lint clean.
- See the D-059 section below for the final checks at `9043fcf`.

Still refused, with a message: words in code statements, label names, list number markers, the maths
button on a multi-letter word, whitespace-only selections and a cursor on a blank line.

Follow-ups: maths functions and wrapper extension inside a cross-block segment; an empty wrapper just
before a footnote shows a space until text is typed.

## PR #5 review minors (D-059, 2026-12-17)

The independent review of PR #5 found no Critical or Important issues. Its minors are fixed on this branch,
after merging `main` (PR #5 and PR #18):
- **Comment button:** it did nothing, because the Typst grammar declares no comment tokens.
  `typstLanguage()` now provides `//` and `/* */`, and the button and ⌘/ are each one undo step (S-01).
- **Undo test:** the "capture boundary" half used `vi.setSystemTime`, which doesn't move Yjs's clock. It now
  rewinds `lastChange`, and a new test proves the boundary separates two edits (S-01).
- **`std.`-qualified names:** `#std.box[…]` and `#std.footnote[…]` get their own scope, and `std.X` matches the
  block list. User wrappers such as `#let card(b) = box(…)` are a known gap, pinned by a skipped test; D-057's
  note that inline "only refuses more" is corrected (S-02).
- **More block built-ins:** `rotate`, `scale`, `move`, `skew`, `repeat`, `title`, `layout`, `place.flush` and
  `polygon.regular`, each confirmed by the compiler (S-02).
- **Speed:** bullet off with select-all over 6,000 items takes about 0.35 s (it was 1.4–2.2 s). The cost was a
  per-line tree walk, now cached (S-02).
- **Empty wrapper next to `*e*`:** pinned by tests for strike, underline, colour and bold; this is D-058(g),
  typst.app's behaviour (S-03).
- **Oracle:** the "ignored during export" exemption covers only `rect` (HTML) and `underline` (MathML), and the
  footnote section is always compared (S-03).

Checks at `9043fcf`:
- Web: 876 tests pass (1 skipped: the known gap) in 27 files, plus 19/19 `node --test`; render fuzz 0 of
  5,000 in every class; refusal rate 39.8% overall, 12.2% plain prose (6.8% without character-splitting
  selections), 3.5% for double-clicked words; type-check and build pass; lint 0 errors.
- Server: 526/526. Templates: `check.sh` and `check-web.mjs` (23) pass. Wasm: 19/19, smoke OK.

## How the work was done

The run used planner-worker-swarm:
- **Opus** planned, recorded 32 decisions, reviewed and verified.
- **Fable** made the aesthetic calls:
  - the look of the eight templates (`docs/superpowers/specs/2026-12-16-personal-templates-art-direction.md`);
  - the format bar, frames and Slate palette (`docs/superpowers/specs/2026-12-16-format-bar-frames-slate-ui-design.md`).
- **Sonnet workers** wrote the code (Haiku for two one-line leaves).
- **Numbers:** 27 leaves in 28 attempts.
  - One leaf was re-run after its question was answered; one design decision was corrected along the way.
  - Logged worker usage is about 0.94 M tokens, 92% of it on Sonnet. A few leaves were logged without token counts.
