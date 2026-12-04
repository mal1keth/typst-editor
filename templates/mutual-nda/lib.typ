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
// Do not type arrow or tick characters (→ ← ↑ ↓ ✓) in templates: the bundled
// font has no glyphs for them. Use `checkbox()` / `tick` instead.

// ---------------------------------------------------------------------------
// Labels

#let legal-note = "Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign."
#let accounting-note = "Check the GST fields with your accountant before issuing."

// ---------------------------------------------------------------------------
// Colours (print-friendly, warm ink on white)

#let ink = rgb("#1f1b16")
#let muted = rgb("#5c544a")
#let hairline = rgb("#1f1b16").transparentize(80%)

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

// Base page and type settings shared by every template:
//   #show: doc-setup.with(title: "Tax invoice", footer-note: accounting-note)
// Sets the PDF title (the document prints its own heading), A4 with 2 cm
// margins, Noto Sans 10.5 pt with lining figures, tabular figures in tables,
// and a footer with the optional note (8 pt) and "Page x of y".
#let doc-setup(title: none, footer-note: none, body) = {
  set document(title: title) if title != none
  set page(
    paper: "a4",
    margin: 2cm,
    footer: context {
      set text(size: 8pt, fill: muted)
      grid(
        columns: (1fr, auto),
        column-gutter: 1.5em,
        align: (left + bottom, right + bottom),
        if footer-note == none { [] } else { footer-note },
        [Page #counter(page).display() of #counter(page).final().first()],
      )
    },
  )
  set text(font: "Noto Sans", size: 10.5pt, number-type: "lining", fill: ink, lang: "en", region: "IN")
  set par(leading: 0.62em)
  set heading(numbering: none)
  show heading: set text(weight: "bold")
  show heading: set block(above: 1.4em, below: 0.8em)
  show heading.where(level: 1): set text(size: 16pt)
  show heading.where(level: 2): set text(size: 12pt)
  show heading.where(level: 3): set text(size: 10.5pt)
  set table(stroke: (x: none, y: 0.5pt + hairline), inset: (x: 5pt, y: 5pt))
  show table: set text(number-width: "tabular")
  body
}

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
    lines.push([#text(fill: muted)[State] #state, code #state-code(state)])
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
      lines.push([#text(fill: muted, label) #value])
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
    line(length: 100%, stroke: 0.5pt + ink)
    v(0.2em, weak: true)
    if name != none { [#name \ ] }
    text(fill: muted, p.at("role", default: "Authorised signatory"))
    if p.at("date", default: false) { [\ #text(fill: muted)[Date]] }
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

// A table header row in bold:
//   table(columns: 2, table-head([Item], [Amount]), ...)
#let table-head(..cells) = table.header(..cells.pos().map(strong))

// A tick drawn with lines, sized to the text and in the text colour. The
// bundled font has no ✓ glyph, so templates use this instead.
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
  stroke: 0.06em + muted,
  radius: 0.1em,
  baseline: 0.05em,
  if checked { pad(0.12em, _tick-mark(0.51em, 0.51em)) },
)

// A short notice in a thin box across the page, such as the “sample
// policy” note at the top of the internal templates:
//   #note-box[*Sample policy.* Adapt it to your company before you use it.]
#let note-box(body) = block(
  width: 100%,
  inset: 8pt,
  radius: 2pt,
  stroke: 0.5pt + hairline,
  above: 1.2em,
  body,
)

// Label and value rows: a dictionary, or an array of (label, value) pairs.
//   kv-table((("Invoice no.", "ACME/0042"), ("Date", "4 Dec 2026")))
#let kv-table(pairs) = {
  let pairs = if type(pairs) == dictionary { pairs.pairs() } else { pairs }
  set text(number-width: "tabular")
  grid(
    columns: (auto, auto),
    column-gutter: 1.2em,
    row-gutter: 0.6em,
    ..pairs.map(((label, value)) => (text(fill: muted)[#label], [#value])).flatten()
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

// A numbered clause: a heading "3. Title", then the body. Inside the body a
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
  let h = heading(level: 2, numbering: (..n) => str(n.pos().last()) + ".", title)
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
