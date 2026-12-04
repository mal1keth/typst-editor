// Employee handbook
//
// The rules and ways of working every employee should know: hours,
// attendance, conduct, the anti-harassment policy and Internal Committee,
// leave, expenses, IT use and leaving the company. Fill in the blocks
// below. The handbook text after them only reads these values, so you
// should not need to edit it. All names and figures here are a made-up
// sample.
//
// Before you use it:
// - Check hours, holidays, leave and exit terms against the Shops and
//   Establishments Act of your state and its rules, and against your
//   appointment letters. Where they differ, the law and the letters win.
// - The anti-harassment section follows the Sexual Harassment of Women at
//   Workplace (Prevention, Prohibition and Redressal) Act, 2013 (the POSH
//   Act). Set up your Internal Committee before you name it here.
// - Set sample-note to false only after you have adapted the handbook.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  short-name: "Acme",                 // what the handbook calls the company
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
  founded: "2014",
  what-we-do: "We distribute kitchen and home products to more than 600 retailers across Maharashtra and Gujarat, from our warehouse in Bhiwandi and our office in Mumbai.",
  values: (
    ("Customers first", "We keep our promises on price, quality and delivery dates."),
    ("Own it", "If you see a problem, fix it or tell someone who can."),
    ("Be straight", "We say what we think, politely, and we do not hide mistakes."),
    ("Keep it simple", "We prefer a clear process to a clever one."),
  ),
  founder: (name: "Arjun Mehta", role: "Founder and director"),   // signs the welcome
)

// ---------------------------------------------------------------------------
// Handbook details

#let handbook = (
  state: "Maharashtra",               // the state whose Shops and Establishments Act applies
  version: "1.0",
  effective-date: "1 January 2027",
  owner: "Kavita Menon, HR manager",  // keeps this handbook up to date
  hr-email: "hr@acmetraders.example",
  sample-note: true,                  // false hides the “sample handbook” note at the top
)

// ---------------------------------------------------------------------------
// Working hours and attendance. State law limits daily and weekly hours and
// sets rest breaks, weekly offs and overtime pay: confirm these.

#let hours = (
  days: "Monday to Saturday, with the second and fourth Saturday off",
  start: "9:30 am",
  end: "6:30 pm",
  lunch: "a one-hour lunch break",
  weekly-off: "Sunday",
  flexible: "You may start any time between 9:00 and 10:30 am, as long as you work your full hours.",   // none if hours are fixed
)

#let attendance = (
  record: "the attendance app on your phone, when you arrive and when you leave",
  inform-by: "10:00 am",              // tell your manager by this time if you will be absent or late
  late-limit: 3,                      // late arrivals a month before HR follows up
  work-from-home: "Work from home needs your manager’s approval in advance.",   // none to leave out
)

// ---------------------------------------------------------------------------
// Code of conduct

#let conduct = (
  "Treat colleagues, customers and suppliers with respect, whatever their gender, religion, caste, region, language, age, disability or sexual orientation.",
  "Be honest in your work and records. Never alter a bill, invoice, timesheet or stock count.",
  "Do not come to work under the influence of alcohol or drugs.",
  "Keep company money, stock and equipment safe, and use them only for work.",
  "Do not share confidential information about the company, customers or colleagues, during or after your employment.",
  "Do not speak for the company on social media or to the press unless you are authorised to.",
)

#let gift-limit = 2000                // in rupees: gifts above this from customers or suppliers must be declined or reported
#let conduct-contact = "your manager or HR"

// ---------------------------------------------------------------------------
// Prevention of sexual harassment (POSH Act)
//
// The POSH Act says who must have an Internal Committee and who sits on it
// (it is chaired by a senior woman employee and includes an external
// member). Confirm the requirements, constitute the Committee, then list
// its members here: (name, role on the Committee, contact).

#let internal-committee = (
  ("Kavita Menon", "Presiding Officer", "kavita.menon@acmetraders.example"),
  ("Suresh Nair", "Member", "suresh.nair@acmetraders.example"),
  ("Priya Sharma", "Member", "priya.sharma@acmetraders.example"),
  ("Dr. Leela Rao, Example Women’s Trust", "External member", "leela.rao@example.org"),
)
#let ic-email = "ic@acmetraders.example"
// The time limit for a complaint. The Act sets it, and lets the Committee
// extend it; confirm the current rule before you use this wording.
#let complaint-within = "three months of the incident, or of the last incident in a series"

// ---------------------------------------------------------------------------
// Leave: the handbook only summarises it and points to the leave policy

#let leave = (
  policy-name: "Leave policy",
  where: "the HR portal",             // where employees find the leave policy and apply for leave
  summary: (                          // the main leave types, in a few words each
    "earned leave for holidays and planned time off",
    "casual leave for short personal needs",
    "sick leave",
    "paid public holidays",
    "leave for maternity, paternity or bereavement",
  ),
)

// ---------------------------------------------------------------------------
// Expenses

#let expenses = (
  claim-within-days: 30,              // submit a claim within this many days of spending
  approver: "your manager",
  paid-with: "your next month’s salary",
  exception-approver: "your head of department",   // can approve spending above the limits, in advance
  // Limits per category: (category, limit as written).
  limits: (
    ("Train travel", "AC 3-tier, or AC chair car"),
    ("Air travel", "Economy class, with your head of department’s approval"),
    ("Hotel", "Up to ₹4,000 a night"),
    ("Meals when travelling", "Up to ₹800 a day"),
    ("Local travel", "Auto-rickshaw, cab or own vehicle at ₹8 a km"),
  ),
)

// ---------------------------------------------------------------------------
// IT and data use

#let it = (
  contact: "Imran Shaikh, it@acmetraders.example",
  report-within: "the same day",      // how soon to report a lost device or a security problem
  personal-devices: "You may read work email on your own phone if it has a screen lock. Do not store company files on personal devices.",
)

// ---------------------------------------------------------------------------
// Leaving the company
//
// The law may set a deadline for paying final dues (salary to the last
// day, leave encashment and so on). Confirm it before you replace
// `final-settlement` with a period of your own, such as “within N days of
// your last working day”, and keep that period within the deadline.

#let exit = (
  final-settlement: "within the time the law requires",   // when the final settlement is paid
  return-items: ("laptop and charger", "ID and access cards", "company SIM card", "any documents and files"),
)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Employee handbook", prose: true)

#title-block([Employee handbook], author: party(company))

#kv-table((
  ("Version", handbook.version),
  ("Effective date", handbook.effective-date),
  ("Maintained by", handbook.owner),
))

#if handbook.sample-note {
  note-box[
    *Sample handbook.* Adapt it to your company before you use it. The Shops and Establishments Act of #handbook.state and other labour laws set minimum standards for working hours, leave, holidays and pay; where the law gives employees more than this handbook, the law applies.
  ]
}

#outline(title: [Contents], depth: 1)

#clause[Welcome][
  Welcome to #company.name. We are glad you are here.

  This handbook explains how we work and what we expect of each other. Please read it in your first week, keep it handy, and ask HR at #handbook.hr-email about anything that is not clear. It does not replace your appointment letter: where the two differ, your letter applies.

  // A block, so the signature is not indented as a new paragraph.
  #block(above: 1.2em)[
    #company.founder.name \
    #company.founder.role
  ]
]

#clause[About us][
  #company.short-name was founded in #company.founded. #company.what-we-do

  #let values = as-list(company.values, rows: true)
  #if values.len() > 0 [
    // Sticky, so the lead-in never stands alone at the foot of a page; `all`
    // keeps its paragraph indent, which a block would otherwise drop.
    #block(sticky: true)[#set par(first-line-indent: (amount: par-indent, all: true)); #par[What we value:]]

    #for (name, meaning) in values [
      - *#name.* #meaning
    ]
  ]
]

#clause[Working hours][
  + Our working days are #hours.days. Normal hours are #hours.start to #hours.end, with #hours.lunch. The weekly off is #hours.weekly-off.
  #if hours.at("flexible", default: none) != none [
    + #hours.flexible
  ]
  + Work beyond your normal hours must be agreed with your manager in advance. It is paid or given back as time off, as the law and your appointment letter provide.
]

#clause[Attendance][
  + Record your attendance in #attendance.record.
  + If you will be absent or late, tell your manager by #attendance.inform-by that day.
  + If you are late more than #plural(attendance.late-limit, "time") in a month, HR will talk to you about it.
  #if attendance.at("work-from-home", default: none) != none [
    + #attendance.work-from-home
  ]
]

#clause[Code of conduct][
  + We expect everyone to:
    #for rule in as-list(conduct) [- #rule]
  + *Conflicts of interest.* Tell HR in writing if you, or a close relative, have a business or financial interest in a customer, supplier or competitor.
  + *Gifts.* Decline any gift worth more than #inr(gift-limit, decimals: 0) from a customer or supplier, or report it to HR. Never accept cash.
  + *Raising concerns.* If you see something wrong, tell #conduct-contact. You will not be penalised for raising a concern in good faith.
  + Breaking these rules can lead to disciplinary action, up to dismissal, after a fair hearing.
]

#clause[Prevention of sexual harassment][
  + #company.short-name does not tolerate sexual harassment. We follow the Sexual Harassment of Women at Workplace (Prevention, Prohibition and Redressal) Act, 2013 (the “*POSH Act*”). Complaints by women are handled under the Act, and we apply the same process to complaints from anyone else.
  + Sexual harassment includes any unwelcome act or behaviour of a sexual nature, such as physical contact and advances, a demand or request for sexual favours, sexually coloured remarks, showing pornography, or any other unwelcome physical, verbal or non-verbal conduct of a sexual nature. It covers conduct at the office, on work trips, at work events and online.
  // Sticky, so the lead-in never stands alone at the foot of a page.
  + #block(sticky: true)[Our Internal Committee hears complaints:]

    #table(
      columns: (1fr, auto, auto),
      table-head([Name], [Role], [Contact]),
      ..internal-committee.flatten(),
    )

  + To complain, write to the Presiding Officer or any member, or to #ic-email, within #complaint-within. The Committee may extend this time limit as the Act allows. If you cannot write it yourself, a member will help you.
  + The Committee will inquire fairly, hear both sides and recommend action. Complaints and inquiries are kept confidential.
  + No one will be penalised for making a complaint in good faith or for helping an inquiry. Retaliation is itself misconduct.
]

#clause[Leave and holidays][
  + You get #as-list(leave.summary).join(", ", last: " and "). How much, how it builds up, and how to apply are set out in the *#leave.policy-name*, which you can find in #leave.where.
  + Plan leave with your manager, and apply before you take it except in an emergency.
]

#clause[Expenses][
  + The company pays back reasonable expenses you incur on its business. Claim them on the expense claim form, with the bills, within #plural(expenses.claim-within-days, "day") of spending. Claims are approved by #expenses.approver and paid with #expenses.paid-with.
  + #block(sticky: true)[These limits apply unless #expenses.exception-approver approves otherwise in advance:]

    #table(
      columns: (auto, 1fr),
      table-head([Expense], [Limit]),
      ..expenses.limits.flatten(),
    )
]

#clause[IT and data use][
  + Company laptops, phones, email and software are for work. Light personal use is fine if it does not get in the way of work or break these rules.
  + Keep devices locked when you step away. Use strong passwords, do not share them, and use two-step login where it is offered.
  + Do not install software or browser extensions without IT’s approval, and do not copy company or customer data to personal email, drives or apps.
  + #it.personal-devices
  + Handle personal data about customers and colleagues only as your work needs, and keep it confidential.
  + Report a lost device, a suspicious email or any security problem to #it.contact within #it.report-within.
  + The company may check its devices and accounts to keep them secure, and you should not expect them to be private.
]

#clause[Leaving the company][
  + To resign, write to your manager and HR. Your notice period is in your appointment letter; the company may agree to release you earlier.
  + During your notice period, hand over your work and pass on what you know so others can carry on.
  + On your last day, return your #as-list(exit.return-items).join(", ", last: " and ").
  + HR will hold an exit conversation with you, to learn what we can do better.
  + Your final settlement, including salary to your last day and any leave encashment, is paid #exit.final-settlement. You then get your relieving letter and experience letter.
  + Your duty to keep company information confidential continues after you leave.
]

#clause[Changes to this handbook][
  #company.short-name may update this handbook. HR will tell everyone in writing before a change takes effect, and the latest version is always in #leave.where.
]

#pagebreak(weak: true)

#block(breakable: false, above: section-above)[
  = Acknowledgement

  I have received and read the #company.name employee handbook, version #handbook.version, and I agree to follow it. I understand that I can ask HR about anything that is not clear.

  #sign-block(
    (role: "Employee’s name"),
    (role: "Employee ID"),
    (role: "Employee’s signature"),
    (role: "Date"),
  )
]
