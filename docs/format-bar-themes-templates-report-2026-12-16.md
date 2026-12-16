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
- **Syntax context:** commands ignore code, math, raw text, labels, references and URLs. Wrapping inside
  `#set text(size: 12pt)` or a URL still produces odd markup. The fix is to consult the Lezer tree.
- **Multiple cursors:** the editor doesn't allow them today; the command code handles them, but two cursors
  in one word would double-apply.
- **Phone keyboards:** untested on real devices: soft-keyboard selection, IME composition, and the bar
  while the keyboard is open.
- **Raw fences:** `toggleRaw` can pair the closing fence of one block with the opening fence of the next.
- **Read-only:** read-only safety rests on the mount-time prop only.
- **Label false positives:** label scanning still uses a regex: labels inside strings and math are offered.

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
