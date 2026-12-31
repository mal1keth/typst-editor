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
  section-numbering: "I.A.1",
  // What starts again with each section.
  restart: (math.equation,),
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
  // Typst draws a float that is taller than the page over itself. So its text gets a little smaller,
  // or its pictures do. If that isn't enough, it breaks over pages: where it is written when it is as
  // wide as a column, else on pages of its own.
  show figure: it => {
    if it.placement == none { return it }
    let parts = if it.kind == table { (it.caption, it.body) } else { (it.body, it.caption) }
    let whole = parts.join(v(it.gap, weak: true))
    let shown((size, share)) = pad(x: (100% - share) / 2, align(center, text(size: size, whole)))
    let smaller = (0.95em, 0.9em, 0.85em, 0.8em, 0.75em).map(size => (size, 100%))
    let narrower = if it.kind == table { () } else { (90%, 80%, 70%, 60%, 50%, 40%, 30%, 20%).map(share => (1em, share)) }
    context {
      let height = page.height - margin.top - margin.bottom - 2em.to-absolute()
      let in-column = columns == 2 and it.scope == "column"
      let width = page.width - margin.left - margin.right
      if in-column { width = (width - column-gap) / 2 }
      let need(look) = measure(width: width, shown(look)).height
      let full = need((1em, 100%))
      let looks = if full <= height { ((1em, 100%),) } else if full < 2 * height { smaller + narrower } else { narrower }
      let look = looks.find(look => need(look) <= height)
      if look == none { return if columns == 2 and not in-column { page(columns: 1, whole) } else { block(width: 100%, align(center, whole)) } }
      // Typst checks whether a float fits below a title or a wide figure only in the first column.
      // So a high one is a block, which moves on to the next column when it has a height.
      // One that leaves only a few lines below it has the page for itself, unless a footnote needs them.
      if not in-column and need(look) > 0.85 * height and not repr(whole).contains("footnote(") {
        return place(it.placement, scope: it.scope, float: true, block(height: height + 2em.to-absolute(), align(horizon, shown(look))))
      }
      if in-column and need(look) > 0.4 * height { return block(height: need(look), breakable: false, shown(look)) }
      if look == (1em, 100%) { it } else { place(it.placement, scope: it.scope, float: true, shown(look)) }
    }
  }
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
  // An equation is numbered when it has a label.
  set math.equation(numbering: if math.equation in restart { equation-number } else { "(1)" })
  show math.equation.where(block: true): it => {
    if it.numbering == none or it.has("label") { return it }
    counter(math.equation).update(n => n - 1)
    math.equation(block: true, numbering: none, it.body)
  }
  show heading.where(level: 1): it => {
    for what in restart { counter(what).update(0) }
    it
  }
  show ref: it => {
    let el = it.element
    if el == none { return it }
    let at = el.location()
    let word(default) = {
      let word = if it.supplement == auto { default } else { it.supplement }
      if word not in (none, []) [#word~]
    }
    if el.func() == math.equation and el.numbering != none {
      let n = counter(math.equation).at(at).first()
      let number = if el.numbering == equation-number { [(#section-number(at, n))] } else { numbering(el.numbering, n) }
      return link(at, word(none) + number)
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

// Everything after `#show: appendix` is lettered: from its subsections when it has no sections.
#let appendix(body) = {
  counter(heading).update(0)
  set heading(numbering: (..n) => numbering("A.1", ..n.pos().filter(n => n > 0)), supplement: [Appendix])
  body
}
