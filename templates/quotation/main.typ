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

#check-gstin(seller)
#check-gstin(buyer)

#let intra-state = state-code(seller.state) == state-code(quote.place-of-supply)

#let items = as-list(items)
#let terms = as-list(terms, rows: true)

#let lines = gst-lines(items, intra-state)

#let totals = gst-totals(lines)
#let taxable-total = totals.taxable
#let cgst-total = totals.cgst
#let sgst-total = totals.sgst
#let igst-total = totals.igst
#let grand-total = totals.total

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Quotation", footer-note: accounting-note)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(seller)
  },
  align(right, doc-title[Quotation]),
)

#line(length: 100%, stroke: 0.4pt + black)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #emph[Quoted to]
    #party(buyer)
    #if buyer.at("attention", default: none) != none [
      #emph[Kind attention] #buyer.attention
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
  #emph[Subject] #strong(quote.subject)
]

#v(0.6em)

Thank you for your enquiry. We are pleased to quote as follows.

#table(
  columns: (auto, 1fr, auto, auto, auto, auto, auto),
  align: (col, row) => if col in (1, 2) { left } else { right },
  table-head([\#], [Description], [HSN/SAC], [Qty], [Rate], [GST], [Amount]),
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
    // Ragged right: the amount in words is a few long words in a narrow
    // column, and justified it would leave wide gaps.
    #set par(justify: false)
    #emph[Total in words] \
    #inr-words(grand-total / 100)
  ],
  table(
    columns: (auto, auto),
    align: (left, right),
    [Amount before GST], money(taxable-total),
    ..if intra-state {
      ([CGST], money(cgst-total), [SGST], money(sgst-total))
    } else {
      ([IGST], money(igst-total))
    },
    total-rule,
    strong[Total], strong(money(grand-total)),
  ),
)

= Terms

#kv-table(terms)

= Acceptance

To accept, sign below and return a copy with your purchase order.

#v(0.4em)

#sign-block(
  (org: seller.name, name: seller.signatory),
  (org: buyer.name, role: "Customer’s signature and stamp", date: true),
)
