// Quotation
//
// Check the GST fields with your accountant before issuing.
//
// Fill in the blocks below: seller, buyer, quote, items and terms. The
// layout after them only reads these values, so you should not need to edit
// it. All names, numbers and GSTINs here are made up.
//
// How GST is shown: each line’s amount is quantity × rate, before GST. When
// your state and the place of supply are the same state, GST is shown as
// CGST and SGST at half the rate each; otherwise as IGST at the full rate.
// This sample quotes a customer in Karnataka, so it shows IGST. Set
// `place-of-supply` to "Maharashtra" to see CGST and SGST.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Your business

#let seller = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
  state: "Maharashtra",            // full name of the state you are registered in
  gstin: "27AAACA0000A1ZY",        // 15 characters; starts with your state code
  email: "sales@acmetraders.example",
  phone: "+91 22 0000 0000",
  signatory: "Ravi Kumar",         // printed under the signature line; none for a blank
)

// ---------------------------------------------------------------------------
// Your customer

#let buyer = (
  name: "Northwind Hotels Pvt Ltd",
  address: ("14, Sample Road, Indiranagar", "Bengaluru 560 038"),
  state: "Karnataka",
  gstin: "29AAACN0000D1ZB",        // none for an unregistered customer
  attention: "Ms Anita Rao, Purchase Manager",  // none to leave out the “Kind attention” line
)

// ---------------------------------------------------------------------------
// Quotation details

#let quote = (
  number: "ACME/Q/26-27/0118",
  date: "4 Dec 2026",              // printed as written
  valid-until: "3 Jan 2027",
  place-of-supply: "Karnataka",    // state where the goods or services will be received
  subject: "Furniture for the new guest lounge",  // none to leave out
)

// ---------------------------------------------------------------------------
// Items: rate is per unit in rupees, before GST; gst is the GST rate in %.

#let items = (
  (description: "Lounge armchair, fabric upholstery", hsn: "9401", qty: 8, unit: "Nos", rate: 12400, gst: 18),
  (description: "Coffee table, solid wood, 900 × 600 mm", hsn: "9403", qty: 4, unit: "Nos", rate: 8650, gst: 18),
  (description: "Floor rug, cotton, 2 × 3 m", hsn: "5702", qty: 2, unit: "Nos", rate: 5275.50, gst: 5),
  (description: "Delivery, assembly and installation", hsn: "9987", qty: 1, unit: "Job", rate: 6500, gst: 18),
)

// ---------------------------------------------------------------------------
// Terms, printed in this order. Add or remove rows as you need.

#let terms = (
  ("Payment", "50% advance with the purchase order, balance before dispatch."),
  ("Delivery", "Within 3 weeks of the advance, to your Bengaluru address."),
  ("Validity", "Prices are valid until " + quote.valid-until + "."),
  ("Warranty", "One year against manufacturing defects."),
)

// ---------------------------------------------------------------------------
// Checks and sums. Amounts are kept in whole paise so totals add up exactly.

#for p in (seller, buyer) {
  let gstin = p.at("gstin", default: none)
  if gstin != none {
    assert(gstin.len() == 15, message: p.name + ": a GSTIN has 15 characters")
    assert(
      gstin.slice(0, 2) == state-code(p.state),
      message: p.name + ": GSTIN " + gstin + " does not start with the code of " + p.state,
    )
  }
}

#let intra-state = state-code(seller.state) == state-code(quote.place-of-supply)

#let lines = items.map(item => {
  let taxable = to-paise(item.qty * item.rate)
  let tax = if intra-state {
    let half = to-paise(taxable / 100 * item.gst / 200)
    (cgst: half, sgst: half, igst: 0)
  } else {
    (cgst: 0, sgst: 0, igst: to-paise(taxable / 100 * item.gst / 100))
  }
  (..item, taxable: taxable, ..tax)
})

#let sum(field) = lines.map(row => row.at(field)).sum(default: 0)
#let taxable-total = sum("taxable")
#let cgst-total = sum("cgst")
#let sgst-total = sum("sgst")
#let igst-total = sum("igst")
#let grand-total = taxable-total + cgst-total + sgst-total + igst-total

#let money(paise) = inr(paise / 100)
#let percent(rate) = if rate == calc.floor(rate) { str(int(rate)) + "%" } else { str(rate) + "%" }

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Quotation", footer-note: accounting-note)

#let head(..cells) = table.header(..cells.pos().map(strong))

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(seller)
  },
  align(right, heading(level: 1)[Quotation]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[Quoted to]
    #party(buyer)
    #if buyer.at("attention", default: none) != none [
      #text(fill: muted)[Kind attention] #buyer.attention
    ]
  ],
  kv-table((
    ("Quotation no.", quote.number),
    ("Date", quote.date),
    ("Valid until", quote.valid-until),
    ("Place of supply", quote.place-of-supply + ", code " + state-code(quote.place-of-supply)),
  )),
)

#if quote.at("subject", default: none) != none [
  #v(0.4em)
  #text(fill: muted)[Subject] #strong(quote.subject)
]

#v(0.6em)

Thank you for your enquiry. We are pleased to quote as follows.

#table(
  columns: (auto, 1fr, auto, auto, auto, auto, auto),
  align: (col, row) => if col in (1, 2) { left } else { right },
  head([\#], [Description], [HSN/SAC], [Qty], [Rate], [GST], [Amount]),
  ..lines
    .enumerate()
    .map(((i, row)) => (
      str(i + 1),
      row.description,
      row.hsn,
      [#row.qty #row.unit],
      inr(row.rate),
      percent(row.gst),
      money(row.taxable),
    ))
    .flatten(),
)

#v(0.5em)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[Total in words] \
    #inr-words(grand-total / 100)
  ],
  table(
    columns: (auto, auto),
    align: (left, right),
    stroke: (x, y) => if y > 0 { (top: 0.5pt + hairline) },
    [Amount before GST], money(taxable-total),
    ..if intra-state {
      ([CGST], money(cgst-total), [SGST], money(sgst-total))
    } else {
      ([IGST], money(igst-total))
    },
    table.hline(stroke: 0.75pt + ink),
    strong[Total], strong(money(grand-total)),
  ),
)

== Terms

#kv-table(terms)

== Acceptance

To accept, sign below and return a copy with your purchase order.

#v(0.4em)

#sign-block(
  (org: seller.name, name: seller.signatory),
  (org: buyer.name, role: "Customer’s signature and stamp", date: true),
)
