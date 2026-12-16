// Certificate
//
// Fill in the blocks below: the school, the recipient and the two
// signatories. The colours block restyles the whole page. The layout after
// them only reads these values, so you should not need to edit it. The page
// is A4 landscape and fits on one sheet. A very long recipient name is
// scaled down to fit. All names, places and numbers here are made up.

// ---------------------------------------------------------------------------
// The school (printed small above the title)

#let school = (
  name: "Aravalli Public School",
  city: "Jaipur",
)

// ---------------------------------------------------------------------------
// The certificate

#let certificate = (
  title: "Certificate",             // printed in capitals
  subtitle: "of Achievement",
  presented-to: "This is presented to",
  recipient: "Ishaan Mehta",
  reason: "for winning first place in the Inter-School Science Fair 2026",
  date: "12 December 2026",
  place: "Jaipur, Rajasthan",
)

// ---------------------------------------------------------------------------
// The two people who sign (left, right)

#let signatories = (
  (name: "Dr Kavita Sharma", role: "Principal"),
  (name: "Rohan Bhatt", role: "Science Co-ordinator"),
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  paper: rgb("#FBF6EA"),        // page background
  watermark: rgb("#F1E6CC"),    // faint guilloche lines behind the name
  navy: rgb("#14213D"),         // frame, title, name, reason, signatory names
  gold: rgb("#C0902F"),         // borders, ornaments, rules, rosette
  gold-light: rgb("#E2B84B"),   // seal star and ring
  gold-dark: rgb("#806010"),    // subtitle and school line
  muted: rgb("#4E5568"),        // small grey-blue text
  ribbon: rgb("#A32A1E"),       // right ribbon tail
  ribbon-dark: rgb("#7E1F16"),  // left ribbon tail
)

// ===========================================================================
// Layout (reads only the values above)

#set page(paper: "a4", flipped: true, margin: 0mm, fill: colours.paper)
#set text(font: "Libertinus Serif", fill: colours.navy, lang: "en")

#let W = 297mm
#let H = 210mm

// Centred line whose y is the baseline. Tracked lines get the tracking as
// extra space before the first letter so they centre optically.
#let line-at(y, body) = place(top + left, dx: 0mm, dy: y, block(
  width: W,
  align(center, { set text(top-edge: "baseline", bottom-edge: "baseline"); body }),
))
#let tracked(size, tr, body) = text(size: size, tracking: tr * 1em, {
  h(tr * size)
  body
})

// 1. Guilloche watermark
#place(top + left, dx: W / 2, dy: 100mm, {
  for i in range(18) {
    place(dx: -78mm, dy: -30mm, rotate(i * 10deg, ellipse(width: 156mm, height: 60mm, stroke: 0.6pt + colours.watermark)))
  }
})

// 2. Frame
#place(top + left, dx: 8mm, dy: 8mm, rect(width: W - 16mm, height: H - 16mm, stroke: 5mm + colours.navy))

// 3. Double gold border
#place(top + left, dx: 13.5mm, dy: 13.5mm, rect(width: W - 27mm, height: H - 27mm, stroke: 1.2pt + colours.gold))
#place(top + left, dx: 15.5mm, dy: 15.5mm, rect(width: W - 31mm, height: H - 31mm, stroke: 0.5pt + colours.gold))

// 4. Corner ornaments (sx, sy are +1 or -1: which way the corner faces)
#let corner(x, y, sx, sy) = place(top + left, dx: x, dy: y, {
  for (r, w) in ((9mm, 1.2pt), (13mm, 0.8pt), (17mm, 0.5pt)) {
    place(
      dx: if sx > 0 { 0mm } else { -r },
      dy: if sy > 0 { 0mm } else { -r },
      box(width: r, height: r, clip: true, place(
        dx: if sx > 0 { -r } else { 0mm },
        dy: if sy > 0 { -r } else { 0mm },
        circle(radius: r - 0.6pt, stroke: w + colours.gold),
      )),
    )
  }
  place(dx: -3.2mm, dy: -3.2mm, rotate(45deg, rect(width: 6.4mm, height: 6.4mm, fill: colours.gold)))
  place(dx: -1.4mm, dy: -1.4mm, rotate(45deg, rect(width: 2.8mm, height: 2.8mm, fill: colours.navy)))
})
#corner(15.5mm, 15.5mm, 1, 1)
#corner(W - 15.5mm, 15.5mm, -1, 1)
#corner(15.5mm, H - 15.5mm, 1, -1)
#corner(W - 15.5mm, H - 15.5mm, -1, -1)

// Text
#line-at(30mm, text(font: "Noto Sans", size: 8.5pt, weight: "bold", fill: colours.gold-dark, tracked(8.5pt, 0.3, upper(school.name + " · " + school.city))))
#line-at(52mm, text(size: 48pt, weight: "bold", tracking: 0.14em, { h(0.14 * 48pt); upper(certificate.title) }))
#line-at(64mm, text(size: 22pt, style: "italic", fill: colours.gold-dark, certificate.subtitle))

// 5. Divider
#place(top + left, dx: W / 2 - 35mm, dy: 70.5mm, box(width: 70mm, grid(
  columns: (1fr, auto, 1fr),
  column-gutter: 2mm,
  align: horizon,
  line(length: 100%, stroke: 0.8pt + colours.gold),
  rotate(45deg, rect(width: 2.4mm, height: 2.4mm, fill: colours.gold)),
  line(length: 100%, stroke: 0.8pt + colours.gold),
)))

#line-at(84mm, text(size: 13pt, style: "italic", fill: colours.muted, certificate.presented-to))

// Recipient, scaled down if wider than 190 mm at 56 pt
#line-at(107mm, context {
  let make(size) = text(size: size, weight: "bold", style: "italic", certificate.recipient)
  let w = measure(make(56pt)).width
  make(if w > 190mm { 56pt * (190mm / w) } else { 56pt })
})

// 6. Rule under the name
#place(top + left, dx: W / 2 - 62mm, dy: 113mm, line(length: 124mm, stroke: 0.8pt + colours.gold))

#line-at(123mm, text(size: 13.5pt, certificate.reason))
#line-at(132mm, text(font: "Noto Sans", size: 9pt, fill: colours.muted, tracked(9pt, 0.08, certificate.date + " · " + certificate.place)))

// Signatures: line at y = 172, name baseline 177.5, role baseline 182
#let signature(x, who) = {
  place(top + left, dx: x, dy: 172mm, line(length: 62mm, stroke: 0.8pt + colours.navy))
  place(top + left, dx: x, dy: 177.5mm, block(width: 62mm, align(center, {
    set text(top-edge: "baseline", bottom-edge: "baseline")
    text(size: 11pt, weight: "bold", who.name)
  })))
  place(top + left, dx: x, dy: 182mm, block(width: 62mm, align(center, {
    set text(top-edge: "baseline", bottom-edge: "baseline")
    text(font: "Noto Sans", size: 7.5pt, fill: colours.muted, tracked(7.5pt, 0.12, upper(who.role)))
  })))
}
#signature(38mm, signatories.at(0))
#signature(197mm, signatories.at(1))

// 7. Seal
#let seal(cx, cy) = {
  let tail(ang, col) = place(top + left, dx: cx, dy: cy, rotate(ang, origin: top + left, place(dx: -6.5mm, dy: 6mm, polygon(
    fill: col,
    (0mm, 0mm), (13mm, 0mm), (13mm, 26mm), (6.5mm, 21mm), (0mm, 26mm),
  ))))
  tail(16deg, colours.ribbon-dark)
  tail(-16deg, colours.ribbon)
  for i in range(16) {
    let a = i * 22.5deg
    place(top + left, dx: cx + 12.8mm * calc.sin(a) - 4.2mm, dy: cy - 12.8mm * calc.cos(a) - 4.2mm, circle(radius: 4.2mm, fill: colours.gold))
  }
  place(top + left, dx: cx - 14mm, dy: cy - 14mm, circle(radius: 14mm, fill: colours.gold))
  place(top + left, dx: cx - 11.5mm, dy: cy - 11.5mm, circle(radius: 11.5mm, fill: colours.navy, stroke: 1pt + colours.gold-light))
  let pts = range(10).map(i => {
    let r = if calc.even(i) { 7mm } else { 2.9mm }
    let a = -90deg + i * 36deg
    (r * calc.cos(a) + 7mm, r * calc.sin(a) + 7mm)
  })
  place(top + left, dx: cx - 7mm, dy: cy - 7mm, polygon(fill: colours.gold-light, ..pts))
}
#seal(W / 2, 159mm)
