# Field guide (planner-maintained, < 60 lines)
- Node: /Users/z/.nvm/versions/node/v23.8.0/bin; pnpm /opt/homebrew/bin; cargo ~/.cargo/bin.
- Heavy commands (cargo, build.sh, web builds) go through `bash $HEAVY …` (machine-wide lock; waits are normal).
- `cargo check` iteration: `bash $HEAVY bash -c 'cd $HOME/.cache/typst-editor/typst.ts-af2047e && CARGO_TARGET_DIR=$HOME/.cache/typst-editor/typst.ts-af2047e/target cargo check -p typst-ts-web-compiler --target wasm32-unknown-unknown --no-default-features --features web,misc 2>&1 | tail -40'`.
- `node --test <dir>/` fails on Node 23.8: list test files explicitly.
- typst-ide text hit box is [baseline − font size, baseline]; displayed values carry the span of the displaying expression.
- reflexo_typst::typst does not re-export layout/text/World; import from the `typst` crate.
- Under `import "@/test/dom"`, build events with `new window.Event(...)`; jsdom rejects Node globals.
- macOS BSD sed -i: use perl -pi -e.
- Check exit codes; never hide them behind a pipe.
