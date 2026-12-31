# LaTeX import

Someone brings a `.tex` file, or a zip of a LaTeX project, and gets a new project in Typst that compiles in the editor, reads like the original and is pleasant to edit. The button is "Import LaTeX" on the documents page, which sends the file to `POST /api/projects/import-latex`. If something didn't convert, the page lists it before the document opens.

Every `.tex` file of a zip ends up in the project, at its path. A zip can hold several documents: versions for different venues, or a supplement. They all go into the one project, which shows the main one; the report names the others, and "Set as main file" in the file list shows one of them. Files that no document reads, such as an old introduction, are converted too and included nowhere.

## Build or reuse

We write our own converter. What was compared:

| | Licence | What it is | On ten development papers |
|---|---|---|---|
| Pandoc 3.15 | GPL-2.0-or-later | Haskell program, 38 MB download | Good prose, and it expands the author's macros. None of the ten compiled: six refer to labels the output never defines (most are works that only the `.bbl` has), one refers to an equation Typst can't refer to, two name a file that isn't there, and one paper gave no output. Formulas it can't read stay as TeX. |
| Tylax 0.3.8 | Apache-2.0 | Rust, built on MiTeX's parser | Fast. One of the ten compiled, with 2% of the paper's words, because it doesn't follow `\input`. The others stopped at LaTeX left in the Typst. It doesn't convert bibliographies. |
| MiTeX | Apache-2.0 | Rust and WebAssembly, a Typst package | Meant to show LaTeX formulas inside Typst. Its output depends on the package's helper functions, so it isn't Typst a person would edit. Not run on papers. |
| tex2typst (JavaScript) | Apache-2.0 | Formulas only | Not run on papers. |
| tex2typst-rs, Latex2Typst | GPL-3.0 | Formulas only | Ruled out by licence. |

Our converter compiled all ten. That comparison favours it, because it was written against these papers.

**Pandoc as a separate program.** This repository is proprietary, so GPL code can't be linked in or copied. Running an unmodified `pandoc` program and exchanging files with it is normally treated as using a separate work, so it wouldn't put our code under the GPL. Shipping the binary in our Docker image is distributing it, though: the image would have to carry the licence text and the matching source or an offer of it. It would also add a large binary that reads untrusted input on the server, and we would still have to repair its output (bibliographies, figures, unresolved references) without control over its parser. That is most of the work of a converter.

## Where it runs

On the server, in Rust, as its own crate (`rust-server/latex`) with no dependencies.

- **Safety.** The input is untrusted either way. Rust gives memory safety, the crate has no file, network or process access (it maps a list of files in memory to another list), and it works under fixed limits. TeX is never run.
- **Checks already there.** Zip checks, the storage quota, the write budget and guest limits live on the server. A browser converter would need its result uploaded through them anyway.
- **Bundle size.** Nothing is added to the web app.
- **Cost.** A conversion is CPU work on a small machine. It shares the import slot, so one runs at a time, and it has a deadline.
- **A process of its own.** The server runs its own binary again for each conversion, as the collaboration workers do, with a memory limit and a deadline. A mistake in the converter then costs one import and not the server.

The crate has no dependencies, so it could be compiled to WebAssembly later.

## What comes out

- The document, in the files it had: `paper.tex` becomes `paper.typ`, and an `\input{sections/intro}` becomes `#include "sections/intro.typ"`. Plain Typst markup: headings, `@label` references, `$ ... $` formulas, `#figure`, `#table`.
- `template.typ`: the page set-up, the few functions Typst has no built-in for (title block, theorem, proof, algorithm), and the document's own operators and statements. Only the parts the document uses are written. Every file of the document imports it.
- `references.bib`: the entries the paper cites, cleaned up so that Typst's strict parser accepts them. A `.bbl` with no `.bib` becomes a reference list in the document.
- The images the documents use.
- `.tex` files that couldn't be converted, or that hold only macros and are read by no document, as they were.
- `import-report.md`: what didn't convert, with file and line.

Choices:

- **The author's macros are expanded.** `\R` becomes `RR`. Operators from `\DeclareMathOperator` become `#let` definitions, because that is how one would write them in Typst. An included file sees only what it imports, so these are in `template.typ`.
- **A file stays a file when it holds whole paragraphs of the text.** One that is read inside a paragraph, a table, a box or a figure is written out there; the report names it if it is long. So is the second reading of a file that comes out differently from the first. A file of macros has no text and leaves no file. The document is still converted as one, so labels, numbers and macros work across files.
- **Documents share what comes out the same.** There is one `template.typ`. Where a document's numbering differs from the main one's, it tells `paper` so; where it has another operator or statement by the same name, the files that use it define it themselves. A section that comes out differently in the second document gets a copy, `intro-supplement.typ`. The documents share `references.bib` unless two entries with one key differ, or an entry has the name of another document's label.
- **A file that no document reads is converted as the end of a document**: the one in the nearest folder around it, or else the main one, with its macros, labels and bibliography. The documents never refer to such a file. What only it cites is added to `references.bib`, which changes no document: Typst lists only what is cited. If the document lists its whole bibliography, or the entry has the name of one of its labels, the citation is marked as unconverted. Its title and authors are written as text. A `subfiles` part that no document reads is treated the same way. A file without a class that reads a document (`\\def\\long{1}\\input{main}`) is a document.
- **`\appendix` goes before the file that starts with it**, because `#show: appendix` ends with its file. A file with `\appendix` further on is written out if others follow it. An appendix that starts with `\subsection` is lettered from there: A and A.1, where LaTeX has a zero or nothing for the missing section.
- **An equation is numbered when it has a label.** Typst numbers all display equations or none; a rule in the template ties the number to the label. Numbered LaTeX equations with no label get one.
- **`align` gets one number per block**, since Typst has no per-line numbers. If the text refers to several lines, the block is split after each of them so that every reference has its own number.
- **"Figure~\ref{x}" becomes `@x`** and "Fig.~\ref{x}" becomes `@x[Fig.]`, so the word and number stay together.
- **The page is as large as in LaTeX.** The sizes come from the class (article, report, book, the AMS classes, IEEEtran, acmart, llncs, svjour3, elsarticle, revtex4, mnras), from `geometry`, `fullpage`, `a4wide` and `usenix`, and from the lengths the paper or a `.sty` with it sets (`\textwidth`, `\topmargin` and so on). `margin`, `column-gap` and `size` are arguments of `paper`. What can't be read, or is set only under a condition, leaves the margins of the template. A journal's smaller page is put in the middle of the paper, left and right pages have the same margins, and lines are set a little wider apart than in LaTeX.
- **A size is kept for lines that stand alone**, such as a title in `{\LARGE ...\par}`. Within a line, `\large` is dropped.
- **A title page without `\title` stays in its order**, with the abstract below it. A `\footnotetext` goes to its `\footnotemark`.
- **An array with lines around it, or with several across, is a table in the formula**, `#ruled(table(...))`. Typst's `mat` only draws lines inside. Other arrays stay `mat`.
- **A line with high or deep indices gets more space**, because Typst doesn't count them when it sets the distance to the next line.
- **Text in boxes isn't justified.** Boxes often hold protocols, whose long formulas would leave wide gaps between the words.
- **`\newpage`, `\clearpage`, `\eject` and `\pagebreak` end the page**, or the column for `\newpage` and `\eject` in two columns. Typst can't do that in a box, a list or a float, so there they only end the paragraph. A `\pagebreak` in the middle of a paragraph is left out.
- **A figure taller than the page gets smaller text, down to three quarters, or smaller pictures.** Typst never breaks a floating figure: it draws what doesn't fit over the rest. If that isn't enough, it breaks: where it is written when it is one column wide, on pages of its own when it is as wide as two. The template measures this, so it holds after an edit too. In two columns, a figure higher than 40% of a column doesn't float either, because Typst doesn't check whether it fits below a title or a wide figure. One as wide as the page that takes more than 85% of its height gets a page of its own, unless it has a footnote.
- **`figure*` is as wide as the page**, with a caption or without. In a list or a box Typst can't do that, so the figure comes after the list or box.
- **A formula wider than its column is made smaller**, and its number with it. TeX lets it run over the margin.
- **A table that looks wider than its column gets smaller text**, `text(size: 0.85em, table(...))`, down to seven tenths, and less if it is higher than the page too. The width is a guess from the letters, so that nothing has to be measured at each compile. A cell that wraps anyway doesn't count: one that spans columns, or is over half as wide as the column. Columns with widths of their own (`p{8cm}`) keep them.
- **A numbered formula in a heading loses its number**, and a reference to it names the section. The table of contents repeats the heading, and Typst stops at a label that is there twice.
- **A list that is wide for its column is cut after its commas**: `$(a, b, c, d)$` becomes `$\(a,$ $b,$ $c,$ $d\)$`. Typst doesn't break a formula in brackets, and with one wider than the line it doesn't break the paragraph at all. Only a plain list with three commas or more is cut: not in a formula with a fraction, a matrix, a sum, a line break, code, or a bracket closed by another kind, as in `[0, n)`; not a list with brackets in it that hold something like `x_i^2`; and not in a table. The width is a guess from the letters; shorter lists stay as they are.
- **`.tex` line breaks are kept** inside paragraphs. TeX comments are left out.

### What can't be converted

Nothing is dropped silently. A construct the converter doesn't know (a `tikzpicture`, say) stays in place as `#unconverted(...)`, holding the original source; it shows as a marked box on the page, and it is listed in the report. EPS figures can't be shown by Typst: the report says so, and a marked box takes its place.

### The output must compile

Typst stops at the first error, so the converter only writes what it can vouch for: names from a table checked against Typst 0.14.2, references whose label it has written itself, bibliography entries it has parsed and rewritten, images whose header it has checked. Anything else becomes quoted text or an `#unconverted` box. The browser compiler the web app pins contains the same Typst version, 0.14.2.

## How the converter works

1. **Reader.** Turns files into TeX tokens on demand, so `verbatim` can read raw characters. `\input` pushes a file on a stack.
2. **Expander.** Runs the author's `\newcommand`, `\def`, `\let`, `\newenvironment`, simple conditionals and loops over a list (`\@for`, `\@tfor`, `\forcsvlist`, `\docsvlist`). From `.sty` and `.cls` files in the project it takes only plain definitions, not the ones that redo LaTeX's own commands, and the sizes of the page.
3. **Parser.** Builds a small document tree, in which a file that is read is a node. Formulas become Typst strings as they are read.
4. **Writer.** Writes the main document, then the others, then the files that none of them reads. Resolves labels and citations, then writes Typst. Paths are written from the top of the project and made relative when it is known which file they end up in. Escaping depends on the neighbouring text, so it happens here and nowhere else.

## Limits

| | |
|---|---|
| Upload, file count, file size, total size, path checks | the zip import's (`routes/project_zip.rs`), except for `.bib` files; the sizes again for the result |
| LaTeX source | 4 MB in all, without the `.bib` files |
| `.bib` files | 64 MB for one, and for all that the document uses; for guests, the zip import's 5 MB |
| Imports at once | the zip import's slot, and one conversion for each user |
| Nesting of groups, environments, conditionals and files | fixed depth |
| Macro expansions, tokens read or copied, output size | fixed counts |
| Time | one deadline for the whole upload, checked in every step |
| The other documents and the files that nothing reads | each may use half of what the ones before it left of the time, the tokens and the expansions. The project may hold 2,000 files and the zip import's total. What fails or doesn't fit stays in LaTeX, and the report says so |
| Stack | nested constructs are counted and stop at a fixed depth; the conversion runs on a thread with a 32 MB stack, in its own process |
| That process | 1 GiB of address space and 30 seconds of CPU time, kept by the kernel |

Fields share large bibliographies: the one cryptographers use is 32 MB. Only the entries cited are kept, and a file the document doesn't use isn't read. In the conversion's process, a made-up one of 32 MB takes 0.4 s and 130 MB of memory, and one of 64 MB takes 1 s and 260 MB, or 450 MB if it isn't UTF-8. The slowest hostile one took 13 s. More than 64 MB would come close to the process's 1 GiB.

Paths in `\input` and `\includegraphics` are looked up in the list of uploaded files, next to the document first, then from the top, then next to the file that names them. The converter never opens a path.

## Test corpus

`rust-server/latex/corpus/fetch.py` holds the rule and downloads the papers; `ids.tsv` lists them. Papers are never committed.

- 25 arXiv categories in maths, physics, computer science, statistics, biology and economics, times four bands of years between 2009 and 2025: 100 slots.
- For each slot, a hash of the category and band picks a month. The first paper submitted from then on whose main category matches and whose source is LaTeX is taken.
- In each band 15 slots are for development and 10 are held out: 60 and 40. A hash of the slot decides, so the split was fixed before any paper was opened.
- The held-out papers are run once, when the converter is finished.

The final measurement, on 25 December 2026 with the converter as merged in 345d1517 (#115):

| | 60 development papers | 40 held-out papers |
|---|---|---|
| Converted | 60 | 40 |
| Compiled by the command-line Typst, which reads the files from disk | 60 | 39 |
| Compiled in the app: imported through the route, then given to the browser's compiler | 59 | 39 |
| Words kept: median, 10th percentile, lowest | 99.0%, 96.1%, 50.0% (a paper in which the count finds two words; the next is 86.4%) | 99.3%, 95.2%, 69.9% |
| References to nothing | 12 | 28, in one paper |
| Citations of nothing | 3 | 89, of which 87 in one paper |
| Marked leftovers | 215 in 26 papers | 557 in 24 papers |

The first count is of the converter alone and was the held-out papers' first run. The second was made a few hours later with the same converter, after #125. The development paper it lacks is 36 MB as a zip, over the upload limit of 10 MB. Before #125 the server kept PDF figures from the browser's compiler, and only 37 and 23 papers would have compiled in the app. A test now takes a paper through the whole way.

The paper that didn't compile had a label of the author's that turned into a name the converter gives to equations without one. The 87 citations were in a list made with `mciteplus`, which wasn't read. The 28 references point to lines of code listings. The paper with 69.9% has a supplement that is a document of its own; it was named in the report and not converted then. The first two were fixed after this measurement, with small examples written for the tests. A review of the converter ran the held-out papers again on 25 December 2026, only to see whether a conversion fails, and none did. Nothing was changed because of it. No later run on them is a held-out result.

## Known gaps

Left out on purpose, to keep the converter small. The first group stays in the output as a marked box with its source; the second is converted but looks different.

- `tikzpicture`, `picture` and other drawings; EPS images; a few commands that only one test paper used.
- References to a line of a code listing.
- Theorems with their own numbering scheme (`\thetheorem` set to letters) are numbered 1, 2, 3.
- Rows of boxes can be wider than the page, and so can a table of many columns.
- A caption with no figure around it (`\captionof`) gets one made for it. In a list inside a figure, in a footnote or in a table cell it doesn't, and loses its number.
- A picture over 5 MB is not given to the browser's compiler. The compile stops with a message that names the pictures left out and the limit.
- A picture file with the right header and damaged content stops the compile. Finding that out would need a decoder for each format.
- The journal's look isn't copied: one template is used for all classes, with one or two columns as in the original.
