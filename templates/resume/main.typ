// Resume
//
// Fill in the blocks below: person, contact, skills, languages, jobs,
// education and projects. The colours block restyles everything. The layout
// after them only reads these values, so you should not need to edit it.
// It is built to fit one A4 page: keep the amount of text close to the
// sample (3 jobs, 2 degrees, 2 projects). All names, places and numbers here
// are made up.

// ---------------------------------------------------------------------------
// You

#let person = (
  name: "Ananya Rao",
  initials: "AR",                    // shown in the disc, 2 letters
  role: "Product Designer",
  summary: "Product designer with eight years of experience making everyday money tools simpler for first-time users. I lead small teams, test early with real people, and care about the last ten percent of polish. Looking for a senior role on a consumer product used across India.",
)

#let contact = (
  "ananya@ananyarao.example",
  "+91 00000 00000",
  "ananyarao.example",
  "Indiranagar, Bengaluru",
)

// Skills: level from 0 to 1 sets the bar length
#let skills = (
  (label: "Interaction design", level: 0.95),
  (label: "User research", level: 0.85),
  (label: "Prototyping", level: 0.9),
  (label: "Design systems", level: 0.8),
  (label: "Workshop facilitation", level: 0.7),
  (label: "HTML and CSS", level: 0.55),
)

// Languages: level from 0 to 5 sets the filled dots
#let languages = (
  (label: "English", level: 5),
  (label: "Kannada", level: 5),
  (label: "Hindi", level: 4),
  (label: "Tamil", level: 2),
)

// ---------------------------------------------------------------------------
// Experience, newest first

#let jobs = (
  (
    title: "Senior Product Designer",
    employer: "Moonlit Mango Labs, Bengaluru",
    dates: "2022 – now",
    bullets: (
      "Led the redesign of the bill-splitting flow, lifting completed splits by 31 percent in six months.",
      "Set up a shared design system used by four product teams and two agencies.",
      "Mentor three designers and run a fortnightly critique open to the whole company.",
    ),
  ),
  (
    title: "Product Designer",
    employer: "Bluebell Bazaar, Hyderabad",
    dates: "2019 – 2022",
    bullets: (
      "Designed the shopkeeper app in Telugu, Hindi and English for 40,000 small stores.",
      "Ran field research in twelve towns and turned the findings into a two-year roadmap.",
      "Cut onboarding from nine screens to four, with no drop in completed sign-ups.",
    ),
  ),
  (
    title: "Junior Designer",
    employer: "Studio Tamarind, Chennai",
    dates: "2017 – 2019",
    bullets: (
      "Produced interface designs and illustrations for nine client launches.",
      "Built the studio’s first prototype library, halving hand-over time.",
    ),
  ),
)

#let education = (
  (
    degree: "M.Des, Interaction Design",
    institution: "Western Ghats School of Design, Pune",
    dates: "2015 – 2017",
  ),
  (
    degree: "B.Tech, Computer Science",
    institution: "Chamundi Hills College of Engineering, Mysuru",
    dates: "2011 – 2015",
  ),
)

// Two projects, side by side
#let projects = (
  (
    title: "Pocket Stop",
    text: "A pocket timetable for Bengaluru city buses that works offline. 12,000 riders use it every month.",
  ),
  (
    title: "Rangoli Type",
    text: "A free set of 60 pattern tiles for designers, drawn from kolam and rangoli traditions.",
  ),
)

// ---------------------------------------------------------------------------
// Colours

#let colours = (
  paper: rgb("#FFFFFF"),         // main column background
  teal: rgb("#0E4A47"),          // sidebar, name, section headings
  teal-mid: rgb("#1F6763"),      // bar tracks and arcs (graphics only)
  coral: rgb("#F26B4E"),         // disc, bars, dots (graphics only)
  coral-dark: rgb("#B83A24"),    // role line, employer names
  ink: rgb("#1D2B2A"),           // body text
  muted: rgb("#55676A"),         // dates, institutions
  cream: rgb("#F4EFE6"),         // sidebar text
  mint: rgb("#A9D3CD"),          // sidebar headings and dots
  line: rgb("#CFDAD8"),          // rules and the timeline line
)

// ---------------------------------------------------------------------------
// Layout (reads only the values above)

#set page(paper: "a4", margin: 0mm, fill: colours.paper)
#set text(font: "Noto Sans", lang: "en", fill: colours.ink, size: 9.5pt)
#set par(leading: 0.62em, spacing: 0mm, justify: false)

// Sidebar and decoration
#place(top + left, dx: 0mm, dy: 0mm,
  block(width: 68mm, height: 297mm, fill: colours.teal, clip: true, {
    for r in (20, 32, 44) {
      place(top + left, dx: -r * 1mm, dy: (297 - r) * 1mm,
        circle(radius: r * 1mm, stroke: 6pt + colours.teal-mid))
    }
  }))

#place(top + left, dx: 16mm, dy: 18mm,
  circle(radius: 20mm, stroke: 1.2pt + colours.mint))
#place(top + left, dx: 14mm, dy: 16mm,
  circle(radius: 20mm, fill: colours.coral))
#place(top + left, dx: 14mm, dy: 16mm,
  box(width: 40mm, height: 40mm,
    align(center + horizon,
      text(size: 32pt, weight: "bold", fill: colours.teal, tracking: 0.02em,
        person.initials))))

#place(top + left, dx: 184mm, dy: 0mm,
  block(width: 26mm, height: 26mm, clip: true,
    place(top + left, dx: 0mm, dy: -26mm,
      circle(radius: 26mm, fill: colours.coral))))
#place(top + left, dx: 180mm, dy: 24mm,
  circle(radius: 3.5mm, fill: colours.teal))

// Sidebar text
#let side-heading(body) = text(size: 8pt, weight: "bold", fill: colours.mint,
  tracking: 0.14em, upper(body))

#place(top + left, dx: 10mm, dy: 66mm,
  block(width: 48mm, {
    set text(size: 9pt, fill: colours.cream)
    set par(leading: 0.62em)
    side-heading("Contact")
    v(3.5mm)
    contact.join(linebreak())

    v(9mm)
    side-heading("Skills")
    v(3.5mm)
    for (i, s) in skills.enumerate() {
      if i > 0 { v(3.2mm) }
      s.label
      v(1.5mm)
      box(width: 48mm, height: 2.2mm, {
        rect(width: 48mm, height: 2.2mm, radius: 1.1mm, fill: colours.teal-mid)
        place(top + left,
          rect(width: s.level * 48mm, height: 2.2mm, radius: 1.1mm, fill: colours.coral))
      })
    }

    v(9mm)
    side-heading("Languages")
    v(2.2mm)
    for l in languages {
      block(width: 48mm, height: 5.2mm, below: 0mm,
        grid(columns: (1fr, auto), align: horizon,
          l.label,
          box(height: 5.2mm, stack(dir: ltr, spacing: 1.3mm,
            ..range(5).map(i => if i < l.level {
              circle(radius: 1.35mm, fill: colours.mint, stroke: 0.8pt + colours.mint)
            } else {
              circle(radius: 1.35mm, stroke: 0.8pt + colours.mint)
            })))))
    }
  }))

// Name, role, short bar
#place(top + left, dx: 80mm, dy: 19mm,
  text(size: 40pt, weight: "bold", fill: colours.teal, tracking: -0.015em, person.name))
#place(top + left, dx: 80mm, dy: 35.5mm,
  text(size: 10.5pt, weight: "bold", fill: colours.coral-dark, tracking: 0.12em,
    upper(person.role)))
#place(top + left, dx: 80mm, dy: 41.5mm,
  rect(width: 20mm, height: 2.2mm, radius: 1.1mm, fill: colours.coral))

// Main column
#let section(title) = {
  v(11mm)
  grid(columns: (auto, 1fr), column-gutter: 3mm, align: horizon,
    text(size: 10.5pt, weight: "bold", fill: colours.teal, tracking: 0.1em, upper(title)),
    line(length: 100%, stroke: 0.8pt + colours.line))
  v(4.5mm)
}

#let dated(left, dates) = grid(columns: (1fr, auto), align: bottom,
  left,
  text(size: 8.5pt, fill: colours.muted, dates))

#let bullet(body) = grid(columns: (3.4mm, 1fr),
  place(top + left, dx: 0mm, dy: 0.5mm,
    // x-height middle of the first line
    move(dy: 4.2pt - 0.7mm, circle(radius: 0.7mm, fill: colours.teal))),
  body)

#let job-body(j) = {
  dated(text(size: 11pt, weight: "bold", j.title), j.dates)
  v(1.6mm)
  text(size: 9pt, weight: "bold", fill: colours.coral-dark, j.employer)
  v(2.4mm)
  for (i, b) in j.bullets.enumerate() {
    if i > 0 { v(1.8mm) }
    bullet(b)
  }
}

#let dot-y = 4.9pt  // middle of the job title's x-height

#place(top + left, dx: 80mm, dy: 49mm,
  block(width: 116mm, {
    text(size: 10pt, person.summary)
    section("Experience")
    for (i, j) in jobs.enumerate() {
      if i > 0 { v(6mm) }
      context {
        let h = measure(block(width: 108mm, job-body(j))).height
        grid(columns: (8mm, 108mm),
          {
            if i < jobs.len() - 1 {
              place(top + left, dx: 1.6mm, dy: dot-y,
                line(start: (0mm, 0mm), end: (0mm, h + 6mm), stroke: 1pt + colours.line))
            }
            if i == 0 {
              place(top + left, dx: 0mm, dy: dot-y - 1.6mm,
                circle(radius: 1.6mm, fill: colours.coral))
            } else {
              place(top + left, dx: 0mm, dy: dot-y - 1.6mm,
                circle(radius: 1.6mm, fill: colours.paper, stroke: 1.3pt + colours.coral))
            }
          },
          job-body(j))
      }
    }

    section("Education")
    for (i, e) in education.enumerate() {
      if i > 0 { v(4mm) }
      dated(text(size: 10.5pt, weight: "bold", e.degree), e.dates)
      v(1.8mm)
      text(fill: colours.muted, e.institution)
    }

    section("Projects")
    grid(columns: (1fr, 1fr), column-gutter: 6mm,
      ..projects.map(p => {
        line(length: 100%, stroke: 2pt + colours.teal)
        v(3mm)
        text(size: 10.5pt, weight: "bold", p.title)
        v(2mm)
        p.text
      }))
  }))
