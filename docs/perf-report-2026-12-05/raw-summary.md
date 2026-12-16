# typst-editor benchmark summary

- Started 2026-12-05T15:52:44.883Z, finished 2026-12-05T19:38:47.083Z
- Git d9c3b7b (+11 uncommitted files); Chrome 158.0.8127.38 headless, viewport 1440x900 @2x; playwright-core 1.65.2
- Machine: Apple M1 Pro, 8 cores, 16 GB, darwin 25.2.0; Node v23.8.0
- Flags: `--trace prose-100,tables-100 --out bench/results/full-2026-12-05`
- Warm-up (unrecorded, fills the profile's disk cache): template-mutual-nda, first page 49353 ms, attempt 1
- Runs: 101 (9 cold-scenario), outliers rerun: 2, runs with errors: 2, harness errors: 1
- Times are milliseconds unless marked. p50/p95 = median / 95th percentile (linear interpolation). Outlier runs are excluded in favour of their reruns.

## Fixtures

| fixture | kind | pages (browser) | pages (CLI) | files | source | runs | aborted |
|---|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | prose | 10 | 10 | 1 | 31 KB | 5+0 cold | 0 |
| prose-100 | prose | 100 | 100 | 1 | 354 KB | 5+3 cold | 1 |
| prose-300 | prose | 307 | 307 | 1 | 1.1 MB | 3+0 cold | 0 |
| prose-1000 | prose | 1028 | 1028 | 1 | 3.6 MB | 2+3 cold | 2 |
| math-10 | math | 10 | 10 | 1 | 21 KB | 5+0 cold | 0 |
| math-100 | math | 100 | 100 | 1 | 232 KB | 5+0 cold | 0 |
| math-300 | math | 301 | 301 | 1 | 711 KB | 3+0 cold | 0 |
| math-1000 | math | 1024 | 1024 | 1 | 2.4 MB | 2+0 cold | 0 |
| tables-10 | tables | 10 | 10 | 1 | 21 KB | 5+0 cold | 0 |
| tables-100 | tables | 98 | 98 | 1 | 233 KB | 5+0 cold | 0 |
| tables-300 | tables | 296 | 296 | 1 | 710 KB | 3+0 cold | 0 |
| tables-1000 | tables | 1042 | 1042 | 1 | 2.4 MB | 2+0 cold | 4 |
| images-10 | images | 11 | 11 | 5 | 6.0 MB | 5+0 cold | 0 |
| images-100 | images | 95 | 95 | 5 | 6.3 MB | 5+0 cold | 0 |
| images-300 | images | 306 | 306 | 5 | 7.0 MB | 3+0 cold | 0 |
| images-1000 | images | 993 | 993 | 5 | 9.3 MB | 2+0 cold | 0 |
| include-10 | include | 10 | 10 | 4 | 26 KB | 5+0 cold | 0 |
| include-100 | include | 95 | 95 | 21 | 331 KB | 5+0 cold | 0 |
| include-300 | include | 288 | 288 | 65 | 1007 KB | 3+0 cold | 0 |
| include-1000 | include | 1013 | 1013 | 221 | 3.5 MB | 2+0 cold | 0 |
| template-employee-handbook | template | 5 | 5 | 2 | 45 KB | 5+3 cold | 1 |
| template-gst-tax-invoice | template | 1 | 1 | 2 | 38 KB | 5+0 cold | 0 |
| template-mutual-nda | template | 3 | 3 | 2 | 43 KB | 5+0 cold | 0 |

Aborted runs:

- tables-1000#main1: compile error: unreachable
- tables-1000#main2: compile error: unreachable
- tables-1000#main1r: compile error: unreachable
- tables-1000#main2r: compile error: unreachable
- template-employee-handbook#cold3: load: load timed out after 300000 ms
- prose-100#cold3: load timeout
- prose-1000#cold1: load: load timed out after 300000 ms
- prose-1000#cold2: load timeout

## Load: time to first drawn page

All main runs share one on-disk Chrome profile that a warm-up load filled first, so they are warm-cache runs (compiler/renderer WASM and fonts from the HTTP disk cache; "WASM cached" shows how many really were). First visits over the CDN are in the cold-cache section below. "first compile" is `tp:worker:compile` of the compile that produced the first drawn page.

| fixture | pages | artifact | first page, warm p50 | warm p95 | first compile p50 | compiles before page | WASM cached | max LoAF | yjs first sync (ms / size) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 10 | 871 KB | 679 | 716 | 101 | 1 | 5/5 | 0.0 | 13 / 113 KB |
| prose-100 | 100 | 9.0 MB | 1,849 | 1,884 | 1,205 | 1 | 5/5 | 85 | 30 / 1.3 MB |
| prose-300 | 307 | 27.2 MB | 5,069 | 5,100 | 4,224 | 1 | 3/3 | 175 | 83 / 4.0 MB |
| prose-1000 | 1028 | 89.0 MB | 19,083 | 19,637 | 17,281 | 1 | 2/2 | 646 | 314 / 13.2 MB |
| math-10 | 10 | 693 KB | 652 | 668 | 73 | 1 | 5/5 | 53 | 21 / 75 KB |
| math-100 | 100 | 5.7 MB | 1,420 | 1,435 | 787 | 1 | 5/5 | 126 | 28 / 829 KB |
| math-300 | 301 | 16.8 MB | 3,379 | 3,403 | 2,505 | 1 | 3/3 | 299 | 72 / 2.5 MB |
| math-1000 | 1024 | 55.3 MB | 12,734 | 12,910 | 10,602 | 1 | 2/2 | 843 | 197 / 8.4 MB |
| tables-10 | 10 | 536 KB | 689 | 715 | 126 | 1 | 5/5 | 0.0 | 13 / 72 KB |
| tables-100 | 98 | 4.1 MB | 2,402 | 2,544 | 1,783 | 1 | 5/5 | 158 | 32 / 779 KB |
| tables-300 | 296 | 11.5 MB | 5,904 | 6,040 | 4,948 | 1 | 3/3 | 376 | 79 / 2.3 MB |
| images-10 | 11 | 1.2 MB | 799 | 805 | 81 | 1 | 5/5 | 0.0 | 17 / 108 KB |
| images-100 | 95 | 14.1 MB | 1,856 | 1,900 | 1,118 | 1 | 5/5 | 64 | 29 / 1.2 MB |
| images-300 | 306 | 32.0 MB | 4,904 | 4,974 | 3,963 | 1 | 3/3 | 162 | 79 / 3.8 MB |
| images-1000 | 993 | 88.6 MB | 17,011 | 17,282 | 15,177 | 1 | 2/2 | 584 | 284 / 12.3 MB |
| include-10 | 10 | 721 KB | 631 | 645 | 69 | 1 | 5/5 | 51 | 18 / 12 KB |
| include-100 | 95 | 8.2 MB | 1,719 | 1,742 | 1,107 | 1 | 5/5 | 52 | 16 / 15 KB |
| include-300 | 288 | 24.9 MB | 4,486 | 4,545 | 3,714 | 1 | 3/3 | 157 | 18 / 20 KB |
| include-1000 | 1013 | 86.1 MB | 17,585 | 17,829 | 16,138 | 1 | 2/2 | 587 | 18 / 36 KB |
| template-employee-handbook | 5 | 270 KB | 639 | 655 | 72 | 1 | 5/5 | 0.0 | 17 / 53 KB |
| template-gst-tax-invoice | 1 | 110 KB | 594 | 599 | 26 | 1 | 5/5 | 0.0 | 11 / 27 KB |
| template-mutual-nda | 3 | 261 KB | 637 | 640 | 65 | 1 | 5/5 | 51 | 15 / 47 KB |

### Load breakdown (median per phase; warm runs where a fixture has them, else all runs)

Phases in critical-path order: appBoot = navigation to `tp:project-load` start; projectAndFile = project + main-file fetch; toCompileStart = rest of the wait until `tp:compile-start` (includes the 250 ms debounce); workerQueue = compile-start to worker onmessage (worker module boot on the first compile); compilerInit = `tp:worker:init` minus the font steps (compiler WASM fetch + instantiate); then fonts, files-all fetch, VFS add, reset, add-source, compile, transfer back, typing wait, renderer init (renderer WASM), pages info (artifact decode on the main thread), commit gap (artifact commit to the first render rAF), rAF wait, render of page 0; other = first page time minus all of these (overlap shows as 0).

| fixture | appBoot | projectAndFile | toCompileStart | workerQueue | compilerInit | fontsDefault | fontsBundled | filesFetch | vfsAdd | reset | addSource | compile | transfer | typingWait | rendererInit | pagesInfo | commitGap | raf | renderPage | other | first page |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 86 | 24 | 229 | 5.8 | 180 | 9.4 | 0.1 | 4.5 | 0.6 | 0.1 | - | 101 | 0.2 | - | 11 | 2.1 | 1.8 | 0.1 | 22 | 0.9 | 679 |
| prose-100 | 88 | 16 | 236 | 5.8 | 180 | 8.6 | 0.1 | 5.8 | 1.4 | 0.0 | - | 1,205 | 0.4 | - | 11 | 21 | 3.2 | 0.0 | 63 | 2.0 | 1,849 |
| prose-300 | 88 | 29 | 224 | 29 | 181 | 7.1 | 0.1 | 11 | 2.6 | 0.0 | - | 4,224 | 0.4 | - | 13 | 67 | 7.5 | 14 | 163 | 6.0 | 5,069 |
| prose-1000 | 98 | 41 | 327 | 168 | 185 | 8.0 | 0.2 | 27 | 6.6 | 0.1 | - | 17,281 | 3.2 | - | 27 | 236 | 14 | 1.4 | 637 | 23 | 19,083 |
| math-10 | 87 | 17 | 236 | 5.8 | 181 | 7.5 | 0.2 | 3.3 | 0.6 | 0.0 | - | 73 | 0.3 | - | 11 | 1.9 | 1.8 | 0.1 | 19 | 0.8 | 652 |
| math-100 | 89 | 19 | 233 | 6.0 | 179 | 7.5 | 0.1 | 4.9 | 1.1 | 0.1 | - | 787 | 0.4 | - | 12 | 14 | 2.6 | 0.1 | 50 | 1.3 | 1,420 |
| math-300 | 86 | 19 | 292 | 62 | 185 | 8.7 | 0.1 | 7.8 | 2.1 | 0.1 | - | 2,505 | 0.2 | - | 11 | 45 | 5.3 | 6.1 | 132 | 3.1 | 3,379 |
| math-1000 | 122 | 37 | 845 | 110 | 222 | 7.2 | 0.1 | 20 | 4.8 | 0.1 | - | 10,602 | 0.5 | - | 26 | 168 | 12 | 0.9 | 545 | 12 | 12,734 |
| tables-10 | 80 | 21 | 231 | 5.7 | 181 | 7.3 | 0.2 | 3.1 | 0.5 | 0.1 | - | 126 | 0.3 | - | 11 | 1.9 | 1.7 | 0.0 | 18 | 0.8 | 689 |
| tables-100 | 83 | 18 | 234 | 5.7 | 185 | 7.6 | 0.1 | 5.2 | 1.0 | 0.0 | - | 1,783 | 0.3 | - | 12 | 14 | 2.6 | 0.1 | 46 | 1.3 | 2,402 |
| tables-300 | 86 | 29 | 377 | 69 | 178 | 6.5 | 0.1 | 8.2 | 2.0 | 0.1 | - | 4,948 | 0.9 | - | 15 | 42 | 5.4 | 14 | 115 | 2.9 | 5,904 |
| images-10 | 83 | 23 | 230 | 5.5 | 180 | 7.2 | 0.1 | 62 | 72 | 0.1 | - | 81 | 0.3 | - | 11 | 2.0 | 1.8 | 0.0 | 21 | 1.0 | 799 |
| images-100 | 80 | 23 | 230 | 5.4 | 180 | 7.3 | 0.1 | 59 | 65 | 0.1 | - | 1,118 | 0.6 | - | 11 | 17 | 3.1 | 0.0 | 51 | 3.0 | 1,856 |
| images-300 | 84 | 27 | 225 | 22 | 183 | 6.9 | 0.1 | 67 | 67 | 0.1 | - | 3,963 | 0.2 | - | 16 | 64 | 7.9 | 16 | 145 | 5.6 | 4,904 |
| images-1000 | 115 | 44 | 316 | 151 | 185 | 6.9 | 0.2 | 75 | 72 | 0.1 | - | 15,177 | 2.6 | - | 22 | 228 | 16 | 5.9 | 576 | 19 | 17,011 |
| include-10 | 78 | 15 | 237 | 5.8 | 176 | 7.5 | 0.1 | 3.3 | 0.7 | 0.0 | - | 69 | 0.3 | - | 9.9 | 1.6 | 1.8 | 0.0 | 21 | 0.7 | 631 |
| include-100 | 80 | 21 | 232 | 5.4 | 181 | 7.5 | 0.1 | 6.0 | 1.7 | 0.0 | - | 1,107 | 0.4 | - | 11 | 15 | 2.5 | 0.0 | 49 | 1.7 | 1,719 |
| include-300 | 81 | 28 | 225 | 5.8 | 181 | 6.7 | 0.1 | 12 | 3.1 | 0.0 | - | 3,714 | 0.3 | - | 16 | 50 | 7.4 | 14 | 138 | 5.2 | 4,486 |
| include-1000 | 96 | 30 | 224 | 5.8 | 179 | 6.3 | 0.1 | 34 | 6.3 | 0.1 | - | 16,138 | 1.0 | - | 30 | 215 | 13 | 12 | 574 | 21 | 17,585 |
| template-employee-handbook | 82 | 15 | 238 | 5.6 | 177 | 7.2 | 0.1 | 3.4 | 0.3 | 0.0 | - | 72 | 0.2 | - | 10 | 0.9 | 1.7 | 0.0 | 22 | 0.7 | 639 |
| template-gst-tax-invoice | 80 | 18 | 235 | 5.5 | 183 | 6.8 | 0.1 | 3.4 | 0.3 | 0.0 | - | 26 | 0.3 | - | 11 | 0.6 | 1.6 | 0.0 | 20 | 0.6 | 594 |
| template-mutual-nda | 84 | 18 | 236 | 5.6 | 184 | 7.2 | 0.1 | 3.4 | 0.3 | 0.0 | - | 65 | 0.1 | - | 11 | 0.7 | 1.6 | 0.0 | 23 | 0.6 | 637 |

## Cold cache (fresh profile per run, real CDN)

| fixture | runs | first page p50 | p95 | compiler WASM fetch p50 | renderer WASM fetch p50 | fonts default p50 | CDN transfer p50 | worker heap @load | renderer RSS @load |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-100 | 2 | 7,269 | 8,281 | 2,612 | 62 | 27 | 13.4 MB | 2.2 MB | 609.3 MB |
| prose-1000 | 1 | 22,418 | 22,418 | 2,490 | 53 | 18 | 13.4 MB | 8.7 MB | 1901.1 MB |
| template-employee-handbook | 2 | 3,443 | 4,163 | 2,721 | 80 | 21 | 13.4 MB | 2.0 MB | 425.5 MB |

## Edit: keystroke to updated preview

Latency = keydown `event.timeStamp` to `tp:page-attached` of the active preview page with a new artifact. Start line: text on page 1, preview at the top; end line: text on the last page, preview scrolled there. Keystroke columns pool all keystrokes of all runs. Burst = "lorem ipsum " typed with 120 ms between keys; latency from the last keydown to a page drawn from a compile that started after it.

| fixture | pages | start p50 | start p95 | end p50 | end p95 | burst p50 | key to compile start | worker compile | transfer | typing wait | pages info | commit gap | render page | key event p95 | failed |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 10 | 362 | 373 | 388 | 396 | 363 | 258 | 35 | 0.1 | 51 | 2.6 | 0.8 | 12 | 24 | 0/60 |
| prose-100 | 100 | 525 | 554 | 572 | 582 | 536 | 260 | 202 | 0.2 | 0.0 | 17 | 0.7 | 42 | 24 | 0/60 |
| prose-300 | 307 | 1,052 | 1,181 | 1,224 | 1,291 | 1,136 | 264 | 603 | 0.3 | 0.0 | 53 | 1.1 | 127 | 40 | 0/36 |
| prose-1000 | 1028 | 3,946 | 4,223 | 4,687 | 4,948 | 4,237 | 289 | 2,847 | 3.9 | 0.0 | 274 | 6.1 | 490 | 71 | 0/24 |
| math-10 | 10 | 362 | 370 | 381 | 388 | 375 | 259 | 35 | 0.2 | 52 | 2.6 | 0.8 | 11 | 16 | 0/60 |
| math-100 | 100 | 532 | 541 | 567 | 583 | 543 | 260 | 222 | 0.2 | 0.0 | 11 | 0.7 | 33 | 24 | 0/60 |
| math-300 | 301 | 1,067 | 1,090 | 1,191 | 1,214 | 1,075 | 262 | 655 | 0.1 | 0.0 | 41 | 0.9 | 107 | 24 | 0/36 |
| math-1000 | 1024 | 3,572 | 4,309 | 5,152 | 5,707 | 5,211 | 290 | 2,959 | 1.5 | 0.0 | 200 | 2.9 | 402 | 71 | 0/24 |
| tables-10 | 10 | 365 | 370 | 369 | 387 | 347 | 258 | 41 | 0.1 | 51 | 2.4 | 0.7 | 10 | 18 | 0/60 |
| tables-100 | 98 | 645 | 661 | 681 | 697 | 643 | 259 | 339 | 0.1 | 0.0 | 12 | 0.7 | 31 | 24 | 0/60 |
| tables-300 | 296 | 1,433 | 1,521 | 1,549 | 1,931 | 1,818 | 261 | 1,052 | 0.2 | 0.0 | 37 | 1.0 | 90 | 28 | 0/36 |
| images-10 | 11 | 361 | 367 | 372 | 380 | 366 | 258 | 32 | 0.2 | 52 | 2.7 | 0.8 | 12 | 24 | 0/60 |
| images-100 | 95 | 497 | 511 | 544 | 560 | 507 | 261 | 182 | 0.2 | 0.0 | 14 | 0.6 | 35 | 24 | 0/60 |
| images-300 | 306 | 1,003 | 1,070 | 1,169 | 1,258 | 1,082 | 264 | 561 | 0.2 | 0.0 | 49 | 0.9 | 119 | 32 | 0/36 |
| images-1000 | 993 | 3,427 | 3,931 | 4,245 | 4,419 | 4,122 | 282 | 2,581 | 1.5 | 0.0 | 265 | 3.1 | 429 | 56 | 0/24 |
| include-10 | 10 | 355 | 364 | 356 | 361 | 355 | 257 | 31 | 0.2 | 52 | 2.6 | 0.8 | 10 | 16 | 0/60 |
| include-100 | 95 | 491 | 502 | 492 | 506 | 500 | 258 | 183 | 0.2 | 0.0 | 13 | 0.6 | 34 | 24 | 0/60 |
| include-300 | 288 | 1,032 | 1,062 | 1,041 | 1,067 | 1,117 | 258 | 618 | 0.3 | 0.0 | 44 | 1.0 | 109 | 24 | 0/36 |
| include-1000 | 1013 | 3,480 | 4,378 | - | - | - | 259 | 2,559 | 1.0 | 0.0 | 217 | 4.9 | 462 | 40 | 6/20 |
| template-employee-handbook | 5 | 339 | 348 | 344 | 349 | 339 | 258 | 11 | 0.2 | 52 | 2.4 | 2.3 | 8.9 | 24 | 0/60 |
| template-gst-tax-invoice | 1 | 338 | 344 | 341 | 347 | 335 | 258 | 7.9 | 0.3 | 52 | 1.7 | 1.5 | 14 | 24 | 0/60 |
| template-mutual-nda | 3 | 351 | 355 | 366 | 372 | 357 | 259 | 15 | 0.1 | 52 | 1.6 | 1.5 | 15 | 24 | 0/60 |

Event Timing reports only events of 16 ms or more; "-" in "key event" means every keystroke event was shorter than that.

### Edit side channels and burst

| fixture | yjs send size | yjs send | yjs local apply | HTTP save (client) | PUT save (server) | burst max LoAF | burst long tasks | burst max key event | burst compiles | preview updates in burst | stale skips |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 113 KB | 2.3 | 0.2 | 13 | 4.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| prose-100 | 1.3 MB | 18 | 0.2 | 16 | 7.5 | 55 | 0.0 | 16 | 1 | 1 | 0 |
| prose-300 | 4.0 MB | 50 | 0.2 | 28 | 14 | 129 | 230 | 16 | 1 | 1 | 0 |
| prose-1000 | 13.2 MB | 161 | 0.2 | 108 | 77 | 567 | 845 | 40 | 1 | 1 | 0 |
| math-10 | 76 KB | 1.8 | 0.2 | 12 | 4.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| math-100 | 829 KB | 13 | 0.2 | 15 | 6.0 | 0.0 | 0.0 | 20 | 1 | 1 | 0 |
| math-300 | 2.5 MB | 33 | 0.2 | 24 | 12 | 105 | 105 | 24 | 1 | 1 | 0 |
| math-1000 | 8.4 MB | 95 | 0.1 | 81 | 55 | 477 | 705 | 40 | 1 | 1 | 0 |
| tables-10 | 72 KB | 1.7 | 0.2 | 11 | 4.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| tables-100 | 779 KB | 12 | 0.2 | 14 | 6.0 | 0.0 | 0.0 | 24 | 1 | 1 | 0 |
| tables-300 | 2.3 MB | 32 | 0.1 | 16 | 8.5 | 105 | 105 | 24 | 1 | 1 | 0 |
| images-10 | 108 KB | 2.2 | 0.2 | 12 | 5.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| images-100 | 1.2 MB | 18 | 0.2 | 16 | 8.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| images-300 | 3.8 MB | 46 | 0.1 | 34 | 16 | 122 | 171 | 16 | 1 | 1 | 0 |
| images-1000 | 12.3 MB | 145 | 0.2 | 102 | 74 | 505 | 780 | 36 | 1 | 1 | 0 |
| include-10 | 40 KB | 1.2 | 0.2 | 12 | 4.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| include-100 | 60 KB | 1.4 | 0.2 | 12 | 4.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| include-300 | 45 KB | 1.1 | 0.2 | 12 | 4.0 | 117 | 117 | 16 | 1 | 1 | 0 |
| include-1000 | 47 KB | 1.4 | 0.2 | 7.2 | 3.0 | 0.0 | 0.0 | 28 | 1 | 0 | 0 |
| template-employee-handbook | 53 KB | 1.4 | 0.2 | 12 | 5.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |
| template-gst-tax-invoice | 27 KB | 1.1 | 0.2 | 11 | 4.0 | 0.0 | 0.0 | 20 | 1 | 1 | 0 |
| template-mutual-nda | 47 KB | 1.5 | 0.2 | 11 | 4.0 | 0.0 | 0.0 | 16 | 1 | 1 | 0 |

## Scroll

Real wheel input over the preview at a target 3000 CSS px/s in 16 ms steps, top to bottom. Blank = time a page is inside the scroller's viewport without a drawn canvas (IntersectionObserver + `tp:page-attached`/`tp:page-cleared`), pooled over visited pages of all scroll runs. Wheel ack = duration of Playwright's mouse.wheel call (input acknowledged by the renderer; the preview's non-passive wheel listener makes this wait for the main thread). Jumps: scrollTop set directly to a random page, time until that page is drawn.

| fixture | pages | runs | px/s achieved | rAF p50 / p95 / max | frames >50 ms | dropped frames | wheel ack p50 / p95 | blank/page p50 | blank/page p95 | blank share | never drawn / visited | render page p50 | max LoAF | jump p50 | jump p95 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 10 | 5 | 2947 | 17 / 17 / 67 | 0 | 9 | 34 / 68 | 0.0 | 0.0 | 0 % | 0/50 | 18 | 78 | 53 | 65 |
| prose-100 | 100 | 5 | 2992 | 17 / 50 / 83 | 60 | 610 | 34 / 163 | 0.0 | 0.0 | 0 % | 0/500 | 50 | 83 | 124 | 143 |
| prose-300 | 307 | 2 | 2982 | 133 / 150 / 183 | 604 | 4405 | 276 / 291 | 418 | 573 | 82 % | 225/614 | 133 | 185 | 300 | 308 |
| prose-1000 | 1028 | 1 | 2070 | 483 / 500 / 600 | 839 | 23439 | 960 / 1,002 | 961 | 1,004 | 99 % | 623/828 | 471 | 587 | 991 | 1,014 |
| math-10 | 10 | 5 | 2947 | 17 / 17 / 50 | 0 | 6 | 34 / 50 | 0.0 | 0.0 | 0 % | 0/50 | 14 | 67 | 46 | 63 |
| math-100 | 100 | 5 | 2994 | 17 / 50 / 67 | 18 | 429 | 34 / 121 | 0.0 | 0.0 | 0 % | 0/500 | 38 | 80 | 104 | 120 |
| math-300 | 301 | 2 | 2988 | 117 / 117 / 150 | 712 | 4077 | 223 / 337 | 338 | 565 | 62 % | 7/602 | 109 | 143 | 242 | 267 |
| math-1000 | 1024 | 1 | 2516 | 383 / 417 / 517 | 839 | 19058 | 784 / 839 | 785 | 840 | 99 % | 620/823 | 386 | 511 | 813 | 836 |
| tables-10 | 10 | 5 | 2947 | 17 / 17 / 50 | 0 | 7 | 34 / 50 | 0.0 | 0.0 | 0 % | 0/50 | 13 | 61 | 44 | 61 |
| tables-100 | 98 | 5 | 2996 | 17 / 33 / 50 | 2 | 331 | 34 / 83 | 0.0 | 0.0 | 0 % | 0/490 | 34 | 69 | 94 | 101 |
| tables-300 | 296 | 2 | 2992 | 83 / 100 / 200 | 822 | 3797 | 187 / 287 | 185 | 386 | 35 % | 0/591 | 91 | 168 | 213 | 224 |
| images-10 | 11 | 5 | 2975 | 17 / 17 / 50 | 0 | 9 | 34 / 67 | 0.0 | 0.0 | 0 % | 0/55 | 16 | 65 | 51 | 62 |
| images-100 | 95 | 5 | 2991 | 17 / 50 / 67 | 32 | 472 | 34 / 144 | 0.0 | 0.0 | 0 % | 0/475 | 42 | 78 | 113 | 128 |
| images-300 | 306 | 2 | 2981 | 133 / 142 / 183 | 631 | 4325 | 261 / 281 | 393 | 652 | 74 % | 75/612 | 126 | 198 | 286 | 297 |
| images-1000 | 993 | 1 | 2238 | 450 / 467 / 600 | 808 | 20883 | 891 / 937 | 892 | 941 | 99 % | 602/799 | 437 | 619 | 867 | 897 |
| include-10 | 10 | 5 | 2947 | 17 / 17 / 33 | 0 | 6 | 34 / 62 | 0.0 | 0.0 | 0 % | 0/50 | 16 | 0.0 | 49 | 62 |
| include-100 | 95 | 5 | 2993 | 17 / 50 / 67 | 30 | 472 | 34 / 144 | 0.0 | 0.0 | 0 % | 0/475 | 42 | 78 | 110 | 125 |
| include-300 | 288 | 2 | 2982 | 117 / 133 / 150 | 632 | 3995 | 243 / 362 | 371 | 620 | 72 % | 70/576 | 118 | 154 | 256 | 272 |
| include-1000 | 1013 | 1 | 2255 | 433 / 467 / 617 | 829 | 21138 | 880 / 916 | 879 | 916 | 99 % | 623/834 | 434 | 634 | 923 | 961 |
| template-employee-handbook | 5 | 5 | 2917 | 17 / 17 / 50 | 0 | 2 | 34 / 51 | 0.0 | 0.0 | 0 % | 0/25 | 8.8 | 62 | 38 | 57 |
| template-gst-tax-invoice | 1 | 5 | 240 | 17 / 17 / 50 | 0 | 2 | 34 / 69 | 0.0 | 0.0 | 0 % | 0/5 | - | 64 | - | - |
| template-mutual-nda | 3 | 5 | 2882 | 17 / 17 / 50 | 0 | 2 | 34 / 65 | 0.0 | 0.0 | 0 % | 0/15 | 12 | 63 | - | - |

## Zoom (3x zoom in, 3x zoom out, 1 s apart)

| fixture | clicks | click event p50 | click event max | re-rendered | last page drawn after click p50 | max LoAF |
|---|---:|---:|---:|---:|---:|---:|
| prose-10 | 30 | 16 | 32 | 0/30 | - | 0.0 |
| prose-100 | 30 | 24 | 32 | 0/30 | - | 0.0 |
| prose-300 | 18 | 24 | 72 | 0/18 | - | 54 |
| prose-1000 | 12 | 20 | 56 | 0/12 | - | 57 |
| math-10 | 30 | 16 | 24 | 0/30 | - | 0.0 |
| math-100 | 30 | 16 | 24 | 0/30 | - | 0.0 |
| math-300 | 18 | 16 | 56 | 0/18 | - | 54 |
| math-1000 | 12 | 24 | 56 | 0/12 | - | 52 |
| tables-10 | 30 | 16 | 24 | 0/30 | - | 0.0 |
| tables-100 | 30 | 16 | 24 | 0/30 | - | 0.0 |
| tables-300 | 18 | 16 | 64 | 0/18 | - | 51 |
| images-10 | 30 | 24 | 24 | 0/30 | - | 0.0 |
| images-100 | 30 | 24 | 32 | 0/30 | - | 0.0 |
| images-300 | 18 | 24 | 64 | 0/18 | - | 51 |
| images-1000 | 12 | 16 | 64 | 0/12 | - | 60 |
| include-10 | 30 | 24 | 24 | 0/30 | - | 0.0 |
| include-100 | 30 | 24 | 24 | 0/30 | - | 0.0 |
| include-300 | 18 | 24 | 32 | 0/18 | - | 0.0 |
| include-1000 | 12 | 20 | 24 | 0/12 | - | 0.0 |
| template-employee-handbook | 30 | 16 | 24 | 0/30 | - | 0.0 |
| template-gst-tax-invoice | 30 | 24 | 24 | 0/30 | - | 0.0 |
| template-mutual-nda | 30 | 24 | 24 | 0/30 | - | 0.0 |

## Memory (median over runs)

Page / worker heap = V8 JS heap used (CDP Runtime.getHeapUsage; the worker via a raw CDP session). WASM linear memory is not in the JS heap; it is in the renderer process RSS (page + workers, `ps`).

| fixture | artifact | page heap @load | worker heap @load | renderer RSS @load | page heap @end | worker heap @end | renderer RSS @end |
|---|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 871 KB | 7.8 MB | 1.4 MB | 327.4 MB | 10.3 MB | 1.6 MB | 301.5 MB |
| prose-100 | 9.0 MB | 10.5 MB | 1.7 MB | 563.6 MB | 13.4 MB | 3.6 MB | 279.0 MB |
| prose-300 | 27.2 MB | 19.6 MB | 2.4 MB | 983.9 MB | 24.2 MB | 2.5 MB | 427.9 MB |
| prose-1000 | 89.0 MB | 53.4 MB | 8.6 MB | 2386.9 MB | 58.6 MB | 1.4 MB | 787.1 MB |
| math-10 | 693 KB | 9.7 MB | 1.4 MB | 330.4 MB | 9.4 MB | 1.5 MB | 415.2 MB |
| math-100 | 5.7 MB | 18.2 MB | 1.6 MB | 544.8 MB | 21.3 MB | 2.8 MB | 855.3 MB |
| math-300 | 16.8 MB | 44.3 MB | 2.1 MB | 981.0 MB | 47.9 MB | 2.1 MB | 608.8 MB |
| math-1000 | 55.3 MB | 133.6 MB | 6.1 MB | 2178.2 MB | 139.5 MB | 13.2 MB | 410.4 MB |
| tables-10 | 536 KB | 10.3 MB | 1.4 MB | 338.8 MB | 9.9 MB | 1.5 MB | 421.8 MB |
| tables-100 | 4.1 MB | 27.2 MB | 1.8 MB | 795.1 MB | 27.1 MB | 2.8 MB | 405.2 MB |
| tables-300 | 11.5 MB | 67.0 MB | 2.7 MB | 1699.1 MB | 65.3 MB | 4.9 MB | 352.1 MB |
| images-10 | 1.2 MB | 7.8 MB | 9.5 MB | 388.0 MB | 8.8 MB | 1.6 MB | 341.2 MB |
| images-100 | 14.1 MB | 10.0 MB | 1.7 MB | 638.4 MB | 13.1 MB | 2.7 MB | 403.6 MB |
| images-300 | 32.0 MB | 19.0 MB | 2.4 MB | 1140.0 MB | 23.8 MB | 3.5 MB | 374.2 MB |
| images-1000 | 88.6 MB | 50.8 MB | 4.7 MB | 2173.8 MB | 55.6 MB | 4.7 MB | 1174.7 MB |
| include-10 | 721 KB | 6.9 MB | 1.4 MB | 318.4 MB | 8.9 MB | 1.5 MB | 461.2 MB |
| include-100 | 8.2 MB | 7.3 MB | 1.4 MB | 541.1 MB | 9.2 MB | 1.4 MB | 992.7 MB |
| include-300 | 24.9 MB | 6.7 MB | 1.4 MB | 965.1 MB | 10.4 MB | 1.5 MB | 471.5 MB |
| include-1000 | 86.1 MB | 8.2 MB | 4.9 MB | 2370.9 MB | 11.5 MB | 2.3 MB | 627.0 MB |
| template-employee-handbook | 270 KB | 7.5 MB | 1.5 MB | 319.9 MB | 8.6 MB | 1.6 MB | 350.3 MB |
| template-gst-tax-invoice | 110 KB | 7.1 MB | 1.5 MB | 306.6 MB | 8.8 MB | 1.5 MB | 329.4 MB |
| template-mutual-nda | 261 KB | 6.4 MB | 1.5 MB | 320.8 MB | 8.5 MB | 1.5 MB | 355.0 MB |

## Probe: session decode vs drawing

decode = create + free a render session of the artifact (what every `renderCanvas({artifactContent})` call pays). Draw = pages 1-3 into a detached canvas at 2 px/pt, per call (as the preview does) vs one shared session. Pooled samples.

| fixture | decode p50 | draw per-call p50 | draw shared-session p50 | per-call minus shared |
|---|---:|---:|---:|---:|
| prose-10 | 1.9 | 11 | 7.4 | 3.6 |
| prose-100 | 18 | 63 | 26 | 37 |
| prose-300 | 49 | 153 | 26 | 127 |
| prose-1000 | 173 | 474 | 28 | 447 |
| math-10 | 2.2 | 11 | 7.2 | 3.3 |
| math-100 | 14 | 55 | 22 | 33 |
| math-300 | 41 | 127 | 28 | 99 |
| math-1000 | 142 | 409 | 29 | 380 |
| tables-10 | 2.3 | 10 | 6.1 | 3.9 |
| tables-100 | 13 | 34 | 14 | 20 |
| tables-300 | 38 | 113 | 27 | 86 |
| images-10 | 2.0 | 11 | 7.8 | 3.6 |
| images-100 | 16 | 56 | 24 | 32 |
| images-300 | 48 | 143 | 31 | 112 |
| images-1000 | 154 | 442 | 27 | 415 |
| include-10 | 1.8 | 9.6 | 6.3 | 3.3 |
| include-100 | 15 | 55 | 22 | 32 |
| include-300 | 43 | 129 | 26 | 103 |
| include-1000 | 162 | 440 | 30 | 410 |
| template-employee-handbook | 0.9 | 10 | 7.7 | 2.5 |
| template-gst-tax-invoice | 0.5 | 9.4 | 6.5 | 2.9 |
| template-mutual-nda | 0.7 | 11 | 11 | 0.6 |

## Server share (client-side duration vs server-side from the Hono log)

| fixture | files-all client | files-all server | project client | project server | open file client | file server | yjs first sync | save client | save server |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10 | 4.5 | 1.0 | 2.9 | 1.0 | 16 | 1.0 | 13 | 13 | 4.0 |
| prose-100 | 5.9 | 2.0 | 3.2 | 1.0 | 9.3 | 2.0 | 30 | 16 | 7.5 |
| prose-300 | 11 | 4.0 | 6.9 | 1.0 | 22 | 5.0 | 83 | 28 | 14 |
| prose-1000 | 27 | 12 | 3.6 | 1.0 | 37 | 16 | 307 | 108 | 77 |
| math-10 | 3.3 | 1.0 | 3.1 | 1.0 | 14 | 1.0 | 21 | 12 | 4.0 |
| math-100 | 4.9 | 2.0 | 3.1 | 1.0 | 16 | 2.0 | 28 | 15 | 6.0 |
| math-300 | 7.8 | 3.0 | 8.6 | 1.0 | 9.4 | 4.0 | 72 | 24 | 12 |
| math-1000 | 20 | 8.5 | 3.4 | 1.0 | 34 | 13 | 197 | 81 | 55 |
| tables-10 | 3.1 | 1.0 | 2.3 | 1.0 | 18 | 1.0 | 13 | 11 | 4.0 |
| tables-100 | 5.2 | 2.0 | 2.5 | 1.0 | 16 | 2.0 | 32 | 14 | 6.0 |
| tables-300 | 8.2 | 3.0 | 2.7 | 1.0 | 21 | 4.0 | 79 | 16 | 8.5 |
| tables-1000 | - | - | - | - | - | - | - | - | - |
| images-10 | 62 | 28 | 2.6 | 1.0 | 20 | 1.0 | 17 | 12 | 5.0 |
| images-100 | 59 | 28 | 2.6 | 1.0 | 20 | 2.0 | 29 | 16 | 8.0 |
| images-300 | 67 | 29 | 2.7 | 1.0 | 24 | 6.0 | 79 | 34 | 16 |
| images-1000 | 75 | 34 | 2.6 | 1.0 | 41 | 13 | 284 | 102 | 74 |
| include-10 | 3.3 | 1.0 | 3.1 | 1.0 | 12 | 1.0 | 18 | 12 | 4.0 |
| include-100 | 6.0 | 3.0 | 2.4 | 1.0 | 19 | 1.0 | 16 | 12 | 4.0 |
| include-300 | 12 | 6.0 | 3.1 | 1.0 | 25 | 1.0 | 18 | 12 | 4.0 |
| include-1000 | 34 | 18 | 5.0 | 2.0 | 24 | 1.0 | 18 | 7.2 | 3.0 |
| template-employee-handbook | 3.4 | 1.0 | 2.6 | 1.0 | 8.8 | 1.0 | 17 | 12 | 5.0 |
| template-gst-tax-invoice | 3.4 | 1.0 | 2.7 | 1.0 | 16 | 1.0 | 11 | 11 | 4.0 |
| template-mutual-nda | 3.4 | 1.0 | 2.6 | 1.0 | 15 | 1.0 | 15 | 11 | 4.0 |

## Native baseline

Failed: Cannot create a string longer than 0x1fffffe8 characters

## Machine load per run

| run | cache | load avg (1 min) before -> after | memory free % before -> after | compressed MB after | swapouts during run | slept / suspended | duration | outlier |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| prose-10#main1 | warm | 5.35 -> 3.41 | 37 -> 41 | 5727 | 0 | - | 79 s |  |
| prose-10#main2 | warm | 3.41 -> 2.63 | 41 -> 41 | 5710 | 0 | - | 79 s |  |
| prose-10#main3 | warm | 2.63 -> 3.06 | 41 -> 42 | 5578 | 0 | - | 79 s |  |
| prose-10#main4 | warm | 3.06 -> 3.38 | 42 -> 40 | 5779 | 0 | - | 79 s |  |
| prose-10#main5 | warm | 3.38 -> 2.96 | 41 -> 41 | 5669 | 0 | - | 79 s |  |
| prose-100#main1 | warm | 2.96 -> 4.58 | 41 -> 36 | 6546 | 0 | - | 109 s |  |
| prose-100#main2 | warm | 4.58 -> 4.48 | 36 -> 35 | 6657 | 0 | - | 106 s |  |
| prose-100#main3 | warm | 4.48 -> 3.10 | 36 -> 35 | 6556 | 0 | - | 105 s |  |
| prose-100#main4 | warm | 3.10 -> 4.18 | 36 -> 36 | 6414 | 0 | - | 106 s |  |
| prose-100#main5 | warm | 4.18 -> 3.60 | 37 -> 35 | 6663 | 0 | - | 106 s |  |
| prose-300#main1 | warm | 3.60 -> 4.96 | 36 -> 32 | 7023 | 32480 | - | 169 s |  |
| prose-300#main2 | warm | 4.96 -> 4.15 | 33 -> 35 | 6806 | 696 | - | 168 s |  |
| prose-300#main3 | warm | 4.15 -> 4.34 | 35 -> 34 | 6814 | 0 | - | 74 s |  |
| prose-1000#main1 | warm | 4.34 -> 4.69 | 35 -> 34 | 6864 | 136824 | - | 554 s |  |
| prose-1000#main2 | warm | 4.69 -> 4.24 | 35 -> 33 | 6903 | 164 | - | 126 s |  |
| math-10#main1 | warm | 4.24 -> 4.56 | 34 -> 58 | 2962 | 0 | - | 79 s |  |
| math-10#main2 | warm | 4.56 -> 6.32 | 58 -> 61 | 2478 | 0 | - | 79 s |  |
| math-10#main3 | warm | 6.32 -> 4.66 | 61 -> 62 | 2309 | 0 | - | 79 s |  |
| math-10#main4 | warm | 4.66 -> 4.09 | 63 -> 63 | 2229 | 0 | - | 79 s |  |
| math-10#main5 | warm | 4.09 -> 4.00 | 63 -> 63 | 2232 | 0 | - | 79 s |  |
| math-100#main1 | warm | 4.00 -> 4.97 | 63 -> 63 | 2322 | 0 | - | 105 s |  |
| math-100#main2 | warm | 4.97 -> 4.87 | 63 -> 62 | 2409 | 0 | - | 105 s |  |
| math-100#main3 | warm | 4.87 -> 4.52 | 63 -> 63 | 2345 | 0 | - | 105 s |  |
| math-100#main4 | warm | 4.52 -> 3.41 | 63 -> 63 | 2301 | 0 | - | 105 s |  |
| math-100#main5 | warm | 3.41 -> 2.87 | 63 -> 62 | 2508 | 0 | - | 105 s |  |
| math-300#main1 | warm | 2.87 -> 4.45 | 62 -> 52 | 3904 | 0 | - | 164 s |  |
| math-300#main2 | warm | 4.45 -> 3.27 | 53 -> 51 | 4137 | 0 | - | 164 s |  |
| math-300#main3 | warm | 3.27 -> 4.11 | 52 -> 52 | 3970 | 0 | - | 72 s |  |
| math-1000#main1 | warm | 4.11 -> 5.07 | 53 -> 36 | 6738 | 87088 | - | 473 s |  |
| math-1000#main2 | warm | 5.07 -> 4.07 | 37 -> 31 | 7430 | 2424 | - | 119 s |  |
| tables-10#main1 | warm | 4.07 -> 2.77 | 33 -> 62 | 2738 | 0 | - | 78 s |  |
| tables-10#main2 | warm | 2.77 -> 2.70 | 62 -> 65 | 2290 | 0 | - | 78 s |  |
| tables-10#main3 | warm | 2.70 -> 2.22 | 65 -> 67 | 2048 | 0 | - | 79 s |  |
| tables-10#main4 | warm | 2.22 -> 3.52 | 67 -> 66 | 2084 | 0 | - | 78 s |  |
| tables-10#main5 | warm | 3.52 -> 2.69 | 66 -> 62 | 2650 | 0 | - | 78 s |  |
| tables-100#main1 | warm | 2.69 -> 2.54 | 62 -> 52 | 4330 | 0 | - | 109 s |  |
| tables-100#main2 | warm | 2.54 -> 1.66 | 52 -> 53 | 4225 | 0 | - | 105 s |  |
| tables-100#main3 | warm | 1.66 -> 3.08 | 53 -> 52 | 4299 | 0 | - | 105 s |  |
| tables-100#main4 | warm | 3.08 -> 2.29 | 53 -> 52 | 4393 | 0 | - | 105 s |  |
| tables-100#main5 | warm | 2.29 -> 2.04 | 53 -> 54 | 4112 | 0 | - | 105 s |  |
| tables-300#main1 | warm | 2.04 -> 1.64 | 55 -> 40 | 6294 | 0 | - | 164 s |  |
| tables-300#main2 | warm | 1.64 -> 13.48 | 41 -> 41 | 6069 | 0 | - | 164 s |  |
| tables-300#main3 | warm | 13.48 -> 9.13 | 42 -> 36 | 6612 | 5100 | - | 76 s |  |
| tables-1000#main1 | warm | 9.13 -> 8.18 | 37 -> 36 | 6920 | 0 | - | 21 s | yes (load failed (compile error: unreachable)) |
| tables-1000#main2 | warm | 8.18 -> 7.84 | 37 -> 35 | 7026 | 0 | - | 20 s | yes (load failed (compile error: unreachable)) |
| tables-1000#main1r | warm | 7.84 -> 6.24 | 36 -> 35 | 7148 | 0 | - | 21 s | rerun of tables-1000#main1 |
| tables-1000#main2r | warm | 6.24 -> 5.40 | 35 -> 35 | 7095 | 0 | - | 21 s | rerun of tables-1000#main2 |
| images-10#main1 | warm | 5.40 -> 4.58 | 36 -> 56 | 3829 | 0 | - | 79 s |  |
| images-10#main2 | warm | 4.58 -> 8.46 | 56 -> 50 | 4329 | 0 | - | 79 s |  |
| images-10#main3 | warm | 8.43 -> 4.68 | 50 -> 49 | 4570 | 0 | - | 79 s |  |
| images-10#main4 | warm | 4.68 -> 4.18 | 49 -> 53 | 4270 | 0 | - | 79 s |  |
| images-10#main5 | warm | 4.18 -> 5.33 | 53 -> 54 | 4216 | 0 | - | 80 s |  |
| images-100#main1 | warm | 5.33 -> 7.18 | 54 -> 46 | 5251 | 0 | - | 104 s |  |
| images-100#main2 | warm | 7.18 -> 5.70 | 48 -> 50 | 4709 | 0 | - | 104 s |  |
| images-100#main3 | warm | 5.70 -> 3.60 | 51 -> 49 | 5007 | 0 | - | 103 s |  |
| images-100#main4 | warm | 3.60 -> 5.59 | 50 -> 46 | 5267 | 0 | - | 104 s |  |
| images-100#main5 | warm | 5.59 -> 3.95 | 48 -> 47 | 5147 | 0 | - | 104 s |  |
| images-300#main1 | warm | 3.95 -> 6.06 | 49 -> 35 | 6670 | 0 | - | 169 s |  |
| images-300#main2 | warm | 6.06 -> 5.09 | 37 -> 38 | 6529 | 0 | - | 167 s |  |
| images-300#main3 | warm | 5.09 -> 6.79 | 39 -> 41 | 5906 | 0 | - | 74 s |  |
| images-1000#main1 | warm | 6.79 -> 4.14 | 43 -> 40 | 6359 | 141628 | - | 503 s |  |
| images-1000#main2 | warm | 4.14 -> 3.00 | 40 -> 41 | 6123 | 0 | - | 115 s |  |
| include-10#main1 | warm | 3.00 -> 2.15 | 43 -> 61 | 2987 | 0 | - | 80 s |  |
| include-10#main2 | warm | 2.15 -> 2.35 | 61 -> 64 | 2527 | 0 | - | 79 s |  |
| include-10#main3 | warm | 2.35 -> 1.95 | 64 -> 66 | 2196 | 0 | - | 79 s |  |
| include-10#main4 | warm | 1.95 -> 2.23 | 66 -> 68 | 1872 | 0 | - | 79 s |  |
| include-10#main5 | warm | 2.23 -> 1.42 | 68 -> 69 | 1816 | 0 | - | 79 s |  |
| include-100#main1 | warm | 1.42 -> 2.28 | 69 -> 70 | 1640 | 0 | - | 104 s |  |
| include-100#main2 | warm | 2.28 -> 2.62 | 70 -> 70 | 1568 | 0 | - | 104 s |  |
| include-100#main3 | warm | 2.62 -> 1.64 | 70 -> 71 | 1558 | 0 | - | 104 s |  |
| include-100#main4 | warm | 1.64 -> 1.85 | 71 -> 67 | 2156 | 0 | - | 104 s |  |
| include-100#main5 | warm | 1.85 -> 1.73 | 67 -> 63 | 2772 | 0 | - | 104 s |  |
| include-300#main1 | warm | 1.73 -> 3.97 | 64 -> 52 | 4397 | 0 | - | 162 s |  |
| include-300#main2 | warm | 3.97 -> 1.74 | 54 -> 54 | 4273 | 0 | - | 162 s |  |
| include-300#main3 | warm | 1.74 -> 2.31 | 55 -> 55 | 4004 | 0 | - | 73 s |  |
| include-1000#main1 | warm | 2.31 -> 2.24 | 56 -> 37 | 6868 | 0 | - | 483 s |  |
| include-1000#main2 | warm | 2.24 -> 2.28 | 38 -> 37 | 6776 | 0 | - | 100 s |  |
| template-employee-handbook#main1 | warm | 2.28 -> 2.01 | 39 -> 59 | 3276 | 0 | - | 77 s |  |
| template-employee-handbook#main2 | warm | 2.01 -> 2.45 | 59 -> 62 | 2940 | 0 | - | 77 s |  |
| template-employee-handbook#main3 | warm | 2.45 -> 2.80 | 61 -> 64 | 2514 | 0 | - | 77 s |  |
| template-employee-handbook#main4 | warm | 2.80 -> 2.78 | 64 -> 66 | 2295 | 0 | - | 78 s |  |
| template-employee-handbook#main5 | warm | 2.78 -> 1.41 | 66 -> 66 | 2320 | 0 | - | 77 s |  |
| template-gst-tax-invoice#main1 | warm | 1.41 -> 2.71 | 66 -> 67 | 2063 | 0 | - | 69 s |  |
| template-gst-tax-invoice#main2 | warm | 2.71 -> 2.74 | 67 -> 66 | 2251 | 0 | - | 69 s |  |
| template-gst-tax-invoice#main3 | warm | 2.74 -> 2.17 | 66 -> 66 | 2249 | 0 | - | 69 s |  |
| template-gst-tax-invoice#main4 | warm | 2.17 -> 1.61 | 66 -> 67 | 2207 | 0 | - | 69 s |  |
| template-gst-tax-invoice#main5 | warm | 1.61 -> 2.42 | 66 -> 67 | 2215 | 0 | - | 69 s |  |
| template-mutual-nda#main1 | warm | 2.42 -> 2.60 | 66 -> 67 | 2223 | 0 | - | 77 s |  |
| template-mutual-nda#main2 | warm | 2.60 -> 1.70 | 66 -> 66 | 2305 | 0 | - | 77 s |  |
| template-mutual-nda#main3 | warm | 1.70 -> 2.39 | 66 -> 66 | 2276 | 0 | - | 76 s |  |
| template-mutual-nda#main4 | warm | 2.39 -> 1.86 | 66 -> 66 | 2244 | 0 | - | 76 s |  |
| template-mutual-nda#main5 | warm | 1.86 -> 1.68 | 66 -> 65 | 2424 | 0 | - | 76 s |  |
| template-employee-handbook#cold1 | cold | 2.51 -> 2.47 | 65 -> 64 | 2610 | 0 | - | 6 s |  |
| template-employee-handbook#cold2 | cold | 2.47 -> 2.43 | 64 -> 64 | 2609 | 0 | - | 4 s |  |
| template-employee-handbook#cold3 | cold | 2.43 -> 2.43 | 64 -> 63 | 2720 | 4515 | - | 607 s |  |
| prose-100#cold1 | cold | 5.04 -> 4.49 | 62 -> 58 | 3577 | 4665 | - | 10 s |  |
| prose-100#cold2 | cold | 4.49 -> 4.21 | 58 -> 55 | 3916 | 0 | - | 8 s |  |
| prose-100#cold3 | cold | 8.76 -> 8.76 | 56 -> 56 | 3785 | 0 | 260.2 s | 261 s |  |
| prose-1000#cold1 | cold | 8.76 -> 7.64 | 58 -> 54 | 4138 | 0 | - | 611 s |  |
| prose-1000#cold2 | cold | 7.64 -> 32.70 | 55 -> 41 | 5508 | 0 | 240.6 s | 265 s |  |
| prose-1000#cold3 | cold | 32.70 -> 23.61 | 46 -> 39 | 6493 | 0 | - | 24 s |  |

## Harness errors

- native: Cannot create a string longer than 0x1fffffe8 characters

## Run errors

- template-employee-handbook#cold3 load: load timed out after 300000 ms
- prose-1000#cold1 load: load timed out after 300000 ms

## Charts

- [charts/load-breakdown.svg](load-breakdown.svg)
- [charts/edit-latency-vs-pages.svg](edit-latency-vs-pages.svg)
- [charts/scroll-blank-vs-pages.svg](scroll-blank-vs-pages.svg)
