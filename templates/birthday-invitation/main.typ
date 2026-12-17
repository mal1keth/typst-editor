// Birthday invitation
//
// Fill in the blocks below: the child, the party, the theme and the RSVP.
// The age is given twice, as a word for the line under the name and as a
// numeral for the balloon. Colours are in the colours block. The layout after
// them only reads these values, so you should not need to edit it.
// All names, places and numbers here are made up.

// ---------------------------------------------------------------------------
// The child and the party

#let child = (
  name: "Kabir",                   // printed in capitals, one sticker letter at a time
  age-word: "six",                 // "is turning six!"
  age-numeral: "6",                // on the big balloon
)

#let party = (
  when: ("Sunday 17 January", "4 pm to 7 pm"),
  where: ("14 Jacaranda Lane", "Bandra West, Mumbai"),
  theme: "Jungle safari.",         // printed in bold
  theme-note: "Come dressed as your favourite animal!",
  rsvp-by: "10 January",
  rsvp-contact: "Priya",
  rsvp-phone: "+91 00000 00000",
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  peach: rgb("#FFDCC4"),           // page background, top
  lilac: rgb("#DDCBF6"),           // page background, bottom
  grape: rgb("#43205F"),           // all running text, strings, RSVP bar
  white: rgb("#FFFFFF"),
  label: rgb("#A62A4C"),           // WHEN / WHERE labels
  pink: rgb("#E63E6D"),
  teal: rgb("#12A39A"),
  yellow: rgb("#FFC62B"),
  blue: rgb("#3F6FE0"),
  orange: rgb("#FF8A3D"),
  teal-deep: rgb("#0E8F87"),       // name letters only
  orange-deep: rgb("#E8641A"),     // name letters only
)

// Party colours for confetti, in order
#let confetti-colours = (colours.pink, colours.teal, colours.yellow, colours.blue, colours.orange)
// Colours and tilts of the name letters, cycled
#let letter-colours = (colours.pink, colours.blue, colours.teal-deep, colours.orange-deep)
#let letter-tilts = (-5deg, 4deg, -3deg, 5deg, -4deg)

// Balloons: width, centre x, top y (mm), colour. The last one is drawn on top.
#let balloons = (
  (w: 30, cx: 30, top: 20, fill: colours.teal, label: none),
  (w: 32, cx: 119, top: 16, fill: colours.yellow, label: none),
  (w: 46, cx: 74, top: 9, fill: colours.pink, label: child.age-numeral),
)

// ---------------------------------------------------------------------------
// Layout

#let page-w = 148mm
#let page-h = 210mm
#let tie = (74mm, 87mm)            // where the strings meet

// Background: 64 stepped bands from peach (top) to lilac (bottom)
#set page(width: page-w, height: page-h, margin: 0mm, fill: colours.peach,
  background: stack(..range(64).map(i => rect(width: page-w, height: page-h / 64,
    stroke: none,
    fill: color.mix((colours.peach, 100% - i / 63 * 100%), (colours.lilac, i / 63 * 100%))))))
#set text(font: "Noto Sans", fill: colours.grape, lang: "en", size: 10pt)
#set par(leading: 0.65em)

// 1. Confetti, thrown from a fixed seed
#{
  let s = 20260
  for i in range(140) {
    let vals = ()
    for _ in range(6) {
      s = calc.rem(s * 1103515245 + 12345, 2147483648)
      vals.push(calc.quo(s, 65536))
    }
    let x = calc.rem(vals.at(0), 1000) / 1000 * page-w
    let y = calc.rem(vals.at(1), 1000) / 1000 * page-h
    let shape = calc.rem(vals.at(2), 3)
    let col = confetti-colours.at(calc.rem(vals.at(3), 5))
    let angle = calc.rem(vals.at(4), 180) * 1deg
    let u = 1.6 + calc.rem(vals.at(5), 100) / 100 * 2.2
    let px = x / 1mm
    let py = y / 1mm
    if 18 < px and px < 130 and 84 < py and py < 200 { continue }
    if 12 < px and px < 136 and 8 < py and py < 80 and calc.rem(i, 3) != 0 { continue }
    let piece = if shape == 0 {
      circle(radius: u * 0.5mm, fill: col)
    } else if shape == 1 {
      rect(width: u * 1.5mm, height: u * 0.55mm, radius: 0.3mm, fill: col)
    } else {
      polygon(fill: col, (0mm, u * 1mm), (u * 0.6mm, 0mm), (u * 1.2mm, u * 1mm))
    }
    place(dx: x, dy: y, rotate(angle, piece))
  }
}

// 2. Strings, from each knot to the tie point
#for b in balloons {
  let x0 = b.cx * 1mm
  let y0 = (b.top + b.w * 1.2 + b.w * 0.09) * 1mm
  let tx = tie.at(0)
  let ty = tie.at(1)
  place(curve(stroke: 0.9pt + colours.grape,
    curve.move((x0, y0)),
    curve.cubic((x0 + 0.10 * (tx - x0), y0 + 0.55 * (ty - y0)),
      (tx - 0.35 * (tx - x0), ty - 0.25 * (ty - y0)), (tx, ty))))
}

// 3. Balloons
#for b in balloons {
  let w = b.w * 1mm
  let h = 1.2 * w
  place(dx: b.cx * 1mm - w / 2, dy: b.top * 1mm, curve(fill: b.fill,
    curve.move((0.5 * w, 0mm)),
    curve.cubic((0.80 * w, 0mm), (w, 0.20 * h), (w, 0.44 * h)),
    curve.cubic((w, 0.72 * h), (0.66 * w, 0.93 * h), (0.5 * w, h)),
    curve.cubic((0.34 * w, 0.93 * h), (0mm, 0.72 * h), (0mm, 0.44 * h)),
    curve.cubic((0mm, 0.20 * h), (0.20 * w, 0mm), (0.5 * w, 0mm)),
    curve.close()))
  // knot
  place(dx: b.cx * 1mm - 0.06 * w, dy: b.top * 1mm + h - 0.4mm,
    polygon(fill: b.fill, (0.06 * w, 0mm), (0.12 * w, 0.09 * w), (0mm, 0.09 * w)))
  // highlight
  place(dx: b.cx * 1mm - w / 2 + 0.20 * w, dy: b.top * 1mm + 0.13 * h,
    rotate(28deg, ellipse(width: 0.13 * w, height: 0.30 * w,
      fill: colours.white.transparentize(45%))))
  if b.label != none {
    place(dx: b.cx * 1mm - w / 2, dy: b.top * 1mm,
      box(width: w, height: 0.9 * h,
        align(center + horizon, text(size: 76pt, weight: "bold", fill: colours.white, b.label))))
  }
}

// "You're invited!"
#place(dx: 0mm, dy: 87mm, block(width: page-w, align(center,
  rotate(-3deg, text(font: "Libertinus Serif", style: "italic", weight: "bold",
    size: 28pt, [You’re invited!])))))

// 4. The name as sticker letters: white edges first, then the colours
#let sticker-name(name, size) = {
  let letters = upper(name).clusters()
  let one(ch, i, edge) = {
    let col = letter-colours.at(calc.rem(i, letter-colours.len()))
    let tilt = letter-tilts.at(calc.rem(i, letter-tilts.len()))
    if edge {
      rotate(tilt, text(size: size, weight: "bold", fill: colours.white,
        stroke: (paint: colours.white, thickness: 8pt, join: "round"), ch))
    } else {
      rotate(tilt, text(size: size, weight: "bold", fill: col, ch))
    }
  }
  let row(edge) = for (i, ch) in letters.enumerate() { box(one(ch, i, edge)) }
  box({
    place(top + left, row(true))
    row(false)
  })
}
#place(dx: 0mm, dy: 99mm, block(width: page-w, align(center, context {
  let natural = measure(sticker-name(child.name, 82pt)).width
  let size = if natural > 124mm { 82pt * (124mm / natural) } else { 82pt }
  sticker-name(child.name, size)
})))

#place(dx: 0mm, dy: 131mm, block(width: page-w, align(center,
  text(size: 16pt, weight: "bold")[is turning #child.age-word!])))

// 5. The WHEN / WHERE card
#let card-column(label, lines) = {
  text(size: 7.5pt, weight: "bold", tracking: 0.14em, fill: colours.label, upper(label))
  linebreak()
  text(size: 13pt, weight: "bold", lines.at(0))
  linebreak()
  text(size: 10pt, lines.at(1))
}
#place(dx: 16mm, dy: 143mm, block(width: page-w - 32mm, inset: (x: 7mm, y: 5mm),
  radius: 5mm, fill: colours.white,
  stroke: (paint: colours.grape, thickness: 1.2pt, dash: (3pt, 3pt)),
  grid(columns: (1fr, 1fr), column-gutter: 6mm,
    card-column("When", party.when),
    card-column("Where", party.where))))

#place(dx: 0mm, dy: 175mm, block(width: page-w, align(center,
  text(size: 10.5pt)[#text(weight: "bold")[Theme: #party.theme] #party.theme-note])))

// 6. RSVP bar
#place(dx: 30mm, dy: 185mm, block(width: page-w - 60mm, height: 11mm, radius: 5.5mm,
  fill: colours.grape, align(center + horizon,
    text(size: 10pt, fill: colours.white)[#text(weight: "bold")[RSVP] by #party.rsvp-by · #party.rsvp-contact · #party.rsvp-phone])))
