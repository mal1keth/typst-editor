// Cafe menu
//
// Fill in the blocks below: the cafe, its sections of items, the opening
// details and the colours. Each item has a name, a short description, a price
// in rupees and kind: "veg" or "egg" (shows the matching marker). The layout
// after them only reads these values. A longer menu flows on to a second page.
// All names, places and numbers here are made up.
//
// Sections fill the left column first; a section with new-column: true starts
// the right column.

// ---------------------------------------------------------------------------
// The cafe

#let cafe = (
  name: "Kaapi Corner",
  tagline: "Filter coffee · Chai · Small plates",   // printed in capitals
  stamp: ("Since", "2014", "Chennai"),               // three lines in the round stamp
)

// ---------------------------------------------------------------------------
// The menu

#let menu = (
  (
    title: "Coffee",
    items: (
      (name: "Filter Kaapi", desc: "Decoction and frothed milk, served in a steel tumbler", price: 60, kind: "veg"),
      (name: "Bella Kaapi", desc: "Filter coffee sweetened with jaggery", price: 70, kind: "veg"),
      (name: "Cold Brew Tonic", desc: "18-hour cold brew, tonic and a slice of orange", price: 160, kind: "veg"),
      (name: "Cappuccino", desc: "Double shot with velvety steamed milk", price: 140, kind: "veg"),
      (name: "Mocha Malgudi", desc: "Espresso, dark chocolate and a pinch of cinnamon", price: 170, kind: "veg"),
    ),
  ),
  (
    title: "Tea",
    items: (
      (name: "Masala Chai", desc: "Assam tea boiled with ginger, cardamom and clove", price: 40, kind: "veg"),
      (name: "Sulaimani", desc: "Black tea with lemon, mint and a little honey", price: 50, kind: "veg"),
      (name: "Kashmiri Kahwa", desc: "Green tea with saffron, almonds and cinnamon", price: 90, kind: "veg"),
      (name: "Lemongrass Iced Tea", desc: "Brewed fresh every morning, lightly sweet", price: 110, kind: "veg"),
    ),
  ),
  (
    title: "Bites",
    new-column: true,
    items: (
      (name: "Podi Idli", desc: "Button idlis tossed in ghee and gunpowder", price: 120, kind: "veg"),
      (name: "Bun Maska", desc: "Soft bun, salted butter, best dunked in chai", price: 60, kind: "veg"),
      (name: "Masala Omelette Pav", desc: "Two-egg omelette with onion, chilli and coriander", price: 130, kind: "egg"),
      (name: "Paneer Kathi Roll", desc: "Smoky paneer, pickled onion, mint chutney", price: 180, kind: "veg"),
      (name: "Sundal Bowl", desc: "Warm chickpeas with coconut, mustard and curry leaf", price: 110, kind: "veg"),
    ),
  ),
  (
    title: "Desserts",
    items: (
      (name: "Filter Coffee Tiramisu", desc: "Our kaapi decoction in place of espresso", price: 190, kind: "egg"),
      (name: "Elaneer Payasam", desc: "Chilled tender-coconut pudding", price: 130, kind: "veg"),
      (name: "Mysore Pak Cheesecake", desc: "Baked cheesecake on a ghee-gram crust", price: 210, kind: "egg"),
      (name: "Banana Jaggery Cake", desc: "A warm slice with salted butter", price: 120, kind: "egg"),
    ),
  ),
)

// ---------------------------------------------------------------------------
// Footer band

#let footer = (
  open: ("OPEN", "Tuesday to Sunday, 7 am to 10 pm"),
  find: ("FIND US", "22 Tank Bund Street, Mylapore, Chennai"),
  key: ("KEY", "Vegetarian", "Contains egg"),
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  cream: rgb("#FBF1DE"),        // page background, text on brown
  terracotta: rgb("#B34A30"),   // awning, stamp, headings, leaders, rules
  butter: rgb("#F2D49B"),       // alternate awning stripes (graphics only)
  brown: rgb("#3E2418"),        // cafe name, item names, prices, footer band
  muted: rgb("#6B4F42"),        // descriptions
  salmon: rgb("#F0B79F"),       // footer labels on brown
  veg: rgb("#2E7D32"),          // vegetarian marker (graphics only)
  egg: rgb("#B26A00"),          // egg marker (graphics only)
)

// ---------------------------------------------------------------------------
// Layout (reads only the values above)

#set text(lang: "en", font: "Libertinus Serif", fill: colours.brown, size: 11pt)
#set par(spacing: 0pt, leading: 0.55em)
#let marker(kind) = {
  let col = if kind == "egg" { colours.egg } else { colours.veg }
  box(baseline: 0.2mm, rect(width: 3.2mm, height: 3.2mm, fill: colours.cream, stroke: 0.9pt + col, radius: 0.3mm,
    align(center + horizon, circle(radius: 0.85mm, fill: col, stroke: none))))
}

// Page 2 onwards start the columns at 20 mm; page 1 reserves room for the header.
#set page(
  paper: "a4",
  margin: (x: 16mm, top: 20mm, bottom: 29mm),
  fill: colours.cream,
  background: context {
    let W = 210mm
    if here().page() == 1 {
      let n = 15
      let sw = W / n
      for i in range(n) {
        let col = if calc.even(i) { colours.terracotta } else { colours.butter }
        place(top + left, dx: i * sw, rect(width: sw, height: 24mm, fill: col, stroke: none))
        place(top + left, dx: i * sw, dy: 24mm - sw / 2, circle(radius: sw / 2, fill: col, stroke: none))
      }
      place(top + left, rect(width: W, height: 5mm, fill: colours.brown, stroke: none))
      place(top + left, dx: 16mm, dy: 43mm,
        text(size: 58pt, weight: "bold", style: "italic", fill: colours.brown)[#cafe.name])
      place(top + left, dx: 17mm, dy: 65mm,
        text(font: "Noto Sans", size: 9pt, weight: "bold", tracking: 0.22em, fill: colours.terracotta)[#upper(cafe.tagline)])
      place(top + left, dx: 165mm, dy: 41mm, rotate(10deg, circle(radius: 13mm, fill: colours.terracotta, stroke: none,
        align(center + horizon, {
          set par(leading: 0.35em)
          text(fill: colours.cream, font: "Noto Sans", weight: "bold", size: 6.5pt, tracking: 0.12em)[#upper(cafe.stamp.at(0))\
            #text(size: 17pt, tracking: 0em)[#cafe.stamp.at(1)]\
            #upper(cafe.stamp.at(2))]
        }))))
      place(top + left, dx: 165mm - 1.2mm, dy: 41mm - 1.2mm, rotate(10deg,
        circle(radius: 14.2mm, fill: none, stroke: (paint: colours.terracotta, thickness: 1pt, dash: (2pt, 2pt)))))
    }
    place(top + left, dy: 272mm, rect(width: W, height: 25mm, fill: colours.brown, stroke: none))
    place(top + left, dx: 16mm, dy: 279mm, block(width: W - 32mm, {
      set text(font: "Noto Sans", fill: colours.cream, size: 9pt)
      set par(leading: 0.65em)
      let label(t) = text(weight: "bold", tracking: 0.14em, size: 7.5pt, fill: colours.salmon)[#upper(t)]
      grid(columns: (1fr, 1.1fr, auto), column-gutter: 8mm,
        [#label(footer.open.at(0))\ #footer.open.at(1)],
        [#label(footer.find.at(0))\ #footer.find.at(1)],
        [#label(footer.key.at(0))\ #marker("veg") #footer.key.at(1) #h(3mm) #marker("egg") #footer.key.at(2)])
    }))
  },
)

#let item(it) = block(above: 4.6mm, below: 0mm, breakable: false, {
  grid(columns: (auto, 1fr, auto), column-gutter: 1.8mm, align: bottom,
    [#marker(it.kind)#h(1.8mm)#text(weight: "bold", size: 13.5pt, bottom-edge: "baseline")[#it.name]],
    box(width: 100%, height: 1.3mm, baseline: 0mm, line(length: 100%,
      stroke: (paint: colours.terracotta, thickness: 1.1pt, cap: "round", dash: (0pt, 3.4pt)))),
    text(font: "Noto Sans", weight: "bold", size: 11.5pt, bottom-edge: "baseline")[₹#it.price])
  v(2mm)
  pad(left: 5mm, right: 12mm, text(font: "Noto Sans", size: 9pt, fill: colours.muted, top-edge: "cap-height")[#it.desc])
})

#let heading(t, first) = block(above: if first { 0mm } else { 9mm }, below: 1.5mm, sticky: true, {
  text(size: 25pt, weight: "bold", style: "italic", fill: colours.terracotta, bottom-edge: "baseline")[#t]
  v(2.5mm)
  rect(width: 20mm, height: 1.8pt, fill: colours.terracotta, stroke: none)
})

// 60 mm of the first page is taken by the awning, name and stamp.
#v(60mm)
#columns(2, gutter: 12mm, {
  let first = true
  for sec in menu {
    if sec.at("new-column", default: false) { colbreak(); first = true }
    heading(sec.title, first)
    first = false
    for it in sec.items { item(it) }
  }
})
