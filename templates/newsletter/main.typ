// Newsletter
//
// Fill in the blocks below: paper (name, issue, footer), the page 1 stories,
// the "This month" list, and the page 2 stories, notices and call for
// contributions. Colours are in one palette at the top. The layout after them
// only reads these values, so you should not need to edit it. Keep each page
// about as full as it is now: the last block should end well above the footer.
// All names, places and numbers here are made up.

// ---------------------------------------------------------------------------
// The paper

#let paper = (
  name: "The Peepal Post",
  issue: "Issue 24 · December 2026",
  tagline: "News from the lanes, lawns and balconies of Peepal Grove, Hyderabad",
  footer: "The Peepal Post · Peepal Grove Residents’ Association, Hyderabad · post@peepalgrove.example",
)

// ---------------------------------------------------------------------------
// Page 1: the lead story, the picture's side stories and the "This month" box

#let lead = (
  headline: "Two hundred saplings, one Sunday morning",
  standfirst: "Ninety-four neighbours turned the empty plot behind C Block into the grove’s first community garden.",
  body: (
    [The plot behind C Block sat empty for six years. On the first Sunday of December it filled with people at seven in the morning, armed with spades, buckets and flasks of tea. By noon, two hundred saplings were in the ground.],
    [Mr Rao from A-301 marked out the beds with string the evening before. Children carried water in old paint tins, and the teenagers from D Block dug the neem and guava rows. Nobody had planned the lunch, but three families turned up with pots of khichdi and it became a picnic.],
    [The garden committee says the saplings include tulsi, curry leaf, hibiscus, papaya and two dozen fruit trees. Each family can adopt a row and sign up to water it. The watering rota starts on 3 January and has room for forty more names.],
    [The soil was the hardest part. Builders’ rubble lay under the top layer, and it took eleven wheelbarrows to clear it. Compost from the municipal nursery arrived on Saturday, free of charge.],
  ),
  body-2: (
    [Garden committee members say the real surprise was how many people came who had never met. Residents from three different blocks found out they had been neighbours for a decade without once speaking. A seed-sharing table has now become a regular fixture.],
    [The committee will hold a short orientation for new volunteers in January, covering watering, mulching and how to keep the squirrels away.],
  ),
  quote: "We came for the free chai and stayed to plant a neem.",
  quote-by: "Farida Sheikh, B-204",
  body-3: (
    [Anyone who missed the planting day can still help. Spades and gloves are kept at the main gate on weekends, and the committee will show you where the next row goes.],
  ),
)

#let this-month = (
  title: "This month",
  entries: (
    (day: "06", month: "Dec", name: "Winter clean-up drive", detail: "7 am, main gate"),
    (day: "12", month: "Dec", name: "Children’s art morning", detail: "10 am, clubhouse"),
    (day: "14", month: "Dec", name: "Water tank cleaning", detail: "No supply 11 am to 3 pm"),
    (day: "20", month: "Dec", name: "Carrom tournament", detail: "5 pm, clubhouse"),
    (day: "27", month: "Dec", name: "Annual general meeting", detail: "6 pm, amphitheatre"),
    (day: "28", month: "Dec", name: "Library book swap", detail: "11 am, B Block lobby"),
    (day: "31", month: "Dec", name: "New Year potluck", detail: "8 pm, central lawn"),
    (day: "03", month: "Jan", name: "Garden watering starts", detail: "7 am, behind C Block"),
  ),
)

// ---------------------------------------------------------------------------
// Page 2: events, news, spotlight, notices and the call for contributions

#let events = (
  headline: "Winter mela returns to the central lawn",
  body: (
    [The winter mela is back on Saturday 20 December, after a break of two years. The central lawn will host more than twenty stalls, from home-baked plum cake to hand-painted diyas and second-hand books for a few rupees.],
    [Residents who want a stall should sign up with Meera Iyer in C-203 by 15 December. Each stall gets a table and a string of lights, and the proceeds go to the garden fund. Please bring your own change and cloth bags.],
    [The children’s corner will have a puppet show and a treasure hunt, and the evening ends with antakshari on the stage. Chairs are limited, so bring a mat if you want to stay for the singing.],
  ),
  timetable: (
    (name: "Food stalls", time: "From 4 pm"),
    (name: "Children’s games", time: "4.30 pm to 6 pm"),
    (name: "Antakshari", time: "7 pm onwards"),
  ),
)

#let news = (
  headline: "Rainwater pits pass their first monsoon",
  body: (
    [The eight recharge pits dug along the lanes in May have come through the monsoon without a single overflow. The borewell in B Block, dry for three summers, now holds water until March.],
    [The committee measured the water table every fortnight and will share the readings on the notice board. A second set of pits is planned for D Block, and the municipal engineer has offered to check the plans before work begins.],
  ),
)

#let spotlight = (
  headline: "The man who fixes every cycle in the grove",
  initials: "JF",
  name: "Joseph Fernandes",
  caption: "A-102 · resident since 2009 · retired railway fitter",
  body: (
    [Every morning at six, Joseph Fernandes wheels a toolbox out of A Block and sits on the steps by the gate. By seven, there is usually a queue: a flat tyre, a loose chain, a bell that has stopped ringing. He has never charged a rupee.],
    [Joseph spent thirty-four years as a fitter in the railway workshop at Lallaguda. He says cycles are easy after locomotives. “A train has ten thousand parts. A cycle has a few hundred, and nobody shouts at you if it is late.”],
    [It began in 2012, when a neighbour’s son left a punctured cycle at his door. Word spread, and children now bring their cycles before exams and before the monsoon. He keeps spare tubes, spokes and a tin of grease in an old biscuit box.],
    [Last year he taught eleven children to patch a puncture on their own. This winter he plans a Sunday workshop in the clubhouse, with cycles donated by residents that can be fixed up and passed on to the children of the security staff.],
    [Asked what keeps him going, Joseph points at the gate, where a small boy is already waiting with a wobbly wheel. “That is my pension,” he says, and rolls up his sleeves.],
  ),
)

#let notices = (
  title: "Notices",
  items: (
    (title: "Maintenance dues", body: "Quarterly dues of ₹4,500 per flat are payable by 31 December. Pay at the office or by UPI to the association account. A late fee applies after 15 January."),
    (title: "Visitor parking", body: "Visitor bays near the main gate are for guests only, for up to six hours. Residents’ cars left there will be asked to move. Guest passes are at the guard room."),
    (title: "Lost and found", body: "A grey umbrella, two steel lunch boxes and a child’s blue jacket are at the guard room. Unclaimed items go to the charity shop on 5 January. Ask for Raju."),
  ),
)

#let call = (
  heading: "Have a story, a photo or a recipe for the January issue?",
  text: "Write to post@peepalgrove.example by 20 December",
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  paper: rgb("#FFFDF7"),
  ink: rgb("#1C2B22"),
  forest: rgb("#123F2B"),
  leaf: rgb("#2F7D3B"),
  leaf-dark: rgb("#27692F"),
  leaf-tint: rgb("#E8F3E4"),
  sky: rgb("#1B6CA8"),
  sky-dark: rgb("#17608F"),
  sky-tint: rgb("#E3F1F9"),
  sky-light: rgb("#BFE3F5"),
  marigold: rgb("#F2B134"),
  muted: rgb("#55655B"),
  line: rgb("#CCD8CF"),
)

// ---------------------------------------------------------------------------
// Layout: reads only the values above

#let serif = "Libertinus Serif"
#let sans = "Noto Sans"
#let margin = 15mm
#let page-w = 210mm

#set page(
  paper: "a4",
  margin: (x: margin, top: 14mm, bottom: 20mm),
  fill: colours.paper,
  footer: context {
    set text(font: sans, size: 7.5pt, fill: colours.muted)
    line(length: 100%, stroke: 0.6pt + colours.line)
    v(-2mm)
    grid(
      columns: (1fr, auto),
      paper.footer,
      [Page #counter(page).display() of #counter(page).final().first()],
    )
  },
)
#set text(font: sans, size: 9.3pt, weight: "regular", fill: colours.ink, lang: "en")
#set par(leading: 0.62em, spacing: 0.85em, justify: false)

// A leaf of length l: a lens l long and 0.62 l thick, centred at (cx, cy)
#let leaf-shape(l, fill) = box(
  width: l,
  height: 0.62 * l,
  curve(
    fill: fill,
    curve.move((0mm, 0.31 * l)),
    curve.quad((0.5 * l, -0.31 * l), (l, 0.31 * l)),
    curve.quad((0.5 * l, 0.93 * l), (0mm, 0.31 * l)),
    curve.close(),
  ),
)
#let leaf-at(cx, cy, l, angle, fill) = place(
  dx: cx - l / 2,
  dy: cy - 0.31 * l,
  rotate(angle, leaf-shape(l, fill)),
)

// Full-bleed bands are placed from the page's top-left corner
#let band(height, fill, body) = place(
  top + left,
  dx: -margin,
  dy: -14mm,
  box(width: page-w, height: height, fill: fill, clip: true, body),
)

#let slug(label, bg, fg: white) = block(above: 6mm, below: 3mm, width: 100%, {
  place(bottom + left, line(length: 100%, stroke: 2pt + bg))
  box(
    fill: bg,
    inset: (x: 2.8mm, y: 1.4mm),
    text(size: 8pt, weight: "bold", tracking: 0.14em, fill: fg, upper(label)),
  )
})

#let headline(body, size: 19pt) = block(
  above: 0mm,
  below: 2.4mm,
  text(font: serif, weight: "bold", size: size, body),
)

#let paragraphs(items) = for p in items { p; parbreak() }

// Page 1 -------------------------------------------------------------------

#band(62mm, colours.forest, {
  place(dx: 150mm, dy: -18mm, circle(radius: 34mm, fill: colours.sky))
  leaf-at(196.8mm, 45.1mm, 52mm, -35deg, colours.leaf)
  leaf-at(152mm, 48.8mm, 30mm, 20deg, colours.marigold)
  place(dx: margin, dy: 12mm, text(size: 8.5pt, weight: "bold", tracking: 0.16em, fill: colours.sky-light, upper(paper.issue)))
  place(dx: margin, dy: 20mm, text(font: serif, size: 52pt, weight: "bold", fill: white, tracking: -0.01em, paper.name))
  place(dx: margin, dy: 46mm, text(size: 10pt, fill: white, paper.tagline))
})
#v(52mm)

#slug("News", colours.leaf)
#grid(
  columns: (1.15fr, 1fr),
  column-gutter: 7mm,
  {
    block(below: 3mm, text(font: serif, weight: "bold", size: 27pt, fill: colours.ink)[#set par(leading: 0.42em); #lead.headline])
    text(size: 11pt, fill: colours.muted, lead.standfirst)
  },
  box(width: 100%, height: 50mm, radius: 2mm, clip: true, fill: colours.sky-light, {
    place(top + right, dx: -6mm, dy: 7mm, circle(radius: 8mm, fill: colours.marigold))
    place(dx: -20mm, dy: 28mm, ellipse(width: 80mm, height: 50mm, fill: colours.leaf))
    place(dx: 30mm, dy: 33mm, ellipse(width: 90mm, height: 50mm, fill: colours.forest))
    place(dx: 16mm, dy: 16mm, rect(width: 1.2mm, height: 16mm, fill: colours.forest))
    place(dx: 10.6mm, dy: 8mm, circle(radius: 6mm, fill: colours.leaf-dark))
    place(dx: 34mm, dy: 22mm, rect(width: 1mm, height: 12mm, fill: colours.forest))
    place(dx: 30mm, dy: 15mm, circle(radius: 4.5mm, fill: colours.leaf-dark))
  }),
)
#v(4mm)
#grid(
  columns: (1fr, 1fr, 58mm),
  column-gutter: 6mm,
  paragraphs(lead.body),
  {
    paragraphs(lead.body-2)
    block(
      above: 4mm,
      below: 4mm,
      inset: (y: 2.5mm),
      stroke: (top: 2pt + colours.marigold, bottom: 2pt + colours.marigold),
      {
        text(font: serif, style: "italic", weight: "bold", size: 15pt, fill: colours.forest)[#set par(leading: 0.5em); “#lead.quote”]
        v(-1mm)
        text(size: 8pt, fill: colours.muted, lead.quote-by)
      },
    )
    paragraphs(lead.body-3)
  },
  block(width: 100%, fill: colours.sky-tint, radius: 2mm, inset: 4.5mm, {
    text(font: serif, weight: "bold", size: 15pt, fill: colours.sky-dark, this-month.title)
    v(-1mm)
    for e in this-month.entries {
      grid(
        columns: (11mm, 1fr),
        column-gutter: 3mm,
        align: horizon,
        box(
          width: 11mm,
          height: 11mm,
          radius: 1.5mm,
          fill: colours.sky,
          align(center + horizon, stack(
            dir: ttb,
            spacing: 0.9mm,
            text(fill: white, weight: "bold", size: 12pt, top-edge: "cap-height", bottom-edge: "baseline", e.day),
            text(fill: white, weight: "bold", size: 5.5pt, tracking: 0.1em, top-edge: "cap-height", bottom-edge: "baseline", upper(e.month)),
          )),
        ),
        [#text(weight: "bold", size: 9pt, e.name)\ #text(size: 8pt, fill: colours.muted, e.detail)],
      )
      v(-0.2mm)
    }
  }),
)

#pagebreak()

// Page 2 -------------------------------------------------------------------

#band(13mm, colours.forest, {
  place(dx: margin, dy: 4.4mm, text(font: serif, weight: "bold", size: 13pt, fill: white, paper.name))
  place(right, dx: -margin, dy: 5mm, text(size: 7.5pt, weight: "bold", tracking: 0.16em, fill: colours.sky-light, upper(paper.issue)))
})
#v(4mm)
#grid(
  columns: (1fr, 1fr),
  column-gutter: 8mm,
  {
    slug("Events", colours.sky)
    headline(events.headline)
    paragraphs(events.body)
    v(1mm)
    for row in events.timetable {
      block(
        above: 0mm,
        below: 0mm,
        inset: (y: 1.8mm),
        stroke: (bottom: 0.6pt + colours.line),
        grid(columns: (1fr, auto), text(weight: "bold", row.name), text(size: 8.5pt, fill: colours.muted, row.time)),
      )
    }
    slug("News", colours.leaf)
    headline(news.headline, size: 15pt)
    paragraphs(news.body)
  },
  {
    slug("Spotlight", colours.marigold, fg: colours.forest)
    headline(spotlight.headline)
    grid(
      columns: (24mm, 1fr),
      column-gutter: 4mm,
      align: horizon,
      {
        place(dx: 1.2mm, dy: 1.2mm, circle(radius: 11mm, fill: colours.marigold))
        circle(radius: 11mm, fill: colours.leaf, align(center + horizon, text(fill: white, weight: "bold", size: 17pt, spotlight.initials)))
      },
      [#text(weight: "bold", size: 10.5pt, spotlight.name)\ #text(fill: colours.muted, size: 8.5pt, spotlight.caption)],
    )
    v(1mm)
    paragraphs(spotlight.body)
  },
)
#slug(notices.title, colours.forest)
#block(width: 100%, fill: colours.leaf-tint, radius: 2mm, inset: 5mm, grid(
  columns: (1fr, 1fr, 1fr),
  column-gutter: 6mm,
  ..notices.items.map(n => [#text(font: serif, weight: "bold", size: 12.5pt, fill: colours.leaf-dark, n.title)\ #text(size: 8.8pt, n.body)]),
))
#v(3mm)
#block(width: 100%, fill: colours.sky, radius: 2mm, inset: (x: 5mm, y: 3.6mm), grid(
  columns: (1fr, auto),
  column-gutter: 8mm,
  align: horizon,
  text(fill: white, weight: "bold", size: 11pt, call.heading),
  text(fill: white, size: 9.5pt, call.text),
))
