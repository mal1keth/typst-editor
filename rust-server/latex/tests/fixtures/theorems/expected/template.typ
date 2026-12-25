// Page set-up and helpers for the document in main.typ. Change the look of the paper here.

// The number `n` of the section at `at`: 2.1, or A.1 in an appendix.
#let section-number(at, n) = {
  let above = query(selector(heading).before(at)).filter(h => h.numbering != none)
  let style = if above.len() > 0 and above.last().numbering == "A.1" { "A.1" } else { "1.1" }
  numbering(style, counter(heading).at(at).first(), n)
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
  columns: 1,
  title-page: false,
  size: 10pt,
  body,
) = {
  set document(title: title)
  set page(paper: paper, columns: columns, numbering: "1", margin: if columns == 1 { (x: 1.1in, y: 1in) } else { (x: 0.75in, y: 1in) })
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
  set table(stroke: 0.5pt, inset: (x: 5pt, y: 3pt))
  show link: it => if type(it.dest) == str { text(fill: rgb("#1a4f8b"), it) } else { it }
  show figure: set block(breakable: true, above: 1.5em, below: 1.5em)
  show figure.where(kind: table): set figure.caption(position: top)
  show figure.caption: set text(size: 0.9em)
  set heading(numbering: "1.1")
  // These counters restart with each section.
  show heading.where(level: 1): it => {
    counter(figure.where(kind: "theorem")).update(0)
    it
  }
  show selector.or(figure.where(kind: "theorem"), figure.where(kind: "theorem-definition")): it => block(width: 100%, above: 1em, below: 1em, align(start, it.body))
  show ref: it => {
    let el = it.element
    if el == none { return it }
    let at = el.location()
    let word(default) = {
      let word = if it.supplement == auto { default } else { it.supplement }
      if word not in (none, []) [#word~]
    }
    if el.func() == figure and el.numbering == in-section {
      let n = el.counter.at(at).first()
      return link(at, word(el.supplement) + section-number(at, n))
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

// A theorem-like block. Those of the same `kind` share one counter.
#let theorem-like(name, kind: "theorem", numbering: "1", upright: false) = (title: none, body) => figure(
  kind: kind,
  supplement: name,
  numbering: numbering,
  outlined: false,
  {
    let number = if numbering != none [~#context counter(figure.where(kind: kind)).display(numbering)]
    [*#name#number*#if title != none [ (#title)]*.*#h(0.5em)]
    if upright { body } else { emph(body) }
  },
)

#let proof(title: [Proof], body) = block(width: 100%, [_#title._#h(0.5em)#body#h(1fr)$square.stroked$])

// An algorithm written as a nested list; its lines are numbered through.
#let steps(body) = {
  set align(start)
  set par(first-line-indent: 0em, justify: false)
  let line = counter("step")
  line.update(0)
  set enum(full: true, numbering: (..n) => line.step() + context line.display(), spacing: 0.6em)
  block(width: 100%, stroke: (y: 0.5pt), inset: (y: 0.6em), body)
}

// Marks what the import could not convert; the LaTeX source is kept in it.
#let unconverted(source) = {
  let source = if type(source) == str { source } else { source.text }
  let lines = source.split("\n")
  let shown = lines.slice(0, calc.min(lines.len(), 12)).join("\n")
  if lines.len() == 1 and source.len() < 80 {
    return highlight(fill: rgb("#fde2b3"), text(font: "DejaVu Sans Mono", size: 0.8em, fill: rgb("#7a3e00"), source))
  }
  block(width: 100%, fill: rgb("#fff4e0"), stroke: 0.5pt + rgb("#d98200"), inset: 8pt, breakable: true, {
    set align(start)
    set par(first-line-indent: 0em, justify: false)
    set text(fill: rgb("#7a3e00"))
    text(size: 0.8em)[*Not converted from LaTeX*]
    linebreak()
    text(font: "DejaVu Sans Mono", size: 0.7em, shown)
    if lines.len() > 12 { linebreak() + text(size: 0.8em)[… #(lines.len() - 12) more lines in the source] }
  })
}
