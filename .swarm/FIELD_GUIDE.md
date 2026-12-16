# Field guide (lessons for workers; planner-maintained, < 60 lines)
- Node: `export PATH=/Users/z/.nvm/versions/node/v23.8.0/bin:$HOME/.cargo/bin:/opt/homebrew/bin:$PATH`.
- Heavy commands (cargo, wasm-pack, build.sh, web builds) go through `bash .swarm/heavy.sh …`; it may wait minutes for another session's build. That is normal.
- typst.ts driver: the raw wasm `TypstCompiler` is `driver.compiler`; `init({ getWrapper, getModule })` loads a custom glue + wasm (getModule may return bytes).
- typst.ts `renderSvg` renders ALL pages (its `window` option is ignored); pages are `<g class="typst-page" transform="translate(0, Y)">`, stacked with no gap.
- Noto Sans draws one glyph per character; Libertinus (typst.ts default) uses ligatures (ffi = 1 glyph) and typst.ts emits no data-liga-len.
- The stock compiler's `get_ast` panics the wasm on a path the VFS can't read; never probe unknown paths.
