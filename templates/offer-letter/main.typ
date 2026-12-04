// Template only. Not reviewed by a lawyer and not legal advice. Have a lawyer check it before you sign.
//
// Offer letter (India)
//
// A job offer with a cost-to-company (CTC) table and an acceptance block.
// Fill in the blocks below: your company, the candidate, the offer and the
// salary. The letter after them only reads these values; the PF, gratuity
// and totals in the CTC table are worked out for you. Everything in
// [square brackets] is a made-up placeholder; replace it, and remove the
// brackets.
//
// Before you send it:
// - PF, gratuity and what counts as "wages" for them are set by labour law
//   and change from time to time. Confirm the rates and the salary split
//   with your payroll provider or accountant.
// - State shops and establishments laws (and, for some employers, standing
//   orders) can set working hours, leave and notice rules. Check the ones
//   that apply where the employee will work.
// - No non-compete. Do not add a clause stopping the employee from working
//   elsewhere after leaving: a post-employment non-compete is generally
//   unenforceable under section 27 of the Indian Contract Act, 1872.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Your company

#let company = (
  name: "[Acme Traders Pvt Ltd]",
  address: ("[Unit 4, Example Industrial Estate]", "[Andheri East, Mumbai 400093]"),
  email: "[hr@acmetraders.example]",
  phone: "[+91 22 0000 0000]",
  signatory: "[Neha Joshi]",          // the person signing the offer
  designation: "[Head of People]",
)

// ---------------------------------------------------------------------------
// The candidate

#let candidate = (
  name: "[Arjun Mehta]",
  address: ("[22, Sample Housing Society]", "[Kothrud, Pune 411038]"),
  greeting: "[Arjun]",                // printed after "Dear"
)

// ---------------------------------------------------------------------------
// The offer

#let offer = (
  reference: "[ACME/HR/2026/031]",
  date: "[4 December 2026]",
  accept-by: "[11 December 2026]",    // the offer lapses after this date
  position: "[Senior Accounts Executive]",
  department: "[Finance]",
  reports-to: "[Suresh Nair, Finance Manager]",
  location: "[our Andheri East office, Mumbai]",
  start-date: "[4 January 2027]",
  hours: "[9:30 am to 6:30 pm, Monday to Friday, with a one-hour lunch break]",
  probation-months: 6,
  probation-notice-days: 15,          // notice on either side during probation
  notice-days: 60,                    // notice on either side after confirmation
  city: "[Mumbai]",                   // courts with jurisdiction
  documents: (                        // what to bring on the first day
    "PAN card and Aadhaar card",
    "educational certificates and mark sheets",
    "relieving letter and last three salary slips from your current employer",
    "two passport-size photographs",
  ),
)

// ---------------------------------------------------------------------------
// Salary: monthly amounts in whole rupees
//
// Under the labour codes’ definition of “wages”, allowances beyond about
// half of total pay can be counted as wages, which changes the provident
// fund and gratuity base. Confirm the salary split and both rates below
// with your accountant or payroll provider.

#let salary = (
  basic: 40000,
  hra: 16000,                // house rent allowance
  special-allowance: 21276,  // adjust this to reach the CTC you want
)

// Employer’s provident fund contribution, as a % of basic pay. 12% is the
// rate commonly used; confirm the current rate with your payroll provider.
#let employer-pf-rate = 12
// The monthly basic on which the employer’s PF is worked out: none to use
// the full basic, or a figure such as the statutory wage ceiling (confirm
// its current amount before you use it).
#let pf-wage-limit = none
// Gratuity provision, as a % of basic pay. 4.81% (15 days’ basic for each
// year of service, on a 26-day month: 15 ÷ 26 ÷ 12) is the provision
// commonly used; confirm it with your payroll provider.
#let gratuity-rate = 4.81

// ---------------------------------------------------------------------------
// CTC, in whole rupees

#let pf-base = if pf-wage-limit == none { salary.basic } else { calc.min(salary.basic, pf-wage-limit) }
#let employer-pf = int(calc.round(pf-base * employer-pf-rate / 100))
#let gratuity = int(calc.round(salary.basic * gratuity-rate / 100))
#let gross = salary.basic + salary.hra + salary.special-allowance
#let ctc = gross + employer-pf + gratuity

#let rupees(n) = inr(n, decimals: 0)

#let documents = as-list(offer.documents)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Offer letter", footer-note: legal-note)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right, heading(level: 1)[Offer letter]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  [
    #text(fill: muted)[To]
    #party(candidate)
  ],
  kv-table((
    ("Reference", offer.reference),
    ("Date", offer.date),
    ("Reply by", offer.accept-by),
  )),
)

#v(0.4em)

Dear #candidate.greeting,

We are pleased to offer you employment with #company.name (the “*Company*”) as *#offer.position*, on the terms below.

#clause[Position][
  + You will join the #offer.department team as #offer.position, reporting to #offer.reports-to. Your place of work is #offer.location.
  + Your start date is #offer.start-date. This offer lapses if we do not receive your signed acceptance by #offer.accept-by.
]

#clause[Salary][
  + Your annual cost to company (CTC) is *#rupees(ctc * 12)*, made up as shown below. Salary is paid monthly, after deduction of income tax at source, your own provident fund contribution and any professional tax that applies.

    #table(
      columns: (1fr, auto, auto),
      align: (left, right, right),
      table-head([Component], [Monthly], [Annual]),
      [Basic salary], rupees(salary.basic), rupees(salary.basic * 12),
      [House rent allowance], rupees(salary.hra), rupees(salary.hra * 12),
      [Special allowance], rupees(salary.special-allowance), rupees(salary.special-allowance * 12),
      strong[Gross salary], strong(rupees(gross)), strong(rupees(gross * 12)),
      [Employer’s provident fund contribution], rupees(employer-pf), rupees(employer-pf * 12),
      [Gratuity (provision)], rupees(gratuity), rupees(gratuity * 12),
      table.hline(stroke: 0.75pt + ink),
      strong[Total cost to company], strong(rupees(ctc)), strong(rupees(ctc * 12)),
    )

  + Gratuity is not paid monthly. It is paid when you leave, if you are eligible for it under the law at that time.
]

#clause[Probation and notice][
  + You will be on probation for #plural(offer.probation-months, "month") from your start date. The Company may extend it by written notice. Your employment is confirmed only when the Company tells you so in writing.
  + During probation, either you or the Company may end your employment by giving #plural(offer.probation-notice-days, "day") of written notice. After confirmation, the notice is #plural(offer.notice-days, "day").
  + The Company may pay salary in place of any part of the notice period, and may agree to release you early. The Company may end your employment without notice for serious misconduct, following its policies and the law.
]

#clause[Working hours and leave][
  + Your normal working hours are #offer.hours.
  + You are entitled to leave and public holidays under the Company’s leave policy, as amended from time to time, and the law that applies.
]

#clause[Confidentiality and intellectual property][
  + During and after your employment, you must keep confidential all non-public information about the Company, its customers, suppliers and staff, and use it only for your work.
  + Work you create in the course of your employment, and all intellectual property rights in it, belong to the Company. You will sign any document needed to confirm this.
]

#clause[Background verification and joining][
  + This offer depends on a satisfactory check of your identity, education, past employment and references. By accepting it, you agree to the Company, or an agency acting for it, carrying out these checks.
  + If any information you have given is found to be false or incomplete, the Company may withdraw this offer or end your employment.
  + On your first day, please bring originals and copies of your #documents.join("; ", last: "; and ").
]

#clause[Other terms][
  + Your employment is also governed by the Company’s policies, as in force from time to time, and by the appointment letter you will receive on joining.
  + This offer is governed by the laws of India, and the courts at #offer.city have jurisdiction over any matter arising from it.
]

We look forward to welcoming you to the team.

#v(0.4em)

#sign-block((org: company.name, name: company.signatory, role: company.designation))

#v(1em)

#block(breakable: false)[
  == Acceptance

  I have read this offer and accept it on the terms above. I will join on #box(width: 4.5cm, line(length: 100%, stroke: 0.5pt + ink)).

  #v(0.4em)

  #sign-block((name: candidate.name, role: "Signature", date: true))
]
