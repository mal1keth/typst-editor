// Expense claim
//
// Fill in the blocks below: company, employee, claim, expenses and approver.
// The layout after them only reads these values, so you should not need to
// edit it. All names and numbers here are made up.
//
// The total, and the net amount payable after the advance, are worked out
// for you. If the advance was more than the expenses, the claim shows the
// amount the employee should return instead.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
)

// ---------------------------------------------------------------------------
// Employee making the claim

#let employee = (
  name: "Priya Sharma",
  id: "ACME-0147",                 // employee ID; none to leave out
  department: "Sales",
  designation: "Area sales manager",
)

// ---------------------------------------------------------------------------
// Claim details

#let claim = (
  number: "EXP/26-27/0093",
  period: "1 Nov 2026 to 30 Nov 2026",
  submitted: "2 Dec 2026",         // printed as written
  purpose: "Client visits in Pune and Nashik",
  advance: 5000,                   // advance taken for these expenses, in rupees; 0 if none
)

// ---------------------------------------------------------------------------
// Expenses, one row per bill. amount is in rupees; bill is the bill or
// receipt number, or none when there is no bill.

#let expenses = (
  (date: "3 Nov 2026", category: "Travel", description: "Train, Mumbai–Pune return", bill: "TKT-104471", amount: 1290),
  (date: "3 Nov 2026", category: "Local conveyance", description: "Cab, station to client office", bill: "CAB-88213", amount: 386.50),
  (date: "4 Nov 2026", category: "Accommodation", description: "Hotel, Pune, 1 night", bill: "HTL/2611/042", amount: 3540),
  (date: "4 Nov 2026", category: "Meals", description: "Lunch with client team (4)", bill: "R-55102", amount: 2124),
  (date: "17 Nov 2026", category: "Travel", description: "Bus, Pune to Nashik", bill: "BUS-30927", amount: 650),
  (date: "18 Nov 2026", category: "Local conveyance", description: "Auto-rickshaw, Nashik", bill: none, amount: 180),
  (date: "25 Nov 2026", category: "Phone", description: "Mobile data for the trip", bill: "TOP-7731", amount: 299),
)

// ---------------------------------------------------------------------------
// Person approving the claim

#let approver = (
  name: "Arjun Mehta",             // none for a blank line
  role: "Head of sales",
)

// ---------------------------------------------------------------------------
// Sums. Amounts are kept in whole paise so the totals add up exactly.

#let lines = expenses.map(row => (..row, paise: to-paise(row.amount)))
#let total = lines.map(row => row.paise).sum(default: 0)
#let advance = to-paise(claim.advance)
#let net = total - advance

#let money(paise) = inr(paise / 100)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Expense claim")

#let head(..cells) = table.header(..cells.pos().map(strong))

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right, heading(level: 1)[Expense claim]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2em,
  kv-table((
    ("Employee", employee.name),
    ..if employee.at("id", default: none) != none { (("Employee ID", employee.id),) },
    ("Department", employee.department),
    ("Designation", employee.designation),
  )),
  kv-table((
    ("Claim no.", claim.number),
    ("Period", claim.period),
    ("Submitted on", claim.submitted),
    ("Purpose", claim.purpose),
  )),
)

#v(1em)

#table(
  columns: (auto, auto, auto, 1fr, auto, auto),
  align: (col, row) => if col in (0, 5) { right } else { left },
  head([\#], [Date], [Category], [Description], [Bill no.], [Amount]),
  ..lines
    .enumerate()
    .map(((i, row)) => (
      str(i + 1),
      row.date,
      row.category,
      row.description,
      if row.bill == none { text(fill: muted)[No bill] } else { row.bill },
      money(row.paise),
    ))
    .flatten(),
)

#v(0.5em)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[#if net >= 0 [Net payable in words] else [Amount to return in words]] \
    #inr-words(calc.abs(net) / 100)
  ],
  table(
    columns: (auto, auto),
    align: (left, right),
    stroke: (x, y) => if y > 0 { (top: 0.5pt + hairline) },
    [Total expenses], money(total),
    [Less advance taken], money(advance),
    table.hline(stroke: 0.75pt + ink),
    ..if net >= 0 {
      (strong[Net payable to employee], strong(money(net)))
    } else {
      (strong[To be returned by employee], strong(money(-net)))
    },
  ),
)

== Declaration

I declare that the expenses above were incurred by me on official work for
the company during the period shown, that the bills listed are genuine, and
that I have not claimed these expenses before.

#v(1.5em)

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2.5em,
  [
    #strong[Claimed by]
    #sign-block((name: employee.name, role: employee.designation, date: true))
  ],
  [
    #strong[Approved by]
    #sign-block((name: approver.name, role: approver.role, date: true))
  ],
)
