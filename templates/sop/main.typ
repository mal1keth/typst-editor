// Standard operating procedure (SOP)
//
// One process written down step by step, so anyone doing it does it the
// same way. Fill in the blocks below: company, SOP details, purpose, scope,
// responsibilities, the steps, records and revision history. The layout
// after them only reads these values, so you should not need to edit it.
// All names here are made up.
//
// To add a row (a role, a step, a record or a revision), copy a line in its
// list and change it. Keep the comma at the end. Steps are numbered for you.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
)

// ---------------------------------------------------------------------------
// SOP details

#let sop = (
  number: "SOP-OPS-004",
  title: "Customer returns and refunds",
  version: "1.2",
  department: "Operations",
  owner: (name: "Neha Joshi", role: "Head of operations"),   // keeps this SOP up to date
  approver: (name: "Arjun Mehta", role: "Director"),
  effective-date: "1 January 2027",
  next-review: "31 December 2027",
)

// ---------------------------------------------------------------------------
// Purpose and scope

#let purpose = "To handle every customer return the same way: check it, decide quickly, refund the right amount, and keep stock and accounts correct."

#let scope = (
  covers: "Returns of goods sold through our website, our stores and our sales team, for any reason, within the return period in our returns policy.",
  excludes: "Warranty repairs and replacements, which follow SOP-OPS-005.",   // none if nothing is excluded
)

// ---------------------------------------------------------------------------
// Responsibilities: (role, what they do in this process)

#let responsibilities = (
  ("Customer support executive", "Logs return requests, checks eligibility and keeps the customer informed."),
  ("Warehouse supervisor", "Receives returned goods, inspects them and updates stock."),
  ("Accounts executive", "Issues the credit note and the refund."),
  ("Head of operations", "Approves exceptions and owns this SOP."),
)

// ---------------------------------------------------------------------------
// Procedure. One entry per step, in order:
//   title    what to do, in a few words
//   by       the role that does it
//   detail   how to do it
//   checks   optional: points to check, one line each

#let procedure = (
  (
    title: "Log the request",
    by: "Customer support executive",
    detail: "Record the return in the helpdesk with the order number, the items, the reason and photos if the goods are damaged. Give the customer the return number.",
  ),
  (
    title: "Check eligibility",
    by: "Customer support executive",
    detail: "Approve the return if it meets the returns policy. Send anything outside the policy to the head of operations, who decides within two working days.",
    checks: (
      "The return is within the return period.",
      "The item is not on the list of non-returnable items.",
      "The order was paid for and delivered.",
    ),
  ),
  (
    title: "Arrange pickup",
    by: "Customer support executive",
    detail: "Book a pickup with the courier, or give the customer the store address, and share the return number to write on the parcel.",
  ),
  (
    title: "Receive and inspect the goods",
    by: "Warehouse supervisor",
    detail: "Check the goods against the return record on the day they arrive. Mark each item as resaleable, damaged or not matching, with photos of any damage.",
  ),
  (
    title: "Update stock",
    by: "Warehouse supervisor",
    detail: "Book resaleable items back into stock and damaged items into the damaged stock location. Close the warehouse part of the return record.",
  ),
  (
    title: "Issue the credit note and refund",
    by: "Accounts executive",
    detail: "Issue a credit note against the original invoice and refund to the original payment method within five working days of inspection.",
    checks: (
      "The credit note shows the same GST rates as the invoice.",
      "Any deduction for missing or damaged parts is explained to the customer in writing.",
    ),
  ),
  (
    title: "Close the return",
    by: "Customer support executive",
    detail: "Tell the customer the refund amount and date, and close the helpdesk ticket.",
  ),
)

// ---------------------------------------------------------------------------
// Records: (record, where it is kept, how long)

#let records = (
  ("Return request and photos", "Helpdesk", "3 years"),
  ("Inspection notes", "Warehouse system", "3 years"),
  ("Credit notes and refund details", "Accounting software", "As long as tax law requires"),
)

// ---------------------------------------------------------------------------
// Revision history: (version, date, what changed, by). Newest last.

#let revisions = (
  ("1.0", "1 April 2025", "First issue.", "Neha Joshi"),
  ("1.1", "1 October 2025", "Added photo evidence for damaged goods.", "Neha Joshi"),
  ("1.2", "1 January 2027", "Refund time cut from seven to five working days; exceptions now go to the head of operations.", "Neha Joshi"),
)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: sop.number + " " + sop.title)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right)[
    #text(fill: muted)[Standard operating procedure]
    #heading(level: 1, sop.title)
  ],
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2em,
  kv-table((
    ("SOP no.", sop.number),
    ("Version", sop.version),
    ("Department", sop.department),
    ("Owner", sop.owner.name + ", " + sop.owner.role),
  )),
  kv-table((
    ("Effective date", sop.effective-date),
    ("Next review", sop.next-review),
    ("Approved by", sop.approver.name + ", " + sop.approver.role),
  )),
)

#clause[Purpose][#purpose]

#clause[Scope][
  *Covers.* #scope.covers
  #if scope.at("excludes", default: none) != none [

    *Does not cover.* #scope.excludes
  ]
]

#clause[Responsibilities][
  #table(
    columns: (auto, 1fr),
    table-head([Role], [Responsibility]),
    ..responsibilities.flatten(),
  )
]

// Steps are numbered inside the Procedure clause: 4.1, 4.2, …
#clause[Procedure][
  #for (i, step) in as-list(procedure).enumerate() {
    block(breakable: false, below: 1em, grid(
      columns: (2.2em, 1fr),
      strong(context sub-clause-label(counter(heading).get().last(), i + 1)),
      [
        #strong(step.title) #h(0.4em) #text(fill: muted)[by #step.by] \
        #step.detail
        #let checks = as-list(step.at("checks", default: ()))
        #if checks.len() > 0 {
          block(above: 0.6em)[
            #text(fill: muted)[Check that:]
            #for c in checks [- #c]
          ]
        }
      ],
    ))
  }
]

#clause[Records][
  #table(
    columns: (1fr, auto, auto),
    table-head([Record], [Where it is kept], [How long]),
    ..records.flatten(),
  )
]

#clause[Revision history][
  #table(
    columns: (auto, auto, 1fr, auto),
    table-head([Version], [Date], [Change], [By]),
    ..revisions.flatten(),
  )
]

#v(1.5em)

#block(breakable: false, grid(
  columns: (1fr, 1fr),
  column-gutter: 2.5em,
  [
    #strong[Prepared by]
    #sign-block((..sop.owner, date: true))
  ],
  [
    #strong[Approved by]
    #sign-block((..sop.approver, date: true))
  ],
))
