// Slides
//
// Fill in the blocks below: deck, agenda, habits, chart, big-number and
// thanks, and restyle the deck in the colours dict. The layout after them only
// reads these values, so you should not need to edit it. Each slide is one
// page, in the order title, agenda, bullets, chart, big number, thank you.
// All names, places and numbers here are made up.

// ---------------------------------------------------------------------------
// Slide 1: title

#let deck = (
  dateline: "Annual review 2026",     // printed in capitals
  title: "Kochi Coastal Clean-up",    // two lines at most
  subtitle: "A year of Sunday mornings on the beach, and what we learned",
  presenter: "Meenakshi Nair · 12 December 2026",
)

// ---------------------------------------------------------------------------
// Slide 2: agenda (four items)

#let agenda = (
  title: "What we will cover",
  items: (
    (item: "The year in numbers", note: "Volunteers, kilograms and kilometres"),
    (item: "What worked", note: "Three habits worth keeping"),
    (item: "Where the waste comes from", note: "Quarter by quarter"),
    (item: "Plans for 2027", note: "Two new beaches and a school programme"),
  ),
)

// ---------------------------------------------------------------------------
// Slide 3: bullets (three)

#let habits = (
  title: "Three habits worth keeping",
  bullets: (
    "Same place, same time: Fort Kochi beach at 6.30 am every Sunday",
    "Sort on the sand, so nothing is carried twice",
    "Share the weigh-in photo before anyone goes home",
  ),
)

// ---------------------------------------------------------------------------
// Slide 4: text and chart (four bars)

#let chart = (
  title: "Waste collected, by quarter",
  before: "The monsoon months bring the most ashore. July to September gave us ",
  bold: "41 percent",                 // printed in bold
  after: " of the year's total.",
  caption: "Kilograms, weighed at the Sunday sort.",
  highlight: 2,                       // which bar is orange, counting from 0
  bars: (
    (label: "Jan–Mar", value: 780),
    (label: "Apr–Jun", value: 1040),
    (label: "Jul–Sep", value: 1980),
    (label: "Oct–Dec", value: 1020),
  ),
)

// ---------------------------------------------------------------------------
// Slide 5: one big number

#let big-number = (
  label: "The year in one number",    // printed in capitals
  number: "4,820",
  caption: "kilograms of waste kept out of the sea by 312 volunteers",
)

// ---------------------------------------------------------------------------
// Slide 6: thank you

#let thanks = (
  title: "Thank you",
  lines: "Join us any Sunday, 6.30 am, Fort Kochi beach. Gloves and chai provided.",
  contact: "hello@kochicleanup.example · +91 00000 00000",
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  paper: rgb("#FAF7F2"),         // background of slides 2, 3, 4
  ink: rgb("#1E1E3F"),           // body text on paper
  indigo: rgb("#2A2A72"),        // slides 1 and 6, titles, bars
  indigo-dark: rgb("#1B1B4D"),   // all text on orange
  indigo-soft: rgb("#44446D"),   // rings on indigo (graphics only)
  orange: rgb("#FF7A1A"),        // slide 5, discs, rules, markers (never text on paper)
  orange-dark: rgb("#B84A06"),   // agenda numerals
  white: rgb("#FFFFFF"),
  lavender: rgb("#C9C9EE"),      // secondary text on indigo
  muted: rgb("#5B5B78"),         // captions, labels, slide numbers
  line: rgb("#DDD9EC"),          // agenda rules
)

// ---------------------------------------------------------------------------
// Layout (reads only the values above)

#let W = 841.89pt
#let H = 473.56pt
#let sans = "Noto Sans"
#let mono = "DejaVu Sans Mono"
#let c = colours
#let total = 6

#set page(paper: "presentation-16-9", margin: 0mm, fill: c.paper)
#set text(font: sans, size: 20pt, fill: c.ink, lang: "en")
#set par(leading: 0.6em, spacing: 0.6em)

#let at(x, y, body) = place(top + left, dx: x, dy: y, body)

#let chrome(n, bar, cap, num) = {
  at(0pt, 0pt, rect(width: 14pt, height: H, fill: bar))
  at(0pt, 0pt, rect(width: 14pt, height: 96pt, fill: cap))
  place(top + right, dx: -36pt, dy: H - 26pt,
    text(font: mono, size: 11pt, fill: num, top-edge: "baseline", bottom-edge: "baseline")[#n / #total])
}

#let slide-title(t) = {
  at(64pt, 52pt, text(size: 36pt, weight: "bold", fill: c.indigo, t))
  // Rule 14 below the baseline (cap height of Noto Sans is 0.714 em).
  at(64pt, 52pt + 36pt * 0.714 + 14pt, rect(width: 56pt, height: 6pt, fill: c.orange))
}

// 1 Title
#page(fill: c.indigo)[
  #at(W - 90pt - 210pt, H - 120pt - 210pt, circle(radius: 210pt, fill: c.orange))
  #at(W - 270pt - 150pt, 30pt - 150pt, circle(radius: 150pt, stroke: 14pt + c.indigo-soft))
  #at(W - 136pt - 34pt, 94pt - 34pt, circle(radius: 34pt, fill: c.paper))
  #at(64pt, 64pt, text(font: mono, size: 12pt, weight: "bold", tracking: 0.14em, fill: c.orange, upper(deck.dateline)))
  #at(64pt, 150pt, block(width: 480pt, {
    set par(leading: 0.3em)
    text(size: 62pt, weight: "bold", fill: c.white, tracking: -0.015em, deck.title)
  }))
  #at(64pt, 330pt, block(width: 440pt, text(size: 20pt, fill: c.lavender, deck.subtitle)))
  #at(64pt, H - 60pt, text(font: mono, size: 12pt, fill: c.white, deck.presenter))
]

// 2 Agenda
#page[
  #chrome(2, c.indigo, c.orange, c.muted)
  #slide-title(agenda.title)
  #for (i, row) in agenda.items.enumerate() {
    let y = 150pt + 68pt * i
    at(64pt, y, block(width: 640pt, height: 66pt, align(horizon, grid(
      columns: (56pt, 1fr),
      align: horizon,
      text(size: 34pt, weight: "bold", fill: c.orange-dark, str(i + 1)),
      {
        text(size: 22pt, weight: "bold", row.item)
        linebreak()
        text(size: 15pt, fill: c.muted, row.note)
      },
    ))))
    at(64pt, y + 66pt, line(length: 640pt, stroke: 1pt + c.line))
  }
]

// 3 Bullets
#page[
  #chrome(3, c.indigo, c.orange, c.indigo-dark)
  #at(W - 150pt, H - 150pt, circle(radius: 150pt, fill: c.orange))
  #at(W - 224pt - 26pt, H - 224pt - 26pt, circle(radius: 26pt, fill: c.indigo))
  #slide-title(habits.title)
  #at(64pt, 170pt, block(width: 520pt, grid(
    columns: (30pt, 1fr),
    row-gutter: 20pt,
    ..for b in habits.bullets {
      (
        // centred on the first line's x-height
        place(top + left, dy: 4.7pt, rect(width: 12pt, height: 12pt, radius: 3pt, fill: c.orange)),
        text(size: 24pt, b),
      )
    },
  )))
  // number drawn again on top of the disc
  #place(top + right, dx: -36pt, dy: H - 26pt,
    text(font: mono, size: 11pt, fill: c.indigo-dark, top-edge: "baseline", bottom-edge: "baseline")[3 / #total])
]

// 4 Text and chart
#page[
  #chrome(4, c.indigo, c.orange, c.muted)
  #slide-title(chart.title)
  #at(64pt, 160pt, block(width: 300pt, {
    chart.before
    text(weight: "bold", chart.bold)
    chart.after
    v(24pt - 20pt * 0.6 - 4pt)
    text(size: 15pt, fill: c.muted, chart.caption)
  }))
  #at(430pt, 150pt, {
    let bw = 62pt
    let gap = 28pt
    let plot = 220pt
    let top = 218pt
    let largest = calc.max(..chart.bars.map(b => b.value))
    at(0pt, plot, line(length: 352pt, stroke: 1.5pt + c.ink))
    for (i, b) in chart.bars.enumerate() {
      let h = top * b.value / largest
      let x = 10pt + i * (bw + gap)
      at(x, plot - h, rect(width: bw, height: h, radius: (top: 6pt), fill: if i == chart.highlight { c.orange } else { c.indigo }))
      // value label: 8 above the bar, baseline-anchored
      at(x - 20pt, plot - h - 8pt, box(width: bw + 40pt, height: 0pt, align(center + bottom,
        box(height: 0pt, text(size: 15pt, weight: "bold", top-edge: "baseline", bottom-edge: "baseline", str(b.value)))
      )))
      at(x - 10pt, plot + 10pt, box(width: bw + 20pt, align(center,
        text(font: mono, size: 11pt, fill: c.muted, b.label))))
    }
  })
]

// 5 Big number
#page(fill: c.orange)[
  #chrome(5, c.indigo, c.paper, c.indigo-dark)
  #at(64pt, 60pt, text(font: mono, size: 12pt, weight: "bold", tracking: 0.14em, fill: c.indigo-dark, upper(big-number.label)))
  #at(58pt, 110pt, text(size: 190pt, weight: "bold", fill: c.indigo-dark, tracking: -0.03em, big-number.number))
  #at(64pt, 350pt, block(width: 560pt, text(size: 26pt, weight: "bold", fill: c.indigo-dark, big-number.caption)))
]

// 6 Thank you
#page(fill: c.indigo)[
  #at(W - 50pt - 210pt, 60pt - 210pt, circle(radius: 210pt, fill: c.orange))
  #at(W - 370pt - 150pt, H + 40pt - 150pt, circle(radius: 150pt, stroke: 14pt + c.indigo-soft))
  #chrome(6, c.orange, c.paper, c.lavender)
  #at(64pt, 150pt, text(size: 76pt, weight: "bold", fill: c.white, thanks.title))
  #at(64pt, 270pt, block(width: 480pt, text(size: 22pt, fill: c.lavender, thanks.lines)))
  #at(64pt, H - 60pt, text(font: mono, size: 12pt, fill: c.white, thanks.contact))
]
