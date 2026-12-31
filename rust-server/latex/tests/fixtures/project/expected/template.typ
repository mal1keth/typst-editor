// Page set-up and helpers for the document. Change the look of the paper here.
#let equation-number = "(1)"
#let section-number(at, n) = [#n]

// An entry of the reference list. Its label, after it, is what `@key` cites.
#let reference(author: none, year: none, body) = figure(kind: "reference", supplement: [#metadata((author: author, year: year))], numbering: "1", outlined: false, {
  if author == none [\[#context counter(figure.where(kind: "reference")).display()\]~]
  body
})
#let cite-parts(el) = {
  let n = el.counter.at(el.location()).first()
  let own = el.supplement.fields().at("value", default: (author: none, year: none))
  (number: n, author: own.author, year: own.year)
}
#let cite-text(el, extra) = {
  let c = cite-parts(el)
  if c.author == none [\[#c.number#extra\]] else [(#c.author, #c.year#extra)]
}
// The authors as part of the sentence: Smith (2010).
#let cite-prose(target, ..extra) = context {
  let c = cite-parts(query(target).first())
  let extra = extra.pos().map(e => [, #e]).join()
  link(target, if c.author == none [\[#c.number#extra\]] else [#c.author (#c.year#extra)])
}
#let cite-author(target, ..extra) = context link(target, (cite-parts(query(target).first()).author, ..extra.pos()).join[, ])
#let cite-year(target, ..extra) = context link(target, (cite-parts(query(target).first()).year, ..extra.pos()).join[, ])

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
  show figure.where(kind: "reference"): it => block(width: 100%, above: 0.65em, below: 0.65em, align(start, it.body))
  show ref: it => {
    let el = it.element
    if el == none { return it }
    let at = el.location()
    let word(default) = {
      let word = if it.supplement == auto { default } else { it.supplement }
      if word not in (none, []) [#word~]
    }
    if el.func() == figure and el.kind == "reference" {
      let extra = if it.supplement not in (auto, none, []) [, #it.supplement]
      return link(at, cite-text(el, extra))
    }
    it
  }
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
