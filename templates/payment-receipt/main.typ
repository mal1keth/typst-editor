// Payment receipt
//
// Fill in the blocks below: business, receipt, payment and invoice. The
// layout after them only reads these values, so you should not need to edit
// it. All names and numbers here are made up.
//
// The balance due is worked out for you: the invoice amount, less what was
// received before, less this payment.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Your business (the one receiving the money)

#let business = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
  email: "accounts@acmetraders.example",
  phone: "+91 22 0000 0000",
  signatory: "Ravi Kumar",         // printed under the signature line; none for a blank
)

// ---------------------------------------------------------------------------
// Receipt details

#let receipt = (
  number: "ACME/R/26-27/0207",
  date: "12 Dec 2026",             // printed as written
  received-from: (
    name: "Globex Interiors Pvt Ltd",
    address: ("2nd Floor, Sample Business Park", "Baner, Pune 411 045"),
  ),
  amount: 25000,                   // in rupees, e.g. 25000 or 12499.50
)

// ---------------------------------------------------------------------------
// How it was paid

#let payment = (
  mode: "NEFT",                    // "UPI", "NEFT", "Cheque" or "Cash"
  reference: "EXMPN26346000123",   // UPI reference no., UTR no. or cheque no.; none for cash
  bank: "Example Bank Ltd",        // the payer’s bank; none to leave out
  cheque-date: none,               // for a cheque, the date written on it
)

// ---------------------------------------------------------------------------
// The invoice this payment is against

#let invoice = (
  number: "ACME/26-27/0042",
  date: "4 Dec 2026",
  amount: 68563,                   // the invoice total, in rupees
  received-before: 30000,          // paid against it before this receipt; 0 if none
)

// ---------------------------------------------------------------------------
// Checks and sums. Amounts are kept in whole paise so the balance is exact.

// Each payment mode, and what its reference number is called.
#let modes = (
  ("UPI", "UPI reference no."),
  ("NEFT", "UTR no."),
  ("Cheque", "Cheque no."),
  ("Cash", none),
)
#let mode = modes.find(((name, _)) => lower(name) == lower(payment.mode.trim()))
#assert(mode != none, message: "payment mode must be \"UPI\", \"NEFT\", \"Cheque\" or \"Cash\", not \"" + payment.mode + "\"")
#let (mode-name, reference-label) = mode
#let is-cheque = mode-name == "Cheque"

#let invoice-total = to-paise(invoice.amount)
#let received-before = to-paise(invoice.at("received-before", default: 0))
#let received-now = to-paise(receipt.amount)
#assert(received-now > 0, message: "the amount received must be more than zero")
#let balance = invoice-total - received-before - received-now

#let money(paise) = inr(paise / 100)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Payment receipt")

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(business)
  },
  align(right, heading(level: 1)[Payment receipt]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[Received from]
    #party(receipt.received-from)
  ],
  kv-table((
    ("Receipt no.", receipt.number),
    ("Date", receipt.date),
  )),
)

#v(1em)

Received with thanks from #strong(receipt.received-from.name) the sum of
#strong(money(received-now)) (#inr-words(received-now / 100)) by
#if mode-name in ("Cheque", "Cash") { lower(mode-name) } else { mode-name } against invoice no. #invoice.number dated #invoice.date.

#v(0.8em)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(weight: "bold")[Payment details]
    #v(0.2em)
    #kv-table((
      ("Mode", modes.map(((name, _)) => [#checkbox(checked: name == mode-name)#h(0.3em)#name]).join(h(1em))),
      ..if reference-label != none and payment.at("reference", default: none) != none {
        ((reference-label, payment.reference),)
      },
      ..if reference-label != none and payment.at("bank", default: none) != none {
        ((if is-cheque { "Drawn on" } else { "Bank" }, payment.bank),)
      },
      ..if is-cheque and payment.at("cheque-date", default: none) != none {
        (("Cheque date", payment.cheque-date),)
      },
    ))
  ],
  table(
    columns: (auto, auto),
    align: (left, right),
    stroke: (x, y) => if y > 0 { (top: 0.5pt + hairline) },
    [Invoice amount], money(invoice-total),
    [Received earlier], money(received-before),
    [Received now], money(received-now),
    table.hline(stroke: 0.75pt + ink),
    ..if balance >= 0 {
      (strong[Balance due], strong(money(balance)))
    } else {
      (strong[Excess received], strong(money(-balance)))
    },
  ),
)

#if is-cheque [
  #v(0.4em)
  #text(fill: muted)[Subject to realisation of the cheque.]
]

#v(2em)

#sign-block(position: right, (org: business.name, name: business.signatory))
