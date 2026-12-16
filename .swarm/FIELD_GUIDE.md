# Field guide (lessons for workers; keep under 60 lines)

- After SETUP, run `pnpm install` at the repo root: worktrees don't share node_modules (about 15 s, cached store).
- `typst` on PATH is 0.15.1. Typst 0.14.2 (what thumbnails use) is at
  /private/tmp/claude-501/s/362332880261/scratchpad/typst-0.14.2/typst-aarch64-apple-darwin/typst
- This is macOS: `sed -i ''`, BSD tools.
- Never touch apps/server/data. Server tests already use a temporary DATA_DIR.
- Never push, never open PRs, never merge other branches. Commit only on your leaf branch.
- Typst fonts both compilers have: New Computer Modern, NewCM Math, Libertinus Serif (regular/bold/italic), DejaVu Sans Mono, and the app's Noto Sans subset (Latin, Latin-1, Latin Ext-A, punctuation, ₹, ™).
- typst.ts web compiler runs in Node: format 1 = PDF; the wasm-bindgen "deprecated parameters" line is harmless.
