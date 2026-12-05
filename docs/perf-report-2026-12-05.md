# Performance on big documents — benchmark report, 2026-12-05

This report measures how typst-editor behaves on documents from 1 to ~1,000 pages, and where the time goes. It is meant to help decide between more browser-side preview work (Phase 4) and a native, server-side compile service. Nothing in the product was changed or fixed for this report; the only app change is a set of opt-in performance marks (commit 02cb5ea, off unless `localStorage["typst-perf"]="1"` or `?perf=1`).

Full per-fixture tables are in [perf-report-2026-12-05/raw-summary.md](perf-report-2026-12-05/raw-summary.md). To rerun everything: `pnpm bench` (see [Rerunning](#rerunning)).

## Summary

**Top 3 bottlenecks**

1. **Every preview draw decodes the whole document.** The preview calls typst.ts `renderCanvas({artifactContent})` once per page, and each call builds a new render session from the full compiled artifact. That decode grows with the document: 2 ms at 10 pages, 18 ms at 100, 49 ms at 300, 173 ms at 1,028. Drawing 3 pages this way takes **474 ms at 1,028 pages, against 28 ms** for the same 3 pages from one shared session. As a result scrolling drops to about 7 frames/s at 300 pages (pages blank 82 % of the time they are on screen) and about 2 frames/s at 1,000 pages (99 % blank; 623 of 828 pages passed were never drawn). Each edit at 1,000 pages also spends 490 ms drawing and 274 ms in a second full decode for page sizes.
2. **Compiling in WebAssembly is slow and stops working at ~1,000 pages.** The first compile is 65 % of the time to first page at 100 pages and 91 % at 1,000 (17.3 s of 19.1 s). The recompile after one keystroke takes 202 ms at 100 pages, 603 ms at 300 and 2.8 s at 1,000. The WASM compiler is 1.5–2.2× slower than the native Typst 0.14.2 CLI on the same input (first compile at 1,028 pages: 17.3 s in WASM, 8.6 s native). At ~1,000 pages it fails: the 1,042-page table document never compiles (WASM trap `unreachable`, 4 of 4 runs), and the 1,013-page multi-file project's compiler panics after about 8 keystrokes, after which nothing compiles until a reload. The tab's renderer process reaches 2.2–2.4 GB at 1,000 pages.
3. **A fixed ~310 ms wait on every edit, and ~230 ms on every load.** A keystroke waits ~258 ms (the 250 ms debounce) before compiling starts, plus ~51 ms of typing wait. For documents up to ~10 pages, which covers all the templates, that is 85 % of the 340–365 ms from keystroke to updated preview; compiling and drawing take only 25–50 ms. At 100 pages it is still half (260 of 525 ms). The first compile on load waits for the same debounce.

**Also notable:** Yjs sends the whole document state, as a JSON array of numbers, on every keystroke: 1.3 MB and 18 ms of main-thread time at 100 pages, 13.2 MB and 161 ms at 1,028 pages. Above 8 MiB per message the server closes the socket (code 1009) by design, so live collaboration should stop at roughly 600+ pages of prose. That last point is inferred from the code and the measured message size; the benchmark did not record the socket closing.

**What this means for the decision.** The three biggest wins up to ~300 pages are browser-side and cheap: one shared render session, a shorter adaptive debounce, and incremental Yjs updates. Together they should bring edit latency from ~360 to ~100 ms on small documents and from 525 to ~300 ms at 100 pages, and should remove most blank pages while scrolling at every size (estimates; see [Ranked fixes](#ranked-fixes)). A native compile service would cut only the compile part, by about half (e.g. 2.8 s → 1.2–1.5 s per edit at 1,000 pages), and needs a way to ship 9–89 MB of compiled output to the browser. It is the answer for documents of ~1,000 pages, which the browser cannot compile reliably, not for the common case. Suggested order: Phase 4 browser fixes, rerun `pnpm bench`, then decide on a server compile path for documents above ~500 pages.

## Setup and caveats

- **Machine:** Apple M1 Pro (8 cores, 16 GB), darwin 25.2.0, Node 23.8.0. Chrome 158.0.8127.38 headless via playwright-core 1.65.2, viewport 1440×900 at 2× device scale.
- **App:** production build (`vite build`) served by the real server with a temporary data folder. Compile mode set to live. Instrumentation on (`?perf=1`).
- **Fixtures:** generated (not committed) by `bench/fixtures/generate.mjs`: prose, maths, tables, images (5 files, 6–9 MB) and a multi-file project (4 to 221 `#include`d files), each at ~10/100/300/1,000 pages, plus the three templates. Page counts match the Typst CLI.
- **Runs:** 101 browser runs over 23 fixtures in 3 h 46 min: 5 runs per fixture up to 100 pages, 3 at 300, 2 at 1,000; scroll ran on 2 runs at 300 pages and 1 at 1,000. Figures are medians (p50) and 95th percentiles (p95) over runs, or over all keystrokes/pages pooled.
- **Warm vs cold:** the main runs share one on-disk Chrome profile filled by a warm-up load, so the compiler WASM (9.1 MB download, 28 MB decoded), renderer WASM and fonts came from the HTTP cache in every main run that drew a page (88 of 88). First visits ("cold") used a fresh profile and the real CDN (jsDelivr).
- **Memory pressure:** the machine had 31–70 % free memory and swap in use. The first run of three of the four 1,000-page fixtures that loaded swapped heavily (87,000–142,000 page-outs). Load averages were 1.4–13.5 during main runs (32.7 during one cold run). Medians at 1,000 pages rest on 2 runs.
- **Cold runs are thin:** 9 attempted, 5 usable. Two were lost to the Mac sleeping (~4 min) despite `caffeinate`; two others showed no first page within 5 minutes and recorded no cause. The very first load of the session (the warm-up, on an empty profile) took 49 s. Treat cold numbers as one network on one evening.
- **Headless Chrome:** drawing costs may differ in a headed window with GPU compositing. Times are for an M1 Pro; slower laptops will scale up.
- **Native baseline:** the harness's native step crashed at the 1,000-page maths fixture (the `--timings` trace was over V8's 512 MB string limit), so maths, prose and tables at 1,000 pages and the three templates were timed by hand, 3 runs each, with the same binary and fonts. The harness is fixed in the same commit as this report: it now scans the trace in chunks, times wall separately without `--timings` (the old wall included writing the trace: 12.7 s against 3.4 s compile at 296 table pages), and records a failing fixture without losing the others. A native-only rerun of math-1000 now completes (compile 5.1 s, compile-only 5.0 s).

## Load: time to first drawn page

Warm cache, p50, milliseconds; the first compile in brackets.

| kind | ~10 pages | ~100 pages | ~300 pages | ~1,000 pages |
|---|---:|---:|---:|---:|
| prose | 679 (101) | 1,849 (1,205) | 5,069 (4,224) | 19,083 (17,281) |
| maths | 652 (73) | 1,420 (787) | 3,379 (2,505) | 12,734 (10,602) |
| tables | 689 (126) | 2,402 (1,783) | 5,904 (4,948) | never (WASM trap) |
| images | 799 (81) | 1,856 (1,118) | 4,904 (3,963) | 17,011 (15,177) |
| multi-file | 631 (69) | 1,719 (1,107) | 4,486 (3,714) | 17,585 (16,138) |
| templates (1–5 pages) | 594–639 (26–72) | | | |

Where the time goes (prose, warm, p50 ms; phases in critical-path order, summing to the first-page time):

| phase | 10 pages | 100 | 300 | 1,028 |
|---|---:|---:|---:|---:|
| app boot (navigation to project load) | 86 | 88 | 88 | 98 |
| project + main file fetch | 24 | 16 | 29 | 41 |
| wait until compile starts (250 ms debounce) | 229 | 236 | 224 | 327 |
| worker start | 6 | 6 | 29 | 168 |
| compiler init (WASM instantiate, from cache) | 180 | 180 | 181 | 185 |
| fonts + files + file system | 15 | 16 | 21 | 42 |
| **first compile** | **101** | **1,205** | **4,224** | **17,281** |
| renderer init | 11 | 11 | 13 | 27 |
| page sizes (full artifact decode, main thread) | 2 | 21 | 67 | 236 |
| draw first page | 22 | 63 | 163 | 637 |
| other (transfer, commit, frame wait) | 3 | 6 | 28 | 42 |
| **first page** | **679** | **1,849** | **5,069** | **19,083** |

![Load breakdown](perf-report-2026-12-05/load-breakdown.svg)

- Up to ~10 pages, fixed costs dominate: debounce 229 ms, compiler init 180 ms and app boot 86 ms are 73 % of 679 ms. The compiler only starts initialising after the debounce, so these run one after another.
- From 100 pages on, compiling dominates (65 % at 100 pages, 83 % at 300, 91 % at 1,000).
- The compiled artifact is ~87 KB per page of prose (89 MB at 1,028 pages). Moving it from the worker costs ≤ 4 ms (transferred, not copied), but decoding it on the main thread does not: 236 ms for page sizes plus a full decode inside every page draw.

**Cold cache (first visit, real CDN):**

| fixture | usable runs | first page cold, p50 | warm p50 | compiler WASM download | from the CDN |
|---|---:|---:|---:|---:|---:|
| employee-handbook template | 2 of 3 | 3,443 | 639 | 2,721 | 13.4 MB |
| prose, 100 pages | 2 of 3 | 7,269 | 1,849 | 2,612 | 13.4 MB |
| prose, 1,028 pages | 1 of 3 | 22,418 | 19,083 | 2,490 | 13.4 MB |

A first visit adds 2.8–5.4 s, of which ~2.6 s is the compiler WASM download. The app's 60 s compile timeout includes that download, so a slow connection turns into a compile error.

## Edit: keystroke to updated preview

One keystroke on line 20 ("start", preview at the top) or near the end ("end", preview scrolled there). Latency runs from the keydown event to the active page being drawn from the new compile. Pooled over all keystrokes; prose shown, other kinds below.

| prose | start p50 / p95 | end p50 | key → compile start | typing wait | worker compile | page sizes decode | draw | key event p95 | Yjs per keystroke |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 pages | 362 / 373 | 388 | 258 | 51 | 35 | 3 | 12 | 24 | 113 KB, 2 ms |
| 100 | 525 / 554 | 572 | 260 | 0 | 202 | 17 | 42 | 24 | 1.3 MB, 18 ms |
| 307 | 1,052 / 1,181 | 1,224 | 264 | 0 | 603 | 53 | 127 | 40 | 4.0 MB, 50 ms |
| 1,028 | 3,946 / 4,223 | 4,687 | 289 | 0 | 2,847 | 274 | 490 | 71 | 13.2 MB, 161 ms |

Start-line p50 for the other kinds (ms):

| kind | ~10 | ~100 | ~300 | ~1,000 |
|---|---:|---:|---:|---:|
| maths | 362 | 532 | 1,067 | 3,572 |
| tables | 365 | 645 | 1,433 | — (does not compile) |
| images | 361 | 497 | 1,003 | 3,427 |
| multi-file | 355 | 491 | 1,032 | 3,480, then the compiler panics |
| templates | 338–351 | | | |

![Edit latency vs pages](perf-report-2026-12-05/edit-latency-vs-pages.svg)

- The fixed wait (debounce + typing wait, ~310 ms) is most of the latency up to ~10 pages. Above ~100 pages the compile takes over.
- Typst already compiles incrementally (one keystroke at 1,028 pages: 2.8 s against 17.3 s for the first compile), and the worker keeps the compiler warm. But even Typst's incremental compile grows with document length, natively too (see [Native vs WASM](#native-vs-wasm)), so "compile only what changed" has no large editor-side win left beyond what Typst does.
- A burst of typing ("lorem ipsum " at 120 ms per key) produces exactly one compile and one preview update, with no stale compiles, so the debounce does its job; it is just long.
- After each compile, the main thread does two full decodes' worth of work (page sizes, then the draw). At 1,028 pages that is 764 ms, and the longest main-thread block during a typing burst is 567 ms (key event p95 71 ms, against 24 ms up to 100 pages).

## Scroll

Real mouse-wheel input over the preview at a target of 3,000 px/s, top to bottom. "Blank" is how long a page sits in the viewport without a drawn canvas.

| fixture | frame time p50 / p95 | dropped frames | wheel acknowledged p50 | blank per page p50 | blank share | never drawn / passed | jump to a page p50 |
|---|---:|---:|---:|---:|---:|---:|---:|
| prose, 10 pages | 17 / 17 | 9 | 34 | 0 | 0 % | 0 / 50 | 53 |
| prose, 100 | 17 / 50 | 610 | 34 | 0 | 0 % | 0 / 500 | 124 |
| tables, 296 | 83 / 100 | 3,797 | 187 | 185 | 35 % | 0 / 591 | 213 |
| prose, 307 | 133 / 150 | 4,405 | 276 | 418 | 82 % | 225 / 614 | 300 |
| maths, 1,024 | 383 / 417 | 19,058 | 784 | 785 | 99 % | 620 / 823 | 813 |
| prose, 1,028 | 483 / 500 | 23,439 | 960 | 961 | 99 % | 623 / 828 | 991 |

![Blank time while scrolling vs pages](perf-report-2026-12-05/scroll-blank-vs-pages.svg)

- Up to 100 pages scrolling is mostly smooth (frame p95 50 ms, no blank pages).
- From ~300 pages, each scroll step redraws pages and each draw decodes the whole artifact (see the probe below), so the frame rate falls to 7–12 frames/s at 300 pages and ~2 at 1,000, and most pages are blank while passing by. At 1,000 pages the wheel could not even reach the target speed (2,070–2,516 px/s).
- The preview's `wheel` listener is not passive, so every wheel event waits for the main thread: 34 ms (two frames) even at 10 pages, and up to ~1 s at 1,000 pages.
- Pages that leave the viewport are cleared, so scrolling back or jumping redraws from scratch: 124 ms at 100 pages, 300 ms at 300, ~1 s at 1,000.

**Probe: decode vs draw** (direct calls to the renderer in the page; p50 ms):

| fixture | decode (create + free a session) | draw 3 pages, one session per page (as the preview does) | draw 3 pages from one shared session |
|---|---:|---:|---:|
| prose, 10 pages | 1.9 | 11 | 7 |
| prose, 100 | 18 | 63 | 26 |
| prose, 307 | 49 | 153 | 26 |
| prose, 1,028 | 173 | 474 | 28 |
| tables, 296 | 38 | 113 | 27 |
| multi-file, 1,013 | 162 | 440 | 30 |

Drawing from a shared session costs about the same (~26–30 ms for 3 pages) whatever the document length; per-page sessions grow linearly with it.

## Zoom

Zoom buttons (3 in, 3 out, 1 s apart): the click is handled in 16–24 ms (p50; max 72 ms), and the pages are never redrawn (0 of 30 clicks per fixture). Zoom is a CSS scale of the existing canvases, so it is fast at every size. Zoomed-in pages are scaled bitmaps, which may look soft; that was not checked visually.

## Memory

Median at load and at the end of a run. The renderer process's resident memory (RSS) includes WebAssembly memory of the page and the compiler worker; the JS heaps do not.

| fixture | compiled artifact | renderer RSS at load | page JS heap | worker JS heap | renderer RSS at end |
|---|---:|---:|---:|---:|---:|
| prose, 10 pages | 0.9 MB | 327 MB | 7.8 MB | 1.4 MB | 302 MB |
| prose, 100 | 9.0 MB | 564 MB | 10.5 MB | 1.7 MB | 279 MB |
| tables, 296 | 11.5 MB | 1,699 MB | 67 MB | 2.7 MB | 352 MB |
| prose, 307 | 27.2 MB | 984 MB | 19.6 MB | 2.4 MB | 428 MB |
| maths, 1,024 | 55.3 MB | 2,178 MB | 134 MB | 6.1 MB | 410 MB |
| prose, 1,028 | 89.0 MB | 2,387 MB | 53.4 MB | 8.6 MB | 787 MB |

A 1,000-page document peaks at 2.2–2.4 GB for the tab, falling to 0.4–1.2 GB once the first compile's garbage is collected. On this 16 GB machine under load, that peak pushed the system into heavy swapping. Tables are the most memory-hungry per page (1.7 GB at 296 pages), which fits tables-1000 being the fixture that fails at load.

## Failures at ~1,000 pages

- **tables-1000 (1,042 pages) never compiles in the browser.** The first compile ends in a WebAssembly trap (`unreachable`) within ~20 s of opening, in 4 of 4 runs (2 runs + 2 reruns). The native CLI compiles the same file in 19.2 s (p50 of 3; tables grow faster than linearly natively too: 3.1 s at 296 pages). The cause was not isolated; running out of the 4 GB WASM address space is the likely candidate given the memory figures above.
- **include-1000 (1,013 pages, 221 files) breaks after ~8 edits.** In both runs, keystroke 8 made the compiler panic (`parking_lot_core … wasm.rs: Parking not supported on this platform`, i.e. a lock was contended in single-threaded WASM). Every later compile failed with `unreachable` until the page was reloaded; 6 of 20 keystrokes got no preview. Edit latency had been climbing from 3.3 s to 4.4 s just before.

Both look like upstream typst.ts/Typst-in-WASM limits rather than editor bugs, and both disappear with a native compiler.

## Server share

Server time (from the server's request log) against what the browser waited, p50 ms:

| fixture | all files: client / server | project | open file: client / server | save (PUT): client / server | Yjs first sync |
|---|---:|---:|---:|---:|---:|
| prose, 10 pages | 4.5 / 1 | 2.9 / 1 | 16 / 1 | 13 / 4 | 13 |
| prose, 100 | 5.9 / 2 | 3.2 / 1 | 9.3 / 2 | 16 / 7.5 | 30 |
| images, 993 (9 MB of images) | 75 / 34 | 2.6 / 1 | 41 / 13 | 102 / 74 | 284 |
| prose, 1,028 | 27 / 12 | 3.6 / 1 | 37 / 16 | 108 / 77 | 307 |

The server's share of the time to first page is under 1 % at every size (29 ms of 19,083 ms at 1,028 pages). Saves are debounced 1.5 s after typing and stay off the critical path. The Yjs first sync (307 ms at 1,028 pages for 13.2 MB of JSON) does not block the first page either. **The server is not a bottleneck**; what a server could contribute is compute (see below), not faster responses.

## Native vs WASM

The same fixtures compiled by the native Typst 0.14.2 CLI (`--ignore-system-fonts`, the app's bundled fonts). "Native compile" is a full `typst query` run (parse, evaluate and lay out every page, no PDF export) including process start; "native recompile" is `typst watch` recompiling after a one-line edit. The WASM columns are the worker's compile time in the browser.

| fixture | native compile | WASM first compile | ratio | native recompile | WASM recompile (edit) | ratio |
|---|---:|---:|---:|---:|---:|---:|
| prose, 10 pages | 64 | 101 | 1.6× | 26 | 35 | 1.3× |
| prose, 100 | 762 | 1,205 | 1.6× | 128 | 202 | 1.6× |
| prose, 307 | 2,469 | 4,224 | 1.7× | 360 | 603 | 1.7× |
| prose, 1,028 | 8,565 | 17,281 | 2.0× | — | 2,847 | — |
| maths, 100 | 441 | 787 | 1.8× | 141 | 222 | 1.6× |
| maths, 301 | 1,335 | 2,505 | 1.9× | 390 | 655 | 1.7× |
| maths, 1,024 | 4,860 | 10,602 | 2.2× | — | 2,959 | — |
| tables, 98 | 1,124 | 1,783 | 1.6× | 292 | 339 | 1.2× |
| tables, 296 | 3,125 | 4,948 | 1.6× | 918 | 1,052 | 1.1× |
| tables, 1,042 | 19,212 | fails | — | — | fails | — |
| images, 95 | 736 | 1,118 | 1.5× | 134 | 182 | 1.4× |
| images, 306 | 2,317 | 3,963 | 1.7× | 342 | 561 | 1.6× |
| images, 993 | 7,252 | 15,177 | 2.1× | 1,195 | 2,581 | 2.2× |
| multi-file, 95 | 720 | 1,107 | 1.5× | 143 | 183 | 1.3× |
| multi-file, 288 | 2,214 | 3,714 | 1.7× | 386 | 618 | 1.6× |
| multi-file, 1,013 | 8,049 | 16,138 | 2.0× | 1,515 | 2,559 | 1.7× |
| templates (1–5 pages) | 36–70 | 26–72 | — | — | 8–15 | — |

The rows for maths, prose and tables at ~1,000 pages and for the templates were timed by hand (3 runs each); recompile times are not available for them.

- Native Typst is consistently **1.5–2.2× faster** at a full compile, and the gap widens with size. For a recompile after one edit it is 1.1–2.2× faster.
- Native recompiles also grow linearly (128 ms → 360 ms → 1.2–1.5 s at 100/300/1,000 pages). So a server compile at 1,000 pages would still take over a second per keystroke before any network time.
- The browser does more than compile on each edit (debounce, decodes, drawing): at 100 pages compiling is 202 of 525 ms. Halving it saves ~100 ms; the browser-side fixes below save more.

## Ranked fixes

Ordered by measured gain for the effort. Gains marked "est." are estimates from the measured parts, not measurements of a fix. Effort: XS < half a day, S ≈ 1–2 days, M ≈ a week, L = several weeks.

| # | fix | evidence | expected gain | effort |
|---|---|---|---|---|
| 1 | **One render session per compiled artifact** (or kept up to date incrementally), used for every page draw and for page sizes, instead of `renderCanvas({artifactContent})` per page | 3-page draw: 474 vs 28 ms at 1,028 pages, 153 vs 26 at 307, 63 vs 26 at 100. Page-sizes decode: 236–274 ms at 1,000 pages | Scroll: per-step draw cost no longer grows with the document, ~28 ms like a 100-page document today, which scrolls with no blank pages (est.: most blank time at 300–1,000 pages goes). Edit: −~560 ms at 1,028 pages, −~110 at 307, −~30 at 100 (est.). Load: −~670 ms at 1,028 pages (est.) | S–M |
| 2 | **Shorter, adaptive debounce; no debounce on the first compile; drop the separate typing wait** | key → compile start 258–290 ms at every size, plus 51 ms typing wait on small documents; load waits 224–327 ms for the debounce | Edit −~250 ms at every size: ~10 pages 362 → ~100 ms, 100 pages 525 → ~300 with #1 (est.). Load −~230 ms. Keep the delay tied to the last compile time on big documents so compiles don't pile up | XS–S |
| 3 | **Start the worker and compiler WASM at app boot**, in parallel with the project fetch | compiler init 176–222 ms, only started after the debounce | Load −100–180 ms; with #2, a template's first page ~640 → ~300 ms (est.) | S |
| 4 | **Send Yjs incremental updates, in binary**, not the full state as a JSON number array | per keystroke: 1.3 MB / 18 ms at 100 pages, 13.2 MB / 161 ms at 1,028. Over 8 MiB the server closes the socket (1009) | −18 to −161 ms main-thread per keystroke; < 1 KB instead of MBs per keystroke; collaboration keeps working above ~600 pages | S–M |
| 5 | **Passive wheel listener** (handle Ctrl/pinch zoom without blocking plain scrolls) | wheel acknowledged after 34 ms at 10 pages, 276 ms at 307, 960 ms at 1,028 | Scrolling no longer waits for drawing; blank pages still need #1 | XS–S |
| 6 | **Keep drawn pages and draw ahead** (cache canvases or bitmaps for unchanged pages, draw ±N pages) | off-screen pages are cleared; jump to a page 124 / 300 / 991 ms at 100 / 307 / 1,028 pages | Revisits and nearby jumps become instant; with #1 drawing ahead costs ~10 ms a page. A 2× page canvas is ~8 MB, so cap the cache | M |
| 7 | **Show the last compiled artifact on reopen** (cache it in IndexedDB or on the server) while the real compile runs | first page = 91 % compile at 1,028 pages (17.3 of 19.1 s) | Reopening a 1,000-page document shows pages in ~0.5–1 s instead of 12–19 s (est.); small documents unchanged | S–M |
| 8 | **Self-host the compiler/renderer WASM and fonts** with long-lived cache headers; don't count the download against the 60 s compile timeout | first visit +2.8 to +5.4 s, ~2.6 s of it the compiler WASM from jsDelivr; 13.4 MB from the CDN; 2 of 9 cold loads never showed a page within 5 min | First visit −~2.5 s on this network, no third-party CDN on the critical path; repeat visits unchanged | S |
| 9 | **Draw off the main thread** (OffscreenCanvas in a worker, or SVG) | main-thread blocks up to 646–843 ms at load and 567 ms while typing at 1,000 pages; key event p95 71 ms vs 24 ms at ≤ 100 pages | Typing and scrolling stay responsive while pages draw; after #1 the draws are small, so this mainly matters at ~1,000 pages | M–L |
| 10 | **Native compile service on the server** | native 1.5–2.2× faster; WASM fails at ~1,000 pages and needs 2.2–2.4 GB | Compile −35–50 % (edit at 1,000 pages 2.6–3.0 s → 1.2–1.5 s plus network); compiles documents the browser can't. Costs: shipping compiled pages (9 MB per compile at 100 pages, 89 MB at 1,000) needs deltas or server-drawn pages; server CPU per active editor; no offline compile | L |
| 11 | **Report the two WASM failures upstream** (typst.ts) with the fixtures | tables-1000 trap; include-1000 `parking_lot` panic | Possibly fixes the ~1,000-page ceiling without a server; at least confirms the cause | S to investigate |

Fixes 1–5 are independent, all browser-side, and together are about one to two weeks of work. They should move the common case (≤ 100 pages) from ~360–525 ms per keystroke to ~100–300 ms, make scrolling smooth well past 300 pages, and keep collaboration working on large documents. None of them needs a server. Fix 10 is the only one that lifts the ~1,000-page ceiling, and it is worth deciding after 1–5 land and a rerun shows what is left.

## Rerunning

```bash
pnpm install
pnpm bench
```

This builds the web app, starts the server on a free port with a temporary data folder (never `apps/server/data`), generates the fixtures into `bench/.fixtures/` if missing, downloads the Typst 0.14.2 CLI once into `bench/.cache/` (checksum-verified), and runs every scenario in Google Chrome (installed Chrome is required; Playwright's own browsers are not downloaded). A full run takes ~3¾ hours on an M1 Pro; `pnpm bench --quick` takes minutes. Useful flags: `--only prose-100,tables-300`, `--scenarios load,edit,scroll`, `--runs 3`, `--trace prose-100` (Chrome traces for Perfetto or DevTools), `--headed`. See [bench/README.md](../bench/README.md).

Output goes to `bench/results/<date>/` (not committed): `summary.md` (all tables), `summary.json`, `results.json` (every sample), `server.log`, `charts/*.svg` and `traces/*.json.gz`. For this report, Chrome traces of load and scroll were recorded for prose-100 and tables-100.

Keep the Mac awake and plugged in, close heavy apps, and prefer a quiet machine; the harness records load, free memory, swap and sleep per run and reruns failed loads once.
