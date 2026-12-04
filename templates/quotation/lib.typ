// Shared helpers for the public templates.
//
// The master copy lives in templates/_shared/lib.typ. Every template carries
// an identical copy as <slug>/lib.typ so it compiles on its own, offline,
// without registry packages. Edit the master, then run
// `bash templates/sync-lib.sh`; `bash templates/check.sh` fails while any
// copy differs.
//
// Use it from a template's main.typ:
//
//   #import "lib.typ": *
//   #show: doc-setup.with(title: "Tax invoice", footer-note: accounting-note)
//
// Keep this file plain Typst (calc, str, arrays, dictionaries, grid, table):
// the browser preview runs an older Typst than the CLI.
//
// Every template is set to look like LaTeX's `article` class at 10 pt:
// New Computer Modern, justified text, LaTeX heading sizes and numbering,
// booktabs-style tables and a centred page number. doc-setup() does most of
// it, so the templates stay alike.
//
// Do not type arrow or tick characters (→ ← ↑ ↓ ✓) in templates: they may be
// missing from the font. Use `checkbox()` / `tick` instead.

// ---------------------------------------------------------------------------
// Labels

#let legal-note = "Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign."
#let accounting-note = "Check the GST fields with your accountant before issuing."

// ---------------------------------------------------------------------------
// Colours. LaTeX documents are black on white: text, secondary labels and
// rules are all black. The three names stay so templates can keep using them.

#let ink = black
#let muted = black
#let hairline = black

// Booktabs rule widths: \heavyrulewidth and \lightrulewidth.
#let heavy-rule = 0.08em
#let light-rule = 0.05em

// ---------------------------------------------------------------------------
// Money

// An amount in rupees as whole paise (an integer), rounding half away from
// zero: to-paise(0.125) -> 13. With `decimals` other than 2 it counts units
// of that many decimal places instead (decimals: 0 gives whole rupees).
// The scaled amount is first rounded to 6 decimal places so binary float
// noise does not decide the result (1.005 * 100 is 100.49999999999999 as a
// float, but 100.5 paise is meant).
#let to-paise(amount, decimals: 2) = {
  let scaled = amount * calc.pow(10, decimals)
  if type(scaled) == int { return scaled }
  let scaled = calc.round(float(scaled), digits: 6)
  let whole = int(calc.floor(calc.abs(scaled) + 0.5))
  if scaled < 0 { -whole } else { whole }
}

// Indian digit grouping of a string of digits: "12345678" -> "1,23,45,678".
#let _group-indian(digits) = {
  if digits.len() <= 3 { return digits }
  let head = digits.slice(0, digits.len() - 3)
  let groups = ()
  while head.len() > 2 {
    groups.insert(0, head.slice(head.len() - 2))
    head = head.slice(0, head.len() - 2)
  }
  groups.insert(0, head)
  groups.join(",") + "," + digits.slice(digits.len() - 3)
}

// An amount in rupees with the ₹ sign, Indian digit grouping and a true
// minus sign (U+2212) for negatives.
//   inr(123456.789)            -> "₹1,23,456.79"
//   inr(-1500)                 -> "−₹1,500.00"
//   inr(47200, decimals: 0)    -> "₹47,200"
#let inr(amount, decimals: 2) = {
  let units = to-paise(amount, decimals: decimals)
  let sign = if units < 0 { "−" } else { "" }
  let units = calc.abs(units)
  let scale = calc.pow(10, decimals)
  let whole = _group-indian(str(calc.quo(units, scale)))
  if decimals == 0 { return sign + "₹" + whole }
  let fraction = str(calc.rem(units, scale))
  sign + "₹" + whole + "." + "0" * (decimals - fraction.len()) + fraction
}

#let _ones = (
  "Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
  "Seventeen", "Eighteen", "Nineteen",
)
#let _tens = ("", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety")

// 1..99 in words.
#let _words-below-hundred(n) = {
  if n < 20 { return _ones.at(n) }
  let tens = _tens.at(calc.quo(n, 10))
  let ones = calc.rem(n, 10)
  if ones == 0 { tens } else { tens + "-" + _ones.at(ones) }
}

// 1..999 in words.
#let _words-below-thousand(n) = {
  let parts = ()
  let hundreds = calc.quo(n, 100)
  let rest = calc.rem(n, 100)
  if hundreds > 0 { parts.push(_ones.at(hundreds) + " Hundred") }
  if rest > 0 { parts.push(_words-below-hundred(rest)) }
  parts.join(" ")
}

// A positive whole number in words in the Indian system (thousand, lakh,
// crore). A hundred crore reads "One Hundred Crore".
#let _words-indian(n) = {
  let parts = ()
  let crore = calc.quo(n, 10000000)
  let below-crore = calc.rem(n, 10000000)
  let lakh = calc.quo(below-crore, 100000)
  let below-lakh = calc.rem(below-crore, 100000)
  let thousand = calc.quo(below-lakh, 1000)
  let rest = calc.rem(below-lakh, 1000)
  if crore > 0 { parts.push(_words-indian(crore) + " Crore") }
  if lakh > 0 { parts.push(_words-below-hundred(lakh) + " Lakh") }
  if thousand > 0 { parts.push(_words-below-hundred(thousand) + " Thousand") }
  if rest > 0 { parts.push(_words-below-thousand(rest)) }
  parts.join(" ")
}

// An amount in rupees in words, as printed on invoices and receipts.
//   inr-words(47200)    -> "Rupees Forty-Seven Thousand Two Hundred Only"
//   inr-words(1234.5)   -> "Rupees One Thousand Two Hundred Thirty-Four and Fifty Paise Only"
//   inr-words(0.5)      -> "Fifty Paise Only"
//   inr-words(1.01)     -> "Rupees One and One Paisa Only"
//   inr-words(-1500)    -> "Minus Rupees One Thousand Five Hundred Only"
#let inr-words(amount) = {
  let total = to-paise(amount)
  let sign = if total < 0 { "Minus " } else { "" }
  let total = calc.abs(total)
  let rupees = calc.quo(total, 100)
  let paise = calc.rem(total, 100)
  if rupees == 0 and paise == 0 { return "Rupees Zero Only" }
  let parts = ()
  if rupees > 0 { parts.push("Rupees " + _words-indian(rupees)) }
  if paise > 0 { parts.push(_words-below-hundred(paise) + if paise == 1 { " Paisa" } else { " Paise" }) }
  sign + parts.join(" and ") + " Only"
}

// An amount kept in whole paise (an integer), printed with inr():
//   money(6856300) -> "₹68,563.00"
#let money(paise) = inr(paise / 100)

// A rate in per cent, without a trailing ".0": percent(18) -> "18%",
// percent(2.5) -> "2.5%".
#let percent(rate) = if rate == calc.floor(rate) { str(int(rate)) + "%" } else { str(rate) + "%" }

// ---------------------------------------------------------------------------
// GST state codes (the first two digits of a GSTIN)

#let _state-codes = (
  "jammu and kashmir": "01",
  "himachal pradesh": "02",
  "punjab": "03",
  "chandigarh": "04",
  "uttarakhand": "05",
  "haryana": "06",
  "delhi": "07",
  "rajasthan": "08",
  "uttar pradesh": "09",
  "bihar": "10",
  "sikkim": "11",
  "arunachal pradesh": "12",
  "nagaland": "13",
  "manipur": "14",
  "mizoram": "15",
  "tripura": "16",
  "meghalaya": "17",
  "assam": "18",
  "west bengal": "19",
  "jharkhand": "20",
  "odisha": "21",
  "chhattisgarh": "22",
  "madhya pradesh": "23",
  "gujarat": "24",
  "dadra and nagar haveli and daman and diu": "26",
  "maharashtra": "27",
  "karnataka": "29",
  "goa": "30",
  "lakshadweep": "31",
  "kerala": "32",
  "tamil nadu": "33",
  "puducherry": "34",
  "andaman and nicobar islands": "35",
  "telangana": "36",
  "andhra pradesh": "37",
  "ladakh": "38",
  "other territory": "97",
)

// The two-digit GST code of a state or union territory, from its name:
// state-code("Maharashtra") -> "27". Case and "&" for "and" do not matter.
// Stops with an error naming the input when the name is unknown.
#let state-code(name) = {
  let key = lower(name.trim()).replace("&", "and").replace(regex("\s+"), " ")
  let code = _state-codes.at(key, default: none)
  if code == none {
    panic("unknown state or union territory \"" + name + "\"; write its full name, e.g. \"Maharashtra\" or \"Tamil Nadu\"")
  }
  code
}

// ---------------------------------------------------------------------------
// GST

// Stops the compile with a readable message when a party's GSTIN is set but
// is not 15 characters or does not start with the code of its state.
// A party without a GSTIN (none, or no `gstin` key) passes.
//   #check-gstin(seller)
#let check-gstin(p) = {
  let gstin = p.at("gstin", default: none)
  if gstin != none {
    assert(gstin.len() == 15, message: p.name + ": a GSTIN has 15 characters")
    assert(
      gstin.slice(0, 2) == state-code(p.state),
      message: p.name + ": GSTIN " + gstin + " does not start with the code of " + p.state,
    )
  }
}

// GST on each item line, in whole paise. Each item needs qty, rate (per
// unit, in rupees, before GST) and gst (the rate in %); other keys are kept.
// Adds to each item:
//   taxable  qty × rate
//   cgst, sgst  half the rate each, when `intra-state` (else 0)
//   igst     the full rate, when not `intra-state` (else 0)
//   total    taxable + cgst + sgst + igst
// Tax is rounded per line, half away from zero, so CGST and SGST are always
// equal and every total built from these lines agrees with them.
//   #let lines = gst-lines(items, state-code(seller.state) == state-code(place-of-supply))
#let gst-lines(items, intra-state) = items.map(item => {
  let taxable = to-paise(item.qty * item.rate)
  let tax = if intra-state {
    let half = to-paise(taxable / 100 * item.gst / 200)
    (cgst: half, sgst: half, igst: 0)
  } else {
    (cgst: 0, sgst: 0, igst: to-paise(taxable / 100 * item.gst / 100))
  }
  (..item, taxable: taxable, ..tax, total: taxable + tax.cgst + tax.sgst + tax.igst)
})

// Sums of gst-lines() rows, in paise: taxable, cgst, sgst, igst, tax (all
// three taxes) and total (taxable + tax).
#let gst-totals(lines) = {
  let sum(field) = lines.map(row => row.at(field)).sum(default: 0)
  let tax = sum("cgst") + sum("sgst") + sum("igst")
  (
    taxable: sum("taxable"),
    cgst: sum("cgst"),
    sgst: sum("sgst"),
    igst: sum("igst"),
    tax: tax,
    total: sum("taxable") + tax,
  )
}

// gst-lines() rows grouped by HSN/SAC code (key `hsn`) and GST rate, in order
// of first appearance: one (hsn, gst, taxable, cgst, sgst, igst) per group.
#let gst-groups(lines) = {
  let groups = (:)
  for row in lines {
    let key = row.hsn + " " + str(row.gst)
    let group = groups.at(key, default: (hsn: row.hsn, gst: row.gst, taxable: 0, cgst: 0, sgst: 0, igst: 0))
    for field in ("taxable", "cgst", "sgst", "igst") {
      group.insert(field, group.at(field) + row.at(field))
    }
    groups.insert(key, group)
  }
  groups.values()
}

// ---------------------------------------------------------------------------
// Page setup

// LaTeX `article` measurements at 10 pt, as Typst spacing. Typst measures
// the gap between blocks from the baseline of one line to the cap height of
// the next, so each gap is LaTeX's baseline-to-baseline distance less the
// cap height of the following line (0.683 em in New Computer Modern).
#let _cap = 0.683
// 12 pt baselines (\baselineskip) for 10 pt type.
#let _leading = (1.2 - _cap) * 1em
// \section: \Large (14.4 pt on 18 pt), 3.5 ex above and 2.3 ex below.
// \subsection: \large (12 pt on 14 pt), 3.25 ex above and 1.5 ex below.
// \subsubsection: \normalsize, 3.25 ex above and 1.5 ex below.
// 1 ex is 0.431 em. Sizes and gaps are in pt of the 10 pt body.
#let _heading-style = (
  (size: 14.4pt, line: 18pt, above: 15.07pt + 18pt - 14.4pt * _cap, below: 9.9pt + 12pt - 10pt * _cap),
  (size: 12pt, line: 14pt, above: 13.99pt + 14pt - 12pt * _cap, below: 6.46pt + 12pt - 10pt * _cap),
  (size: 10pt, line: 12pt, above: 13.99pt + 12pt - 10pt * _cap, below: 6.46pt + 12pt - 10pt * _cap),
)

// An email address, or a web address starting "www." or "http(s)://".
#let _address = regex("[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?:https?://)?www\.[\w-]+(?:\.[\w-]+)+(?:/[\w./-]*)?")

// The space above a section heading (level 1), for a block that holds one
// and so stands in for it: a heading inside an unbreakable block or a grid
// gets only the block's spacing, so give the block this:
//   #block(breakable: false, above: section-above)[#clause[...][...] ...]
#let section-above = _heading-style.at(0).above

// The paragraph indent in prose documents. A block drops it from its first
// paragraph; to keep it: #set par(first-line-indent: (amount: par-indent, all: true))
#let par-indent = 1.5em

// The space booktabs leaves below and above a rule (\belowrulesep and
// \aboverulesep): 0.65 ex and 0.4 ex.
#let _below-rule = 2.8pt
#let _above-rule = 1.72pt

// A table inset as all four sides, or none if it is not one value for every
// cell (a function or an array). `own` is the table's inset and `base` the
// set-rule value (`table.inset` in context): Typst gives back only the sides
// a table sets and fills the rest from the set rules, so a side missing from
// `own`, or set to none, comes from `base`; one missing from both is 0 pt.
#let _full-inset(own, base) = {
  let sides(v) = if type(v) in (length, relative) {
    (left: v, top: v, right: v, bottom: v)
  } else if type(v) == dictionary {
    let rest = v.at("rest", default: none)
    let x = v.at("x", default: rest)
    let y = v.at("y", default: rest)
    (
      left: v.at("left", default: x), top: v.at("top", default: y),
      right: v.at("right", default: x), bottom: v.at("bottom", default: y),
    )
  } else { none }
  let own = sides(own)
  if own == none { return none }
  let base = sides(base)
  // A side to fill from a set rule that gives the inset per cell: keep the
  // table as it is.
  if base == none and own.values().contains(none) { return none }
  let full = (:)
  for (side, value) in own {
    if value == none { value = base.at(side) }
    full.insert(side, if value == none { 0pt } else { value })
  }
  full
}

// Show rule for tables: adds the bottom rule, and booktabs' space next to
// every rule, as extra inset on the rows either side of it (never as rows
// of their own, which a page break could split off, leaving a header alone
// on the next page). The bottom rule is written with `start: 0`, which
// marks a table already done.
#let _booktabs(it) = context {
  let last = it.children.at(-1, default: none)
  if last != none and last.func() == table.hline and last.at("start", default: none) == 0 {
    return it
  }
  let bottom-rule = table.hline(stroke: heavy-rule + black, start: 0)
  let fields = it.fields()
  let _ = fields.remove("children")
  let inset = _full-inset(it.inset, table.inset)
  if inset == none {
    // An inset given per cell (a function or an array): keep it.
    return table(..fields, ..it.children, bottom-rule)
  }
  // Walk the cells as the table places them, left to right a row at a time
  // (the templates use no rowspan and no explicit x or y), to find the rows
  // that have a rule above them and the rows that have one below.
  let columns = if type(it.columns) == array { it.columns.len() } else if type(it.columns) == int { it.columns } else { 1 }
  let cells = it.children.map(c => if c.func() in (table.header, table.footer) { c.children } else { (c,) }).flatten()
  let pos = 0
  let under-rule = (0,)
  let over-rule = ()
  for c in cells {
    if c.func() == table.hline {
      let row = calc.quo(pos + columns - 1, columns)
      under-rule.push(row)
      over-rule.push(row - 1)
    } else if c.func() != table.vline {
      let span = if c.func() == table.cell { c.at("colspan", default: 1) } else { 1 }
      if calc.rem(pos, columns) + span > columns { pos = (calc.quo(pos, columns) + 1) * columns }
      pos += span
    }
  }
  over-rule.push(calc.quo(pos + columns - 1, columns) - 1)
  fields.insert("inset", (x, y) => (
    ..inset,
    top: inset.top + if y in under-rule { _below-rule } else { 0pt },
    bottom: inset.bottom + if y in over-rule { _above-rule } else { 0pt },
  ))
  table(..fields, ..it.children, bottom-rule)
}

// Base page and type settings shared by every template:
//   #show: doc-setup.with(title: "Tax invoice", footer-note: accounting-note)
// Sets the PDF title (the document prints its own title), and the LaTeX
// look: A4 with 1 in margins; New Computer Modern 10 pt on 12 pt with lining
// figures; justified, hyphenated paragraphs; LaTeX section sizes, spacing
// and numbering ("1", a 1 em gap, no full stop); LaTeX list labels and
// indents; booktabs tables (a heavy rule above and below, a light rule under
// the header, none between rows); and a footer with the page number alone,
// centred, and the optional note in 8 pt directly above it.
//
// `prose: true` is for running text (agreements, policies, handbooks,
// minutes): each paragraph starts with a 1.5 em indent and there is no
// extra space between paragraphs, except the first after a heading, which
// is not indented. Without it (invoices, forms, checklists) paragraphs are
// not indented and keep a blank line's space between them.
#let doc-setup(title: none, footer-note: none, prose: false, body) = {
  set document(title: title) if title != none
  set page(
    paper: "a4",
    margin: 1in,
    // LaTeX's plain page style: the page number 30 pt below the last line
    // of the text (\footskip).
    footer-descent: 30pt - 10pt * _cap,
    footer: context {
      set align(center)
      set par(first-line-indent: 0pt, justify: false, leading: _leading)
      if footer-note != none {
        // The note sits in the gap above the page number, its baseline 11 pt
        // above the number's, so the number stays where LaTeX puts it.
        place(top + center, dy: -(11pt - 10pt * _cap) - 8pt * _cap, text(size: 8pt, footer-note))
      }
      counter(page).display()
    },
  )
  // "Libertinus Serif" draws only glyphs that New Computer Modern lacks.
  // Both are bundled with Typst and loaded by the browser preview. In the
  // Typst 0.15 CLI, New Computer Modern has ₹ in all four faces, so the
  // fallback is never used there, and check.sh fails if a PDF embeds it.
  // The browser's New Computer Modern (from typst-assets) has ₹ in Regular,
  // Bold and Italic but not in Bold Italic; there Libertinus Serif draws it.
  // So do not set an amount in bold italic.
  set text(
    font: ("New Computer Modern", "Libertinus Serif"),
    size: 10pt,
    number-type: "lining",
    fill: black,
    lang: "en",
    region: "IN",
    hyphenate: true,
    // Plain LaTeX does not let punctuation hang into the margin.
    overhang: false,
  )
  set par(
    justify: true,
    leading: _leading,
    spacing: if prose { _leading } else { 1.2em },
    first-line-indent: if prose { par-indent } else { 0pt },
  )
  // Space around tables, grids, lists and other blocks. Set apart from the
  // paragraph spacing: a block's spacing defaults to the paragraph spacing,
  // which is 0 pt in prose. 1.2 em is close to LaTeX's \topsep around a
  // list or table (8 pt more than the 12 pt line).
  set block(spacing: 1.2em)

  // Email and web addresses may break after "@", "." and "/", as LaTeX's
  // \url allows, so a long one does not leave a very loose justified line
  // before it. Each piece is set in a box: the line can break between boxes,
  // and no character is added to the text (a copied address stays intact).
  show _address: it => it.text.matches(regex("[^@./]*[@./]?")).map(m => m.text).filter(t => t != "").map(t => box(text(hyphenate: false, t))).join()

  // Headings: bold, black, LaTeX sizes; numbered headings as "1  Title".
  set heading(numbering: none)
  show heading: it => {
    let style = _heading-style.at(calc.min(it.level, 3) - 1)
    block(above: style.above, below: style.below, sticky: true, {
      set text(size: style.size, weight: "bold", hyphenate: false)
      set par(justify: false, first-line-indent: 0pt, leading: style.line - style.size * _cap)
      if it.numbering != none {
        counter(heading).display(it.numbering)
        h(1em)
      }
      it.body
    })
  }
  // A table of contents as LaTeX sets it: sections in bold, without dots.
  show outline.entry.where(level: 1): set block(above: 1em)
  show outline.entry.where(level: 1): set outline.entry(fill: none)
  show outline.entry.where(level: 1): set text(weight: "bold")

  // Lists: "•", "–", "∗" and "1.", "(a)", "i.", "A.", with the label
  // ending 0.5 em before the text and the text 2.5 em in (\leftmargini).
  set list(marker: ([•], [–], [∗]), indent: 1.22em, body-indent: 0.5em)
  set enum(
    full: true,
    indent: 1.22em,
    body-indent: 0.5em,
    numbering: (..levels) => {
      let levels = levels.pos()
      let pattern = ("1.", "(a)", "i.", "A.").at(calc.min(levels.len(), 4) - 1)
      numbering(pattern, levels.last())
    },
  )

  // Booktabs tables: a heavy rule above and below (\toprule, \bottomrule),
  // the light rule under the header from table-head() (\midrule), and none
  // between rows. Cells are 6 pt from the column edge (\tabcolsep) and rows
  // sit 12 pt apart (a 0.7 and 0.3 \baselineskip strut); the show rule adds
  // booktabs' space next to each rule (\belowrulesep, \aboverulesep).
  set table(
    stroke: (x, y) => if y == 0 { (top: heavy-rule + black) },
    inset: (x: 6pt, top: 12pt * 0.7 - 10pt * _cap, bottom: 12pt * 0.3),
  )
  show table: set text(number-width: "tabular")
  show table: set par(justify: false)
  show table: _booktabs
  body
}

// The title of a running-text document, set like LaTeX's \maketitle: the
// title centred in 17.28 pt (\LARGE), then the author lines and the date
// lines centred in 12 pt (\large), then 1.5 em of space. `author` and `date`
// are optional content; a party() block works as the author (its name is
// set in the regular weight here, as LaTeX sets \author).
//   #title-block([Leave policy], author: party(company), date: [4 Dec 2026])
#let title-block(title, author: none, date: none) = {
  // \null\vskip 2em, then the title's 22 pt line: its baseline 52 pt below
  // the top of the text.
  v(52pt - 17.28pt * _cap)
  set align(center)
  set par(justify: false, first-line-indent: 0pt)
  block(below: 0pt, {
    set par(leading: 22pt - 17.28pt * _cap)
    text(size: 17.28pt, title)
  })
  set text(size: 12pt)
  set par(leading: 14pt - 12pt * _cap)
  if author != none {
    // \vskip 1.5em, then 14 pt lines.
    v(15pt + 14pt - 12pt * _cap)
    block(above: 0pt, below: 0pt, {
      show strong: it => it.body
      author
    })
  }
  if date != none {
    // \vskip 1em.
    v(if author == none { 15pt } else { 10pt } + 14pt - 12pt * _cap)
    block(above: 0pt, below: 0pt, date)
  }
  // \vskip 1.5em before the text.
  block(above: 0pt, below: 15pt + 12pt - 10pt * _cap, [])
}

// The title of a letterhead-style document (invoice, quotation, letter), in
// the same 17.28 pt as title-block(), for the right of the letterhead:
//   align(right, doc-title[Tax invoice])
#let doc-title(body) = block(text(size: 17.28pt, body))

// A light rule above a totals row in a table (booktabs \midrule):
//   table(..., total-rule, strong[Total], strong(money(total)))
#let total-rule = table.hline(stroke: light-rule + black)

// ---------------------------------------------------------------------------
// Building blocks

// A party to a document: the name in bold, address lines, then whichever of
// state, GSTIN, CIN, PAN, email and phone are set.
//   party((
//     name: "Acme Traders Pvt Ltd",
//     address: ("Unit 4, Example Industrial Estate", "Mumbai 400 093"),
//     state: "Maharashtra",          // optional, printed with its GST code
//     gstin: "27AAACA0000A1Z5",      // optional; also cin, pan, email, phone
//   ))
#let party(p) = {
  let address = p.at("address", default: ())
  if type(address) == str { address = (address,) }
  let lines = (strong(p.name),) + address.map(row => [#row])
  let state = p.at("state", default: none)
  if state != none {
    lines.push([State #state, code #state-code(state)])
  }
  for (key, label) in (
    ("gstin", "GSTIN"),
    ("cin", "CIN"),
    ("pan", "PAN"),
    ("email", "Email"),
    ("phone", "Phone"),
  ) {
    let value = p.at(key, default: none)
    if value != none and value != "" {
      lines.push([#label #value])
    }
  }
  block(lines.join(linebreak()))
}

// Signature blocks, two to a row. Each party is a dictionary (every key
// optional) or a string, which is taken as the role:
//   sign-block(
//     (org: "Acme Traders Pvt Ltd", name: "Ravi Kumar", role: "Director", date: true),
//     (org: "Globex Interiors Pvt Ltd"),
//   )
// `org` prints as "For <org>"; `role` defaults to "Authorised signatory";
// `date: true` adds a date line. A single block is 7 cm wide;
// `position: right` puts it on the right. When some parties have an `org`
// and others do not (a company and an individual), the others keep a blank
// line in its place so the signature lines stay level.
#let sign-block(position: left, ..parties) = {
  let parties = parties.pos().map(p => if type(p) == str { (role: p) } else { p })
  let any-org = parties.any(p => p.at("org", default: none) != none)
  let one(p) = {
    let org = p.at("org", default: none)
    let name = p.at("name", default: none)
    if org != none { [For #org] } else if any-org { hide[For] }
    v(3.2em)
    line(length: 100%, stroke: 0.4pt + black)
    v(0.2em, weak: true)
    if name != none { [#name \ ] }
    p.at("role", default: "Authorised signatory")
    if p.at("date", default: false) { [\ Date] }
  }
  let columns = if parties.len() == 1 { (7cm,) } else { (1fr, 1fr) }
  align(position, grid(
    columns: columns,
    column-gutter: 2.5em,
    row-gutter: 2em,
    align: left,
    ..parties.map(p => block(breakable: false, one(p))),
  ))
}

// A table header row, in the regular weight, with the light rule under it
// (booktabs \midrule):
//   table(columns: 2, table-head([Item], [Amount]), ...)
#let table-head(..cells) = table.header(..cells.pos(), table.hline(stroke: light-rule + black))

// A tick drawn with lines, sized to the text and in the text colour. The
// font may have no ✓ glyph, so templates use this instead.
//   Paid #tick
#let _tick-mark(width, height) = context curve(
  stroke: (paint: text.fill, thickness: 0.09em, cap: "round", join: "round"),
  curve.move((0.08 * width, 0.55 * height)),
  curve.line((0.38 * width, 0.85 * height)),
  curve.line((0.92 * width, 0.12 * height)),
)
#let tick = box(width: 0.8em, height: 0.75em, _tick-mark(0.8em, 0.75em))

// A checkbox drawn with lines, sized to the text: an empty square, or with a
// tick inside when `checked: true`. Use it for checklists instead of ☐ / ✓.
//   #checkbox() Collect PAN card     #checkbox(checked: true) Laptop issued
#let checkbox(checked: false) = box(
  width: 0.75em,
  height: 0.75em,
  stroke: 0.06em + black,
  baseline: 0.05em,
  if checked { pad(0.12em, _tick-mark(0.51em, 0.51em)) },
)

// A short notice in a thin box across the page, such as the “sample
// policy” note at the top of the internal templates:
//   #note-box[*Sample policy.* Adapt it to your company before you use it.]
#let note-box(body) = block(
  width: 100%,
  inset: 8pt,
  stroke: 0.4pt + black,
  above: 1.2em,
  body,
)

// Label and value rows: a dictionary, or an array of (label, value) pairs.
//   kv-table((("Invoice no.", "ACME/0042"), ("Date", "4 Dec 2026")))
#let kv-table(pairs) = {
  let pairs = if type(pairs) == dictionary { pairs.pairs() } else { pairs }
  set text(number-width: "tabular")
  // Ragged right, as a LaTeX tabular column: a wrapped value is not justified.
  set par(justify: false)
  grid(
    columns: (auto, auto),
    column-gutter: 1.2em,
    row-gutter: 0.6em,
    ..pairs.map(((label, value)) => ([#label], [#value])).flatten()
  )
}

// ---------------------------------------------------------------------------
// Numbered clauses (agreements, letters and policies)

// The label of a sub-clause, from the clause number and the list levels:
//   sub-clause-label(3, 2)       -> "3.2"
//   sub-clause-label(3, 2, 1)    -> "(a)"
//   sub-clause-label(3, 2, 1, 4) -> "(iv)"
#let sub-clause-label(clause, ..levels) = {
  let levels = levels.pos()
  if levels.len() == 1 { str(clause) + "." + str(levels.first()) }
  else if levels.len() == 2 { numbering("(a)", levels.last()) }
  else { numbering("(i)", levels.last()) }
}

// A numbered clause: a section heading "3  Title" (LaTeX's \section, so
// a level 1 heading), then the body. Inside the body a
// numbered list (`+ ...`) becomes sub-clauses 3.1, 3.2, …; a list nested in
// a sub-clause is numbered (a), (b), …, and one level deeper (i), (ii), ….
//   #clause[Confidentiality][
//     + Each party keeps the other’s information confidential.
//     + This clause survives the end of the agreement.
//   ]
// Clauses are numbered 1, 2, 3, … through the document, by the heading
// counter: headings without numbering (the title, "Schedule", "Signatures")
// do not move it. Give a clause a `label` to refer to it with clause-ref().
#let clause(title, body, label: none) = {
  let h = heading(level: 1, numbering: (..n) => str(n.pos().last()), title)
  if label == none { h } else { [#h#label] }
  set enum(
    full: true,
    indent: 0pt,
    body-indent: 0.7em,
    spacing: 0.75em,
    numbering: (..levels) => context sub-clause-label(counter(heading).get().last(), ..levels),
  )
  body
}

// The number of the clause that has this label: clause-number(<disputes>)
// -> 9. Needs context (clause-ref() supplies it). Stops with a readable
// message if no clause has the label (for example after the clause was
// deleted but a reference to it was not).
#let clause-number(label) = {
  let found = query(label)
  assert(
    found.len() > 0,
    message: "no clause has the label " + repr(label) + "; delete the reference to it or put the clause back",
  )
  counter(heading).at(found.first().location()).last()
}

// "clause 9", for the clause given that label, so references stay right
// when clauses are added or removed:
//   #clause(label: <disputes>)[Dispute resolution][...]
//   Subject to #clause-ref(<disputes>), the courts at Mumbai ...
#let clause-ref(label) = context "clause " + str(clause-number(label))

// A count with its unit, in the plural when it is not 1:
//   plural(1, "day") -> "1 day"     plural(30, "day") -> "30 days"
#let plural(n, unit) = str(n) + " " + unit + if n == 1 { "" } else { "s" }

// ---------------------------------------------------------------------------
// Lists from the data block

// An editor-supplied list as an array, so a loop over it always sees items.
// In Typst a list of one written without its trailing comma is not a list:
// ("PAN card") is just the string, and ((title: "Intro")) just the
// dictionary. as-list() wraps such a value back into a one-item array;
// none gives an empty array.
//   as-list(("A", "B")) -> ("A", "B")     as-list("A") -> ("A",)
// With `rows: true`, for lists of rows such as (name, role) pairs: a single
// row written without its trailing comma, ("Neha", "Chair"), arrives as an
// array of plain values, and is wrapped too.
//   as-list(("Neha", "Chair"), rows: true) -> (("Neha", "Chair"),)
#let as-list(value, rows: false) = {
  if value == none { return () }
  if type(value) != array { return (value,) }
  if rows and value.len() > 0 and type(value.first()) != array { return (value,) }
  value
}
