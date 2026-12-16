#import "lib.typ": *
#show: doc-setup.with(title: "Helper tests", footer-note: legal-note)

// The LaTeX look: a maketitle-style title, Computer Modern 10 pt, justified,
// black text and rules only.
#assert.eq(type(title-block[Title]), content)
#title-block([Helper tests], author: [Acme Traders Pvt Ltd], date: [4 Dec 2026])
#context assert.eq(text.size, 10pt)
#context assert.eq(par.justify, true)
#assert.eq((ink, muted, hairline), (black, black, black))
#assert.eq(inr(0), "₹0.00")
#assert.eq(inr(999), "₹999.00")
#assert.eq(inr(1000), "₹1,000.00")
#assert.eq(inr(100000), "₹1,00,000.00")
#assert.eq(inr(10000000), "₹1,00,00,000.00")
#assert.eq(inr(1234.5), "₹1,234.50")
#assert.eq(inr(0.125), "₹0.13")
#assert.eq(inr(-1500), "−₹1,500.00")
#assert.eq(inr(47200, decimals: 0), "₹47,200")
#assert.eq(inr-words(0), "Rupees Zero Only")
#assert.eq(inr-words(47200), "Rupees Forty-Seven Thousand Two Hundred Only")
#assert.eq(inr-words(10000000), "Rupees One Crore Only")
#assert.eq(inr-words(1234.5), "Rupees One Thousand Two Hundred Thirty-Four and Fifty Paise Only")
#assert.eq(state-code("Maharashtra"), "27")
#assert.eq(state-code("Karnataka"), "29")

// Further edge cases.
#assert.eq(inr(1.005), "₹1.01")
#assert.eq(inr(-0.004), "₹0.00")
#assert.eq(inr(-0.005), "−₹0.01")
#assert.eq(inr(12345678.9), "₹1,23,45,678.90")
#assert.eq(inr(1234.5678, decimals: 3), "₹1,234.568")
#assert.eq(inr(999.5, decimals: 0), "₹1,000")
#assert.eq(to-paise(0.125), 13)
#assert.eq(to-paise(-0.125), -13)
#assert.eq(to-paise(4500), 450000)
#assert.eq(inr-words(0.5), "Fifty Paise Only")
#assert.eq(inr-words(-1500), "Minus Rupees One Thousand Five Hundred Only")
#assert.eq(inr-words(100000), "Rupees One Lakh Only")
#assert.eq(inr-words(999999999), "Rupees Ninety-Nine Crore Ninety-Nine Lakh Ninety-Nine Thousand Nine Hundred Ninety-Nine Only")
#assert.eq(inr-words(1000000000), "Rupees One Hundred Crore Only")
#assert.eq(inr-words(115), "Rupees One Hundred Fifteen Only")
#assert.eq(inr-words(0.999), "Rupees One Only")
#assert.eq(state-code("tamil  nadu "), "33")
#assert.eq(state-code("Jammu & Kashmir"), "01")
#assert.eq(state-code("Delhi"), "07")
#assert.eq(inr-words(0.01), "One Paisa Only")
#assert.eq(inr-words(1.01), "Rupees One and One Paisa Only")
#assert.eq(inr-words(0.02), "Two Paise Only")

// Money display helpers.
#assert.eq(money(6856300), "₹68,563.00")
#assert.eq(money(-85000), "−₹850.00")
#assert.eq(percent(18), "18%")
#assert.eq(percent(2.5), "2.5%")
#assert.eq(percent(9.0), "9%")

// GST per line, in paise. 10,551.00 at 5%: CGST and SGST are 263.775 each
// (a half paisa), rounded up to 263.78; IGST is 527.55.
#let gst-items = (
  (description: "Rug", hsn: "5702", qty: 2, unit: "Nos", rate: 5275.50, gst: 5),
  (description: "Chair", hsn: "9401", qty: 8, unit: "Nos", rate: 12400, gst: 18),
  (description: "Fee", hsn: "9987", qty: 1, unit: "Job", rate: 100.10, gst: 5),
  (description: "Chair", hsn: "9401", qty: 1, unit: "Nos", rate: 1000, gst: 18),
)
#let intra = gst-lines(gst-items, true)
#let inter = gst-lines(gst-items, false)
#assert.eq(intra.at(0).taxable, 1055100)
#assert.eq((intra.at(0).cgst, intra.at(0).sgst, intra.at(0).igst), (26378, 26378, 0))
#assert.eq((inter.at(0).cgst, inter.at(0).sgst, inter.at(0).igst), (0, 0, 52755))
#assert.eq((intra.at(1).cgst, intra.at(1).sgst), (892800, 892800))
#assert.eq(inter.at(1).igst, 1785600)
// 100.10 at 5%: IGST 5.005 rounds to 5.01; CGST and SGST 2.5025 round to 2.50.
#assert.eq(inter.at(2).igst, 501)
#assert.eq((intra.at(2).cgst, intra.at(2).sgst), (250, 250))
// Every line's total is its taxable value plus its tax.
#for row in intra + inter {
  assert.eq(row.total, row.taxable + row.cgst + row.sgst + row.igst)
}
#assert.eq(intra.at(0).description, "Rug")
// Totals are sums of the lines, so they agree with every table.
#let t = gst-totals(intra)
#assert.eq(t.taxable, 1055100 + 9920000 + 10010 + 100000)
#assert.eq(t.cgst, 26378 + 892800 + 250 + 9000)
#assert.eq(t.cgst, t.sgst)
#assert.eq(t.igst, 0)
#assert.eq(t.tax, t.cgst + t.sgst)
#assert.eq(t.total, t.taxable + t.tax)
#assert.eq(t.total, intra.map(row => row.total).sum())
#let t = gst-totals(inter)
#assert.eq(t.igst, 52755 + 1785600 + 501 + 18000)
#assert.eq(t.total, t.taxable + t.igst)
#assert.eq(gst-totals(()).total, 0)
// Groups by HSN/SAC and rate, in order of first appearance.
#let g = gst-groups(intra)
#assert.eq(g.map(row => row.hsn), ("5702", "9401", "9987"))
#assert.eq(g.at(1).taxable, 9920000 + 100000)
#assert.eq(g.at(1).cgst, 892800 + 9000)
#assert.eq(g.map(row => row.taxable).sum(), gst-totals(intra).taxable)
// A valid GSTIN passes (a wrong one stops the compile with a message).
#check-gstin((name: "Acme", state: "Maharashtra", gstin: "27AAACA0000A1ZY"))
#check-gstin((name: "Walk-in customer", state: "Karnataka", gstin: none))
#check-gstin((name: "No GSTIN key", state: "Karnataka"))
#assert.eq(type(table-head([A], [B])), content)
// A booktabs table: rules above and below the header and at the bottom, a
// light rule above the total.
#table(
  columns: (1fr, auto),
  align: (left, right),
  table-head([Item], [Amount]),
  [Chair], inr(6500),
  [Desk], inr(4750),
  total-rule,
  strong[Total], strong(inr(11250)),
)

// Drawn glyph-free marks: these render, and check.sh confirms the PDF embeds
// only New Computer Modern.
#assert.eq(type(tick), content)
#assert.eq(type(checkbox()), content)
#assert.eq(type(checkbox(checked: true)), content)
Paid #tick \
#checkbox() Collect PAN card \
#checkbox(checked: true) Laptop issued \
#text(size: 16pt)[#checkbox(checked: true) Large #tick]

// Numbered clauses.
#assert.eq(sub-clause-label(3, 2), "3.2")
#assert.eq(sub-clause-label(12, 10), "12.10")
#assert.eq(sub-clause-label(3, 2, 1), "(a)")
#assert.eq(sub-clause-label(3, 2, 3), "(c)")
#assert.eq(sub-clause-label(3, 2, 1, 4), "(iv)")
= Unnumbered title
#clause(label: <first>)[First][Body of the first clause.]
== Unnumbered heading
#clause(label: <second>)[Second][
  + A sub-clause.
    + A nested item.
  + Another sub-clause.
]
#context assert.eq(counter(heading).get().last(), 2)
#context assert.eq(query(heading.where(level: 1)).filter(h => h.numbering != none).len(), 2)
// A clause is a section: level 1, numbered "1" as LaTeX does, with no
// trailing full stop.
#context assert.eq(query(<first>).first().level, 1)
#context assert.eq(numbering(query(<first>).first().numbering, 1), "1")
#context assert.eq(numbering(query(<second>).first().numbering, 1, 2), "2")
#assert.eq(plural(1, "day"), "1 day")
#assert.eq(plural(30, "day"), "30 days")
#assert.eq(plural(0, "month"), "0 months")
Refers to #clause-ref(<second>).
// clause-ref() prints "clause " and this number.
#context assert.eq(clause-number(<first>), 1)
#context assert.eq(clause-number(<second>), 2)
#context assert.eq(query(<second>).first().func(), heading)
// A company and an individual: the individual keeps a blank "For" line.
#assert.eq(type(sign-block((org: "Acme", name: "Ravi Kumar"), (name: "Priya Sharma", role: "Consultant"))), content)
#sign-block((org: "Acme", name: "Ravi Kumar"), (name: "Priya Sharma", role: "Consultant"))

// A boxed notice.
#assert.eq(type(note-box[Sample policy.]), content)
#note-box[*Sample policy.* Adapt it to your company before you use it.]

// Lists from the data block: a one-item list without its trailing comma
// still gives one item.
#assert.eq(as-list(("A", "B")), ("A", "B"))
#assert.eq(as-list(("A")), ("A",))
#assert.eq(as-list(("A",)), ("A",))
#assert.eq(as-list(()), ())
#assert.eq(as-list(none), ())
#assert.eq(as-list([Content]), ([Content],))
#assert.eq(as-list((title: "Intro")), ((title: "Intro"),))
#assert.eq(as-list(((title: "Intro"), (title: "Close"))).len(), 2)
#assert.eq(as-list(("Neha", "Chair"), rows: true), (("Neha", "Chair"),))
#assert.eq(as-list((("Neha", "Chair"),), rows: true), (("Neha", "Chair"),))
#assert.eq(as-list((("Neha", "Chair"), ("Ravi", "Member")), rows: true).len(), 2)
#assert.eq(as-list((), rows: true), ())

// Every inset a table can be given compiles under the booktabs rule: a
// dictionary with some sides only takes the rest from the set rule (so its
// rows are as tall as a default table's), and a function or an array is kept.
#let inset-forms = ((x: 5pt), (left: 2pt), (x: 5pt, y: 3pt), 4pt, (rest: 3pt), (x, y) => 2pt, (2pt, 4pt))
#let inset-table(..inset) = table(columns: (1fr, auto), ..inset, table-head([Inset], [Amount]), [Row], inr(1))
#for inset in inset-forms { inset-table(inset: inset) }
#context {
  let plain = measure(inset-table()).height
  assert.eq(measure(inset-table(inset: (x: 5pt))).height, plain, message: "an inset of (x: 5pt) changes the row heights")
  assert.eq(measure(inset-table(inset: (left: 2pt))).height, plain, message: "an inset of (left: 2pt) changes the row heights")
}
// The sides: a missing side, or one set to none (which a table itself
// rejects), comes from the set rule, and 0 pt if that lacks it too.
#assert.eq(_full-inset((x: 5pt), (x: 6pt, top: 3pt, bottom: 1pt)), (left: 5pt, top: 3pt, right: 5pt, bottom: 1pt))
#assert.eq(_full-inset((top: none, rest: 2pt), 4pt), (left: 2pt, top: 4pt, right: 2pt, bottom: 2pt))
#assert.eq(_full-inset((x: 5pt), (left: 1pt)), (left: 5pt, top: 0pt, right: 5pt, bottom: 0pt))
#assert.eq(_full-inset((x: 5pt, y: 3pt), (x, y) => 1pt), (left: 5pt, top: 3pt, right: 5pt, bottom: 3pt))
#assert.eq(_full-inset((left: 2pt), (x, y) => 1pt), none)
#assert.eq(_full-inset((x, y) => 1pt, 4pt), none)
#assert.eq(_full-inset((2pt, 4pt), 4pt), none)

// A booktabs table that ends at the foot of a page must not leave anything
// of itself (such as its repeated header) on the next page: started at
// heights 0.5 pt apart, each table must end on the page of its last row.
#let sweep = range(80)
#for k in sweep {
  pagebreak()
  v(630pt + k * 0.5pt)
  table(
    columns: (1fr, auto),
    table-head([Sweep head], [Amount]),
    [Sweep row #metadata(k)<sweep-row>], inr(1),
    [Sweep row #metadata(k)<sweep-row>], inr(2),
  )
  [#metadata(k)<sweep-end>]
}
#context for k in sweep {
  let last-row = query(<sweep-row>).filter(m => m.value == k).last().location().page()
  let end = query(<sweep-end>).filter(m => m.value == k).first().location().page()
  assert.eq(end, last-row, message: "a table started " + str(630 + k * 0.5) + " pt down a page ends on page " + str(end) + ", after its last row on page " + str(last-row))
}
