// Leave policy
//
// A company leave policy: the kinds of leave, how much, how it builds up
// and carries forward, how to apply, approval, encashment and unpaid leave.
// Fill in the blocks below. The policy text after them only reads these
// values, so you should not need to edit it. All names and figures here
// are a made-up sample.
//
// Before you use it:
// - Check every figure against the Shops and Establishments Act of your
//   state and its rules. State law sets minimum leave, holidays and
//   carry-forward, and they differ from state to state. Where a figure here
//   is below the minimum, raise it.
// - Maternity leave follows the Maternity Benefit Act, 1961. India’s
//   labour laws are being consolidated into labour codes, so confirm which
//   law and which figures apply when you adapt this policy.
// - Set sample-note to false only after you have adapted the policy.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
)

// ---------------------------------------------------------------------------
// Policy details

#let policy = (
  state: "Maharashtra",               // the state whose Shops and Establishments Act applies
  version: "2.0",
  effective-date: "1 January 2027",
  leave-year: "1 January to 31 December",
  applies-to: "all employees on the company’s rolls, including those on probation",
  approved-by: (name: "Arjun Mehta", role: "Director"),
  sample-note: true,                  // false hides the “sample policy” note at the top
)

// ---------------------------------------------------------------------------
// Earned, casual and sick leave. One row per kind of leave:
//   days     days a year
//   credit   how the days are credited
//   carry    most days that can be carried into the next leave year:
//            0 for none (unused days lapse), none for no limit
//   encash   true if unused days can be paid out (see `encashment`)
//
// These are sample figures. State law sets minimums for some of these
// (and may require carry-forward or encashment): confirm each figure
// against your state’s Shops and Establishments Act before you use it.

#let leave-types = (
  (name: "Earned leave", days: 18, credit: "1.5 days at the end of each month worked", carry: 45, encash: true),
  (name: "Casual leave", days: 8, credit: "In full at the start of the leave year; pro rata for joiners", carry: 0, encash: false),
  (name: "Sick leave", days: 7, credit: "In full at the start of the leave year; pro rata for joiners", carry: 14, encash: false),
)

#let casual-max-days = 3              // most casual leave days in a row
#let sick-certificate-after = 2       // a medical certificate for sick leave longer than this many days in a row

// ---------------------------------------------------------------------------
// Public holidays. Fixed-date holidays: (date, occasion). Your state may
// require particular holidays and a minimum number: confirm the list.

#let fixed-holidays = (
  ("26 January", "Republic Day"),
  ("1 May", "Maharashtra Day"),
  ("15 August", "Independence Day"),
  ("2 October", "Gandhi Jayanti"),
)
#let festival-holidays = 6            // festival holidays chosen each year, on top of the fixed ones
#let holiday-list-by = "15 December"  // when HR publishes next year’s holiday list

// ---------------------------------------------------------------------------
// Other leave
//
// Maternity leave: the Maternity Benefit Act, 1961 sets who is eligible and
// how long the leave is. 26 weeks is the figure commonly cited for the
// first two children; confirm the current entitlement (and the one for
// later children and for adoption) before you use it.

#let maternity-weeks = 26

#let paternity = (
  days: 5,                            // working days of paid paternity leave
  within-months: 3,                   // to be taken within this many months of the birth or adoption
)

#let bereavement = (
  days: 3,                            // working days of paid leave
  family: "spouse, child, parent, sibling or parent-in-law",
)

// ---------------------------------------------------------------------------
// Applying and approval

#let applying = (
  where: "the HR portal",             // where employees apply for leave
  planned-notice-days: 7,             // apply this many days ahead for planned leave
  inform-by: "10:00 am",              // unplanned leave: tell your manager by this time on the day
  approver: "your reporting manager",
  long-leave-days: 5,                 // leave longer than this also needs the second approver
  second-approver: "your head of department",
  reply-days: 2,                      // working days for the approver to reply
  hr-email: "hr@acmetraders.example",
)

// true: weekly offs and public holidays that fall inside a period of leave
// count as leave. false: they do not.
#let count-holidays-inside-leave = false

// ---------------------------------------------------------------------------
// Encashment and unpaid leave

#let encashment = (
  year-end: true,                     // pay out encashable days above the carry-forward limit at the end of the leave year
  at-exit: true,                      // pay out unused encashable days in the final settlement
  day-rate: "the monthly basic salary divided by 30",
)

#let unpaid = (
  max-days: 30,                       // most days of unpaid leave in a leave year
  day-rate: "the monthly gross salary divided by 30",   // deducted for each day of unpaid leave
)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Leave policy")

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right, heading(level: 1)[Leave policy]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2em,
  kv-table((
    ("Version", policy.version),
    ("Effective date", policy.effective-date),
  )),
  kv-table((
    ("Leave year", policy.leave-year),
    ("Approved by", policy.approved-by.name + ", " + policy.approved-by.role),
  )),
)

#if policy.sample-note {
  note-box[
    *Sample policy.* Adapt it to your company before you use it. The Shops and Establishments Act of #policy.state and other labour laws set minimum leave and holidays; where the law gives employees more than this policy, the law applies.
  ]
}

#let encashable = leave-types.filter(t => t.encash).map(t => lower(t.name))

#let carry-text(carry) = if carry == none { "No limit" } else if carry == 0 { "None" } else { "Up to " + plural(carry, "day") }

#clause[Purpose and scope][
  + This policy sets out the leave you can take, how to apply for it and how it is approved, so that everyone is treated the same way and work can be planned.
  + It applies to #policy.applies-to. The leave year runs from #policy.leave-year.
]

#clause[Earned, casual and sick leave][
  + You get the following leave each leave year. If you join or leave during the year, you get a share of it in proportion to the months you work.

    #table(
      columns: (auto, auto, 1fr, auto, auto),
      align: (col, row) => if col == 1 { right } else { left },
      table-head([Leave], [Days a year], [How it is credited], [Carry forward], [Encashable]),
      ..leave-types
        .map(t => (t.name, str(t.days), t.credit, carry-text(t.carry), if t.encash [Yes] else [No]))
        .flatten(),
    )

  + *Earned leave* is for holidays and planned time off. Plan it with your manager well ahead.
  + *Casual leave* is for short personal needs. You can take up to #plural(casual-max-days, "day") of it in a row.
  + *Sick leave* is for your own illness or injury. For more than #plural(sick-certificate-after, "day") of sick leave in a row, give HR a medical certificate when you return.
  + Leave that is not carried forward or encashed lapses at the end of the leave year.
  + #if count-holidays-inside-leave [
      Weekly offs and public holidays that fall inside a period of leave count as leave.
    ] else [
      Weekly offs and public holidays that fall inside a period of leave do not count as leave.
    ]
]

#clause[Public holidays][
  + The company observes #plural(fixed-holidays.len() + festival-holidays, "paid public holiday") a year: these fixed holidays#if festival-holidays > 0 [, and #plural(festival-holidays, "festival holiday") chosen each year].

    #table(
      columns: (auto, 1fr),
      table-head([Date], [Holiday]),
      ..fixed-holidays.flatten(),
    )

  + HR publishes the full holiday list for the next year by #holiday-list-by.
  + If you are asked to work on a public holiday, you get another day off in its place, taken within the following month.
]

#clause[Maternity leave][
  + Eligible employees get maternity leave as the Maternity Benefit Act, 1961 provides: #maternity-weeks weeks of paid leave, part of which may be taken before the expected date of delivery.
  + The Act sets who is eligible and the leave in other cases, such as for a third child or an adoption. Tell HR as early as you can, and HR will confirm what applies to you.
]

#clause[Paternity leave][
  + Employees who become fathers, by birth or adoption, get #plural(paternity.days, "working day") of paid paternity leave, to be taken within #plural(paternity.within-months, "month") of the birth or adoption.
]

#clause[Bereavement leave][
  + You get #plural(bereavement.days, "working day") of paid leave on the death of a member of your immediate family: your #bereavement.family.
]

#clause[How to apply][
  + Apply for leave in #applying.where.
  + For planned leave, apply at least #plural(applying.planned-notice-days, "day") ahead, and longer ahead for long holidays.
  + For unplanned leave, such as sudden illness, tell #applying.approver by #applying.inform-by on the day, by phone or message, and apply as soon as you are back.
  + If you need more time off than you asked for, tell #applying.approver before the approved leave ends.
]

#clause[Approval][
  + Leave is approved by #applying.approver. Leave of more than #plural(applying.long-leave-days, "day") in a row also needs approval from #applying.second-approver.
  + The approver replies within #plural(applying.reply-days, "working day"). They may ask you to move planned leave when the work needs it, and will agree new dates with you.
  + Once leave is approved, the company will cancel it or call you back only in an emergency.
]

#clause[Encashment][
  #if encashable.len() == 0 [
    Unused leave is not paid out.
  ] else [
    + Only #encashable.join(", ", last: " and ") can be encashed (paid out). Each day is paid at #encashment.day-rate.
    #if encashment.year-end [
      + At the end of the leave year, encashable days above the carry-forward limit are paid out with the next month’s salary.
    ]
    #if encashment.at-exit [
      + When you leave the company, unused encashable days are paid out in your final settlement.
    ]
  ]
]

#clause[Unpaid leave][
  + When you have no paid leave left, you may ask for unpaid leave. It needs approval from both #applying.approver and #applying.second-approver, and is limited to #plural(unpaid.max-days, "day") in a leave year.
  + For each day of unpaid leave, the company deducts #unpaid.day-rate from your salary.
  + Absence without approval is treated as unpaid leave and may also be dealt with under the code of conduct.
]

// The last clause and the signature stay on the same page.
#block(breakable: false)[
  #clause[Records and changes][
    + HR keeps a record of all leave taken and your balance, which you can see in #applying.where. Questions go to #applying.hr-email.
    + The company may change this policy, and will tell everyone in writing before a change takes effect.
  ]

  #v(1.5em)

  #sign-block((..policy.approved-by, date: true))
]
