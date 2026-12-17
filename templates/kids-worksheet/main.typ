// Kids' maths worksheet
//
// Fill in the blocks below: the title, the ten sums, the counting cards and
// the row of shapes to colour in. Change the colours dict to restyle the
// whole sheet. The layout after the blocks only reads these values, so you
// should not need to edit it. All names, places and numbers here are made up.
//
// Sums are written as (first number, "+" or "-", second number, card colour).
// The card colour is one of "red", "blue", "green" or "yellow".

// ---------------------------------------------------------------------------
// Title and notes

#let sheet = (
  title: "Maths fun!",
  subtitle: "Adding, taking away and counting · Ages 6 to 8",
  name-label: "Name",
  date-label: "Date",
  page-note: "Turn over for counting and colouring!",
)

// ---------------------------------------------------------------------------
// Section 1: sums (additions on the left, take-aways on the right)

#let section1 = (
  title: "Add and take away",
  instruction: "Write the answer in the box.",
  sums: (
    (3, "+", 4, "red"),
    (9, "-", 2, "blue"),
    (5, "+", 5, "green"),
    (8, "-", 3, "red"),
    (6, "+", 7, "yellow"),
    (12, "-", 4, "green"),
    (8, "+", 9, "blue"),
    (15, "-", 6, "yellow"),
    (7, "+", 6, "red"),
    (20, "-", 8, "blue"),
  ),
)

// ---------------------------------------------------------------------------
// Section 2: counting cards (shape is "circle", "triangle" or "square")

#let section2 = (
  title: "Count and write",
  instruction: "How many are there?",
  cards: (
    (shape: "circle", count: 7, tint: "red"),
    (shape: "triangle", count: 5, tint: "yellow"),
    (shape: "square", count: 9, tint: "blue"),
  ),
)

// ---------------------------------------------------------------------------
// Section 3: shapes to colour in (circle, square, triangle or star)

#let section3 = (
  title: "Colour the shapes",
  instruction: "Colour the circles red and the squares blue.",
  key-circle: "red",
  key-square: "blue",
  shapes: ("circle", "square", "triangle", "square", "circle", "star"),
)

#let reward = (
  title: "How did you do?",
  text: "Colour one star for every part you finished, and two more for trying hard.",
  tilts: (-8, 6, -4, 8, -6),         // one star each, in degrees
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  paper: rgb("#FFFFFF"),
  ink: rgb("#22305A"),               // all text and outlines
  muted: rgb("#5A6485"),             // instructions
  red: rgb("#E23D3D"),
  blue: rgb("#2F6FDE"),
  green: rgb("#1F8A45"),
  yellow: rgb("#FFC928"),            // title banner
  red-tint: rgb("#FFD9D2"),
  blue-tint: rgb("#D6E6FF"),
  yellow-tint: rgb("#FFEFAE"),
  green-tint: rgb("#D5F0DC"),
)

// ---------------------------------------------------------------------------
// Layout: reads only the values above

#set page(paper: "a4", margin: 14mm, fill: colours.paper)
#set text(font: "Noto Sans", lang: "en", size: 12pt, weight: "regular", fill: colours.ink)
#set par(spacing: 0pt, leading: 0.6em)

#let ink = colours.ink
#let outline = stroke(paint: ink, thickness: 2.2pt, join: "round", cap: "round")
#let dashed = stroke(paint: ink, thickness: 2.2pt, join: "round", dash: (6pt, 5pt))
#let dotted = stroke(paint: ink, thickness: 1.6pt, cap: "round", dash: (0pt, 5pt))
#let bold(size, body, fill: ink) = text(size: size, weight: "bold", fill: fill, body)

// Shapes. Each fits a box of its own size; strokes are drawn on top.
#let star(r, fill: white, stroke: outline) = {
  let pts = ()
  for i in range(10) {
    let rad = if calc.rem(i, 2) == 0 { r } else { 0.45 * r }
    let a = -90deg + i * 36deg
    pts.push((r * 1mm + rad * 1mm * calc.cos(a), r * 1mm + rad * 1mm * calc.sin(a)))
  }
  box(width: 2 * r * 1mm, height: 2 * r * 1mm, polygon(fill: fill, stroke: stroke, ..pts))
}
#let disc(r, fill: white, stroke: outline) = circle(radius: r * 1mm, fill: fill, stroke: stroke)
#let sq(w, h, radius: 0, fill: white, stroke: outline) = rect(width: w * 1mm, height: h * 1mm, radius: radius * 1mm, fill: fill, stroke: stroke)
#let tri(w, h, fill: white, stroke: outline) = polygon(fill: fill, stroke: stroke, (0mm, h * 1mm), (w * 0.5mm, 0mm), (w * 1mm, h * 1mm))

#let answer-box(w, h) = rect(width: w * 1mm, height: h * 1mm, radius: 4mm, fill: colours.paper, stroke: outline)

#let section-header(n, tint, title, instruction) = {
  block(height: 10.4mm, {
    place(top + left, circle(radius: 5.2mm, fill: colours.at(tint), stroke: outline, inset: 0pt, align(center + horizon, bold(18pt, str(n), fill: white))))
    pad(left: 13.9mm, top: 2.8mm, {
      bold(19pt, title)
      h(3mm)
      text(size: 12pt, fill: colours.muted, instruction)
    })
  })
  v(4mm)
}

// Title banner, 182 x 38.5 including the hard blue shadow
#let banner() = box(width: 182mm, height: 38.5mm, {
  place(dx: 2.5mm, dy: 2.5mm, rect(width: 179.5mm, height: 36mm, radius: 8mm, fill: colours.blue))
  place(rect(width: 179.5mm, height: 36mm, radius: 8mm, fill: colours.yellow, stroke: outline))
  place(dx: 10mm, dy: 5.5mm, bold(58pt, sheet.title))
  place(dx: 11mm, dy: 26.5mm, bold(11pt, sheet.subtitle))
  place(dx: 151mm - 13mm, dy: 17mm - 13mm, rotate(12deg, star(13)))
  place(dx: 129mm - 5mm, dy: 25mm - 5mm, disc(5, fill: colours.red))
  place(dx: 170mm - 6mm, dy: 27mm - 5mm, rotate(20deg, tri(12, 10, fill: colours.green-tint)))
})

#let fill-line(label) = {
  bold(14pt, label)
  h(3mm)
  box(width: 1fr, line(length: 100%, stroke: dotted))
}

#let sum-card(a, op, b, tint) = block(
  width: 100%, height: 30mm, radius: 6mm, fill: colours.at(tint + "-tint"), inset: (x: 6mm),
  grid(
    columns: (1fr, auto), align: horizon + left, rows: 30mm,
    bold(30pt, [#a#h(4mm)#(if op == "-" { "−" } else { op })#h(4mm)#b#h(4mm)=]),
    answer-box(24, 18),
  ),
)

#let count-shape(kind) = {
  if kind == "circle" { disc(5, fill: colours.red-tint) }
  else if kind == "triangle" { tri(11, 10, fill: colours.yellow-tint) }
  else { sq(10, 10, radius: 1.5, fill: colours.blue-tint) }
}

#let count-card(c) = block(
  width: 100%, height: 78mm, radius: 6mm, fill: colours.paper, stroke: outline, inset: 4mm,
  {
    let fills = (circle: colours.red-tint, triangle: colours.yellow-tint, square: colours.blue-tint)
    let fill = fills.at(c.shape)
    let cell(i) = align(center + horizon, {
      if c.shape == "circle" { disc(5, fill: fill) }
      else if c.shape == "triangle" { tri(11, 10, fill: fill) }
      else { sq(10, 10, radius: 1.5, fill: fill) }
    })
    grid(columns: (1fr,) * 3, row-gutter: 3mm, ..range(c.count).map(cell))
    place(bottom + right, answer-box(22, 16))
  },
)

#let panel-shape(kind) = {
  if kind == "circle" { disc(11) }
  else if kind == "square" { sq(20, 20, radius: 2) }
  else if kind == "triangle" { tri(22, 20) }
  else { star(11) }
}

// Page 1
#banner()
#v(6mm)
#grid(
  columns: (1.6fr, 1fr), column-gutter: 8mm,
  fill-line(sheet.name-label), fill-line(sheet.date-label),
)
#v(8mm)
#section-header(1, "red", section1.title, section1.instruction)
#grid(
  columns: (1fr, 1fr), column-gutter: 7mm, row-gutter: 6mm,
  ..section1.sums.map(s => sum-card(..s)),
)
#place(top + center, dy: 265mm, bold(11pt, sheet.page-note, fill: colours.muted))

#pagebreak()

// Page 2
#section-header(2, "blue", section2.title, section2.instruction)
#grid(columns: (1fr,) * 3, column-gutter: 5mm, ..section2.cards.map(count-card))
#v(10mm)
#section-header(3, "green", section3.title, section3.instruction)
#block(width: 100%, height: 66mm, radius: 6mm, fill: colours.green-tint, inset: 6mm, {
  box(baseline: 1.1mm, disc(2.5, fill: colours.at(section3.key-circle), stroke: none))
  h(2mm)
  bold(11pt, section3.key-circle)
  h(6mm)
  box(baseline: 0.8mm, sq(5, 5, fill: colours.at(section3.key-square), stroke: none))
  h(2mm)
  bold(11pt, section3.key-square)
  place(horizon + center, dy: 3mm, grid(
    columns: (1fr,) * section3.shapes.len(), align: center + horizon,
    ..section3.shapes.map(panel-shape),
  ))
})
#v(10mm)
#block(width: 100%, height: 50mm, radius: 6mm, fill: colours.paper, stroke: dashed, inset: 6mm,
  grid(
    columns: (1fr, auto), align: horizon + left, rows: 100%, column-gutter: 3mm,
    {
      block(bold(19pt, reward.title))
      v(2mm)
      block(text(size: 12pt, fill: colours.muted, reward.text))
    },
    stack(dir: ltr, spacing: 3mm, ..reward.tilts.map(t => rotate(t * 1deg, star(10)))),
  ),
)
