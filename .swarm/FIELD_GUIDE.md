# Field guide (lessons for workers; keep under 60 lines)

- After SETUP, run `pnpm install` at the repo root: worktrees don't share node_modules (about 15 s, cached store).
- `typst` on PATH is 0.15.1. Typst 0.14.2 (what thumbnails use) is at
  /private/tmp/claude-501/s/362332880261/scratchpad/typst-0.14.2/typst-aarch64-apple-darwin/typst
- This is macOS: `sed -i ''`, BSD tools.
- Never touch apps/server/data. Server tests already use a temporary DATA_DIR.
- Never push, never open PRs, never merge other branches. Commit only on your leaf branch.
- Typst fonts both compilers have: New Computer Modern, NewCM Math, Libertinus Serif (regular/bold/italic), DejaVu Sans Mono, and the app's Noto Sans subset (Latin, Latin-1, Latin Ext-A, punctuation, ₹, ™).
- typst.ts web compiler runs in Node: format 1 = PDF; the wasm-bindgen "deprecated parameters" line is harmless.
- `pnpm run build` takes 2+ minutes on this busy machine: give it a long timeout or run it in the background.
- The Bash tool's shell is zsh: a glob with no match is an error. Run acceptance commands that use globs as `bash -c '...'`.
- Server tests are timing-sensitive under load (rate-limit, templates-routes, ws-guest-limit); timeouts there are not caused by web or template leaves. Don't chase them; report them.
- The pnpm "Unsupported engine" warning (Node 23.8) is harmless.
- formatCommands.ts stub starts with a file-level eslint-disable; the implementer removes it.
- Run acceptance as `bash -c 'set -o pipefail; <command>'` so a pipe or `tail` cannot hide a failure.
- Always finish with the JSON report as your final message, even when everything passed; an empty or "pending" report forces the planner to redo your checks.
- Templates: use `curve`, not `path`; check every page at 100 ppi and page 1 at 50 ppi with both typst versions before you report.
- Rendering a template by hand: pass `--font-path apps/web/public/fonts/typst --ignore-system-fonts`, or Typst warns "unknown font family: noto sans".
