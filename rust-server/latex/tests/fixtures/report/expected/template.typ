// Page set-up and helpers for the document. Change the look of the paper here.

// The number `n` of the section at `at`: 2.1, or A.1 in an appendix.
#let section-number(at, n) = {
  let above = query(selector(heading).before(at)).filter(h => h.numbering != none)
  let section = counter(heading).at(at)
  if above.len() > 0 and type(above.last().numbering) == function {
    numbering("A.1", section.find(n => n > 0), n)
  } else { numbering("1.1", section.first(), n) }
}
#let in-section(n) = section-number(here(), n)
#let equation-number(n) = [(#section-number(here(), n))]

#let paper(
  title: none,
  authors: (),
  affiliations: (),
  date: none,
  abstract: none,
  keywords: none,
  paper: "us-letter",
  margin: (left: 1.1in, right: 1.1in, top: 1in, bottom: 1in),
  columns: 1,
  column-gap: 0.28in,
  title-page: false,
  size: 10pt,
  section-numbering: "1.1",
  // What starts again with each section.
  restart: (figure.where(kind: image), figure.where(kind: table)),
  body,
) = {
  set document(title: title)
  set page(paper: paper, columns: columns, numbering: "1", margin: margin)
  set std.columns(gutter: column-gap)
  set text(font: "New Computer Modern", size: size)
  set par(justify: true, first-line-indent: 1.2em, spacing: 0.65em)
  set enum(full: true, numbering: (..n) => {
    let n = n.pos()
    numbering(("1.", "(a)", "i.", "A.").at(calc.min(n.len(), 4) - 1), n.last())
  })
  show heading: set block(above: 1.4em, below: 0.8em)
  show heading.where(level: 1): set text(size: 1.1em)
  show raw.where(block: true): set text(size: 0.9em)
  show list: set block(above: 0.9em, below: 0.9em)
  show enum: set block(above: 0.9em, below: 0.9em)
  show terms: set block(above: 0.9em, below: 0.9em)
  show quote.where(block: true): set block(above: 1em, below: 1em)
  show raw.where(block: true): set block(above: 1em, below: 1em)
  show math.equation.where(block: true): set block(above: 0.9em, below: 0.9em)
  set table(stroke: 0.5pt, inset: (x: 0.5em, y: 0.3em))
  show link: it => if type(it.dest) == str { text(fill: rgb("#1a4f8b"), it) } else { it }
  show figure: set block(breakable: true, above: 1.5em, below: 1.5em)
  show figure.where(kind: table): set figure.caption(position: top)
  show figure.caption: set text(size: 0.9em)
  set heading(numbering: section-numbering)
  show heading.where(level: 1): it => {
    for what in restart { counter(what).update(0) }
    it
  }
  let in-sections = figure.where(kind: image) in restart
  show figure.where(kind: image): set figure(numbering: in-section) if in-sections
  show figure.where(kind: table): set figure(numbering: in-section) if in-sections
  if title != none or authors.len() > 0 or date != none {
    let head = align(center, {
      set par(justify: false)
      v(1em)
      if title != none { text(size: 1.6em, weight: "bold", hyphenate: false, title) }
      v(0.6em)
      set par(first-line-indent: 0em)
      let whole = if title-page { it => it } else { box }
      authors.map(a => whole({
        a.name
        if a.at("marks", default: none) != none { super(a.marks) }
        if a.at("email", default: none) != none { footnote(numbering: "*", raw(a.email)) }
      })).join(", ")
      if affiliations.len() > 0 {
        v(0.3em)
        set text(size: 0.9em)
        affiliations.map(a => {
          if a.at("mark", default: none) != none { super(a.mark) }
          a.text
        }).join(linebreak())
      }
      if date != none { v(0.3em) + date }
      v(1em)
    })
    if columns == 1 { head } else if title-page { page(columns: 1, head) } else { place(top + center, scope: "parent", float: true, head) }
    counter(footnote).update(0)
  }
  if abstract != none {
    show: block.with(width: 100%, inset: (x: if columns == 1 { 2.5em } else { 0em }), below: 1.5em)
    set text(size: 0.95em)
    align(center, strong[Abstract])
    abstract
    if keywords != none { parbreak() + [*Keywords:* #keywords] }
  } else if keywords != none [*Keywords:* #keywords]
  body
}
