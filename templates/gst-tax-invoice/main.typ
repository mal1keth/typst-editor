// GST tax invoice
//
// Check the GST fields with your accountant before issuing.
//
// Fill in the four blocks below: seller, buyer, invoice and items. The
// layout after them only reads these values, so you should not need to edit
// it. All names, numbers and GSTINs here are made up.
//
// How tax is worked out: each line’s taxable value is quantity × rate. When
// the seller’s state and the place of supply are the same state, the line is
// taxed as CGST and SGST at half the GST rate each; otherwise as IGST at the
// full rate. Try setting `place-of-supply` to "Karnataka" to see IGST.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Your business (the supplier)

#let seller = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
  state: "Maharashtra",            // full name of the state you are registered in
  gstin: "27AAACA0000A1ZY",        // 15 characters; starts with your state code
  pan: "AAACA0000A",
  email: "accounts@acmetraders.example",
  phone: "+91 22 0000 0000",
  bank: (
    name: "Example Bank Ltd",
    branch: "Andheri East, Mumbai",
    account-name: "Acme Traders Pvt Ltd",
    account-number: "000000001234",
    ifsc: "EXMP0000123",
  ),
  signatory: "Ravi Kumar",         // printed under the signature line; none for a blank
)

// ---------------------------------------------------------------------------
// Your customer (the recipient)

#let buyer = (
  name: "Globex Interiors Pvt Ltd",
  address: ("2nd Floor, Sample Business Park", "Baner, Pune 411 045"),
  state: "Maharashtra",
  gstin: "27AAACG0000B1ZQ",        // none for an unregistered buyer
)

// ---------------------------------------------------------------------------
// Invoice details

#let invoice = (
  number: "ACME/26-27/0042",       // up to 16 characters: letters, digits, "-" and "/"
  date: "4 Dec 2026",              // printed as written
  due-date: "19 Dec 2026",
  place-of-supply: "Maharashtra",  // state where the supply is received, usually the buyer’s
  reverse-charge: false,           // true when the buyer pays the GST under reverse charge;
                                   // the amount payable is then the taxable value only
  copy: "Original for recipient",  // or "Duplicate for transporter", "Triplicate for supplier"
  notes: (
    "Payment due within 15 days of the invoice date.",
    "Please quote the invoice number with your payment.",
  ),
)

// ---------------------------------------------------------------------------
// Items: rate is per unit in rupees, before GST; gst is the GST rate in %.

#let items = (
  (description: "Ergonomic office chair, mesh back", hsn: "9401", qty: 4, unit: "Nos", rate: 6500, gst: 18),
  (description: "Visitor chair, cushioned", hsn: "9401", qty: 6, unit: "Nos", rate: 2850, gst: 18),
  (description: "Office desk, 1200 × 600 mm", hsn: "9403", qty: 2, unit: "Nos", rate: 4750, gst: 18),
  (description: "Cotton hand towels", hsn: "6302", qty: 24, unit: "Nos", rate: 187.50, gst: 5),
  (description: "Delivery and installation", hsn: "9987", qty: 1, unit: "Job", rate: 1500, gst: 18),
)

// ---------------------------------------------------------------------------
// Checks and sums. Amounts are kept in whole paise so totals add up exactly.

#assert(
  invoice.number.match(regex("^[A-Za-z0-9/-]{1,16}$")) != none,
  message: "invoice number must be 1 to 16 letters, digits, \"-\" or \"/\"",
)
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

#let intra-state = state-code(seller.state) == state-code(invoice.place-of-supply)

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

// One row per HSN/SAC code and GST rate, in order of first appearance.
#let groups = {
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

#let sum(field) = lines.map(row => row.at(field)).sum(default: 0)
#let taxable-total = sum("taxable")
#let cgst-total = sum("cgst")
#let sgst-total = sum("sgst")
#let igst-total = sum("igst")
#let tax-total = cgst-total + sgst-total + igst-total
#let grand-total = taxable-total + tax-total
// Under reverse charge the recipient pays the GST to the government, so the
// supplier collects only the taxable value.
#let amount-payable = if invoice.reverse-charge { taxable-total } else { grand-total }

#let money(paise) = inr(paise / 100)
#let percent(rate) = if rate == calc.floor(rate) { str(int(rate)) + "%" } else { str(rate) + "%" }

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Tax invoice", footer-note: accounting-note)

#let head(..cells) = table.header(..cells.pos().map(strong))

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(seller)
  },
  align(right)[
    #heading(level: 1)[Tax invoice]
    #text(fill: muted, invoice.copy)
  ],
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[Bill to]
    #party(buyer)
  ],
  kv-table((
    ("Invoice no.", invoice.number),
    ("Invoice date", invoice.date),
    ("Due date", invoice.due-date),
    ("Place of supply", invoice.place-of-supply + ", code " + state-code(invoice.place-of-supply)),
    ("Reverse charge", if invoice.reverse-charge { "Yes" } else { "No" }),
  )),
)

#v(1em)

#table(
  columns: (auto, 1fr, auto, auto, auto, auto, auto),
  align: (col, row) => if col in (1, 2) { left } else { right },
  head([\#], [Description], [HSN/SAC], [Qty], [Rate], [GST], [Taxable value]),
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

== Tax summary

#{
  let heads = if intra-state {
    ([CGST rate], [CGST], [SGST rate], [SGST])
  } else {
    ([IGST rate], [IGST])
  }
  let tax-cells(row) = if intra-state {
    (percent(row.gst / 2), money(row.cgst), percent(row.gst / 2), money(row.sgst))
  } else {
    (percent(row.gst), money(row.igst))
  }
  let total-cells = if intra-state {
    ([], strong(money(cgst-total)), [], strong(money(sgst-total)))
  } else {
    ([], strong(money(igst-total)))
  }
  table(
    columns: (1fr,) + (auto,) * (heads.len() + 2),
    align: (col, row) => if col == 0 { left } else { right },
    head([HSN/SAC], [Taxable value], ..heads, [Total tax]),
    ..groups
      .map(row => (
        row.hsn,
        money(row.taxable),
        ..tax-cells(row),
        money(row.cgst + row.sgst + row.igst),
      ))
      .flatten(),
    strong[Total], strong(money(taxable-total)), ..total-cells, strong(money(tax-total)),
  )
}

#v(0.5em)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[Amount in words] \
    #inr-words(amount-payable / 100)

    #if invoice.reverse-charge [
      Tax payable by the recipient under reverse charge.
    ]

    #for note in invoice.notes [
      #text(fill: muted, note) \
    ]
  ],
  table(
    columns: (auto, auto),
    align: (left, right),
    stroke: (x, y) => if y > 0 { (top: 0.5pt + hairline) },
    [Taxable value], money(taxable-total),
    // Under reverse charge the tax stays in the tax summary above but is not
    // added here: the supplier does not collect it.
    ..if invoice.reverse-charge {
      ()
    } else if intra-state {
      ([CGST], money(cgst-total), [SGST], money(sgst-total))
    } else {
      ([IGST], money(igst-total))
    },
    table.hline(stroke: 0.75pt + ink),
    ..if invoice.reverse-charge {
      (strong[Amount payable], strong(money(amount-payable)))
    } else {
      (strong[Total], strong(money(grand-total)))
    },
  ),
)

#v(1em)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(weight: "bold")[Bank details]
    #v(0.2em)
    #kv-table((
      ("Account name", seller.bank.account-name),
      ("Account no.", seller.bank.account-number),
      ("IFSC", seller.bank.ifsc),
      ("Bank", seller.bank.name + ", " + seller.bank.branch),
    ))
  ],
  sign-block((org: seller.name, name: seller.signatory)),
)

#v(1fr)
#align(center, text(size: 8.5pt, fill: muted)[This is a computer-generated invoice.])
