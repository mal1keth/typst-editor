// Page set-up and helpers for the document. Change the look of the paper here.
#let equation-number = "(1)"
#let section-number(at, n) = [#n]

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
  // A table wider than its column gets smaller, but not under 7pt. A cell over half as wide wraps instead.
  show table: it => layout(space => {
    let width = measure({ show table.cell: c => context if measure(c.body).width < space.width / 2 { c }; it }).width
    if width <= space.width { it } else { text(size: calc.min(text.size, calc.max(7pt, text.size * (space.width / width))), it) }
  })
  // A formula wider than its column gets smaller.
  show math.equation.where(block: true): it => layout(space => {
    let width = measure(it).width
    if width <= space.width { it } else { text(size: 1em * (space.width / width), it) }
  })
  // A line whose formula has high or deep indices gets the space that keeps them off its neighbours,
  // from an empty box after the formula. 0.2em of it is there already.
  show math.equation.where(block: false): it => it + context {
    let beyond(baseline) = {
      let line = measure({ set par(leading: 0pt); it + box(height: 20em, baseline: baseline) })
      calc.max(0pt, line.height - 20.2em.to-absolute())
    }
    let (above, below) = (beyond(20em), beyond(0em))
    if above > 0.8em.to-absolute() or below > 0.3em.to-absolute() { sym.wj + box(height: above + below, baseline: below) }
  }
  set heading(numbering: section-numbering)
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

// A table in a formula: an array with lines around it. Its middle is at the height of a minus sign.
#let ruled(table) = box(baseline: 50% - 0.25em, {
  // With no space between lines, Typst gives each formula all of its height.
  set par(leading: 0pt)
  table
})
