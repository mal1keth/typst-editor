# The arXiv test corpus

The converter is measured on papers from arXiv. The papers themselves are not in this repository,
and neither are passages from them; `ids.tsv` lists which ones were used.

## Which papers

Fixed before any paper was opened:

- 25 arXiv categories and four bands of years, one paper for each pair, so 100 papers.
- For each pair, a hash of its name picks a month in the band. The paper is the first one submitted
  from that month on whose primary category matches and whose source is LaTeX (not PDF only, not
  over 60 MB).
- For each band, a hash of band and category puts 15 of the 25 categories in the development half
  and 10 in the held-out half. A paper's half is therefore known before it is downloaded.

The converter was written against the development half. The held-out half is converted once, when
the converter is finished. A run on it after that is not a held-out result.

`fetch.py` does this. It keeps one connection, waits between requests, and stops for good at the
first answer that isn't the file or a 404.

## Running it

    python3 -I corpus/fetch.py <corpus dir> corpus/ids.tsv
    cargo build --release -p latex-import --example convert
    python3 -I corpus/run.py <corpus dir> corpus/ids.tsv dev <path to the convert binary>

`run.py` needs `typst` 0.14.2 and `pdftotext`. It never runs anything that came with a paper, and
no TeX.

## What is measured

- **converts**: the converter gives a project instead of an error.
- **compiles**: Typst 0.14.2 makes a PDF of it without errors.
- **kept**: the share of the source's words that are in that PDF. The script finds the words with
  its own rough reading of the LaTeX (comments, formulas, commands and their options taken out), so
  the converter doesn't grade itself. Words count as often as they occur. The reading is not exact;
  a perfect conversion scores about 0.98 to 1.
- **refs**, **cites**: references and citations that point to nothing. Some are broken in the paper too.
- **marked**: pieces left in the output as `#unconverted(...)`.
- **over**, **off**: words of three letters or more that stand on another word, and that are off the
  page. Pictures aren't looked at.
- **out**: lines that go past the sides of their column by more than 10pt, tables among them. What
  is as wide as two columns isn't counted.
- **ms**: time for the conversion alone.

CI doesn't use any of this. It runs the fixtures in `tests/fixtures`, which were written for it.
