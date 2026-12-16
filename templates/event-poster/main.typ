// Event poster
//
// Fill in the blocks below: the event, the three info columns, the booking
// strip and the price roundel, and restyle with the colours. The layout after
// them only reads these values, so you should not need to edit it. The title
// is two short words, one per line, and shrinks to fit if they are long.
// All names, places and numbers here are made up.

// ---------------------------------------------------------------------------
// The event

#let event = (
  title: ("Sunset", "Sounds"),     // exactly two words, one per line
  subtitle: "An open-air evening of live music from the neighbourhood",
  when: (day: "Sat 23 Jan", time: "5.30 pm to 9 pm"),
  where: (place: "Gulmohar Park", detail: "Amphitheatre, Pune"),
  lineup: ("The Monsoon Quartet", "Aarohi Deshpande", "Kabir & the Tabla Collective"),
  strip: "Book at sunsetsounds.example",
  price-label: "Tickets",
  price: "₹250",
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  paper: rgb("#FBF4E4"),    // page background
  ink: rgb("#17132E"),      // title line 1, body, band, stripes, quarter disc, ring
  magenta: rgb("#E6007E"),  // title line 2, discs, bottom strip
  yellow: rgb("#FFD21F"),   // sun and price roundel (graphics only)
  white: rgb("#FFFFFF"),    // strip text
  muted: rgb("#5C5870"),    // small labels
)

// ---------------------------------------------------------------------------
// Layout (reads only the values above)

#set page(width: 210mm, height: 297mm, margin: 0mm, fill: colours.paper)
#set text(lang: "en", font: "Noto Sans", fill: colours.ink)
#set par(leading: 0.6em, spacing: 0mm)

#let disc(r, cx, cy, fill: none, stroke: none) = place(
  top + left, dx: (cx - r) * 1mm, dy: (cy - r) * 1mm,
  circle(radius: r * 1mm, fill: fill, stroke: stroke),
)

#let label(body) = text(
  font: "DejaVu Sans Mono", size: 8pt, weight: "bold", tracking: 0.12em,
  fill: colours.muted, upper(body),
)
#let big(body) = text(size: 19pt, weight: "bold", body)
#let small(body) = text(font: "DejaVu Sans Mono", size: 10.5pt, body)

// 1. Sun, upper half only
#place(top + left, block(width: 210mm, height: 132mm, clip: true, {
  disc(70, 128, 132, fill: colours.yellow)
}))
// 2. Magenta disc
#disc(42, 46, 52, fill: colours.magenta)
// 3. Striped half-disc
#place(top + left, dx: 8mm, dy: 96mm, block(width: 72mm, height: 36mm, clip: true, {
  block(width: 72mm, height: 72mm, radius: 36mm, clip: true, fill: colours.paper, {
    for k in range(-11, 11) {
      let x0 = k * 7
      place(top + left, polygon(
        fill: colours.ink,
        (x0 * 1mm, 72mm), ((x0 + 3.5) * 1mm, 72mm),
        ((x0 + 75.5) * 1mm, 0mm), ((x0 + 72) * 1mm, 0mm),
      ))
    }
  })
}))
// 4. Ink quarter disc, top-right corner
#place(top + left, block(width: 210mm, height: 46mm, clip: true, {
  disc(46, 210, 0, fill: colours.ink)
}))
// 5. Small magenta disc on the sun
#disc(11, 161, 95, fill: colours.magenta)
// 6. Ring
#disc(17, 113, 39, stroke: 3.5pt + colours.ink)
// 7. Horizon band
#place(top + left, dy: 132mm, rect(width: 210mm, height: 4mm, fill: colours.ink))
// 8. Bottom strip
#place(top + left, dy: 271mm, rect(width: 210mm, height: 26mm, fill: colours.magenta))

// Title: both lines at one size, the wider line 182 mm wide
#let title-text(body, size, fill) = text(
  size: size, weight: "bold", tracking: -0.02em, fill: fill, upper(body),
)
#context {
  let w = calc.max(..event.title.map(t => measure(title-text(t, 124pt, colours.ink)).width))
  let size = calc.min(124pt, 124pt * (182mm / w))
  let cap = measure(title-text(event.title.at(0), size, colours.ink)).height
  place(top + left, dx: 13mm, dy: 141mm, title-text(event.title.at(0), size, colours.ink))
  place(top + left, dx: 13mm, dy: 141mm + cap + 7mm, title-text(event.title.at(1), size, colours.magenta))
}

// Subtitle
#place(top + left, dx: 14mm, dy: 222mm, text(size: 15pt, weight: "bold", event.subtitle))

// Info block
#place(top + left, dx: 14mm, dy: 234mm, block(width: 182mm, grid(
  columns: (1fr, 1fr, 1.25fr), column-gutter: 6mm,
  {
    label("When")
    v(2mm)
    big(event.when.day)
    v(1.5mm)
    small(event.when.time)
  },
  {
    label("Where")
    v(2mm)
    big(event.where.place)
    v(1.5mm)
    small(event.where.detail)
  },
  {
    label("Line-up")
    v(2mm)
    small(event.lineup.join(linebreak()))
  },
)))

// Strip text, vertically centred in y 271 to 297
#place(top + left, dx: 14mm, dy: 271mm, block(height: 26mm, align(horizon,
  text(size: 20pt, weight: "bold", fill: colours.white, event.strip))))

// 9. Price roundel, drawn last
#place(top + left, dx: 156mm, dy: 259mm, rotate(-8deg, origin: center + horizon,
  block(width: 36mm, height: 36mm, {
    place(top + left, circle(radius: 18mm, fill: colours.yellow))
    align(center + horizon, {
      text(size: 9pt, weight: "bold", tracking: 0.08em, upper(event.price-label))
      v(1mm)
      text(size: 24pt, weight: "bold", event.price)
    })
  })))
