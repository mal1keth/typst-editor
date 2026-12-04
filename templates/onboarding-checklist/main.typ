// Onboarding checklist
//
// Everything to do for a new employee, from before they join to the end of
// their first month, with an owner for each task and the documents to
// collect. Fill in the blocks below: company, the new employee, the people
// who own the tasks, the documents and the checklist. The layout after them
// only reads these values, so you should not need to edit it. All names
// here are made up.
//
// To add a task or a document, copy a line in its list and change it. Keep
// the comma at the end. The last value in a task says whether it is done:
// false prints an empty box (so you can also print the list and tick it by
// hand), true ticks it, and a date such as "28 Dec 2026" ticks it and fills
// in "Done on".

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
)

// ---------------------------------------------------------------------------
// The new employee

#let employee = (
  name: "Rohan Desai",
  id: "ACME-0162",                  // employee ID; none to leave out
  designation: "Senior accounts executive",
  department: "Finance",
  manager: "Suresh Nair",
  buddy: "Priya Sharma",            // a colleague who helps in the first weeks; none to leave out
  start-date: "4 January 2027",
  location: "Andheri East office, Mumbai",
)

// ---------------------------------------------------------------------------
// Who owns the tasks. Change a name here and it changes in every task.

#let hr-manager = (name: "Kavita Menon", role: "HR manager")   // signs the checklist off

#let owners = (
  hr: hr-manager.name + " (HR)",
  it: "Imran Shaikh (IT)",
  manager: employee.manager + " (manager)",
  // With no buddy, the manager takes the buddy’s tasks.
  buddy: if employee.buddy == none { employee.manager + " (manager)" } else { employee.buddy + " (buddy)" },
  admin: "Rahul Verma (admin)",
  accounts: "Accounts team",
  employee: employee.name,
)

// ---------------------------------------------------------------------------
// Documents to collect: (document, what to collect). Collect only what you
// need, keep copies securely, and let only HR and payroll see them.

#let documents = (
  ("PAN card", "Copy, for income tax deduction"),
  ("Aadhaar card", "Copy, for identity and provident fund records"),
  ("Bank details", "Cancelled cheque or bank letter, for salary payments"),
  ("Relieving letter from the previous employer", "Copy; none for a first job"),
  ("UAN (Universal Account Number)", "From the previous employer’s salary slip, to transfer provident fund; none for a first job"),
  ("Educational certificates", "Copies; originals seen and returned"),
  ("Passport-size photographs", "Two, for the ID card"),
)

// ---------------------------------------------------------------------------
// The checklist: one section per stage, each with (task, owner, done)
// rows, done being false, true or the date it was done. Rename, add or
// remove stages as you like.

#let checklist = (
  (
    stage: "Before day one",
    tasks: (
      ("Send the appointment letter and get the signed offer back", owners.hr, "18 Dec 2026"),
      ("Share the first-day details: time, place, who to ask for", owners.hr, "28 Dec 2026"),
      ("Order the laptop and set up email and accounts", owners.it, false),
      ("Prepare the desk, ID card and access card", owners.admin, false),
      ("Plan the first week’s work and meetings", owners.manager, false),
      ("Tell the team who is joining and when", owners.manager, false),
    ),
  ),
  (
    stage: "Day one",
    tasks: (
      ("Welcome and office tour", owners.buddy, false),
      ("Collect the documents listed below and check the originals", owners.hr, false),
      ("Hand over the laptop, ID card and access card", owners.it, false),
      ("Explain the handbook, leave policy and attendance system", owners.hr, false),
      ("Meet the manager to agree on the role and first goals", owners.manager, false),
      ("Lunch with the team", owners.buddy, false),
    ),
  ),
  (
    stage: "First week",
    tasks: (
      ("Add to payroll and provident fund records", owners.accounts, false),
      ("Fill in the nomination and declaration forms", owners.employee, false),
      ("Set up access to the accounting software and shared drives", owners.it, false),
      ("Meet the people they will work with most", owners.manager, false),
      ("Complete the IT security and data use briefing", owners.it, false),
      ("First check-in: questions, blockers, what is unclear", owners.manager, false),
    ),
  ),
  (
    stage: "First 30 days",
    tasks: (
      ("Complete the anti-harassment (POSH) awareness session", owners.hr, false),
      ("Agree written goals for the probation period", owners.manager, false),
      ("Weekly check-ins with the manager", owners.manager, false),
      ("Ask for feedback on onboarding and fix what did not work", owners.hr, false),
      ("30-day review meeting and notes on file", owners.manager, false),
    ),
  ),
)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Onboarding checklist: " + employee.name)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right, heading(level: 1)[Onboarding checklist]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2em,
  kv-table((
    ("Employee", employee.name),
    ..if employee.at("id", default: none) != none { (("Employee ID", employee.id),) },
    ("Designation", employee.designation),
    ("Department", employee.department),
  )),
  kv-table((
    ("Start date", employee.start-date),
    ("Location", employee.location),
    ("Manager", employee.manager),
    ..if employee.at("buddy", default: none) != none { (("Buddy", employee.buddy),) },
  )),
)

// One stage: a checkbox, the task, its owner and the date it was done.
#let stage-table(tasks) = table(
  columns: (auto, 1fr, auto, 2.8cm),
  align: (col, row) => if col == 0 { center + horizon } else { left + horizon },
  table-head([], [Task], [Owner], [Done on]),
  ..tasks
    .map(((task, owner, done)) => (
      checkbox(checked: done != false),
      task,
      owner,
      if type(done) == str { done } else { [] },
    ))
    .flatten(),
)

#for section in as-list(checklist) {
  heading(level: 2, section.stage)
  let tasks = as-list(section.tasks, rows: true)
  if tasks.len() == 0 [No tasks.] else { stage-table(tasks) }
}

== Documents to collect

#table(
  columns: (auto, auto, 1fr),
  align: (col, row) => if col == 0 { center + horizon } else { left + horizon },
  table-head([], [Document], [What to collect]),
  ..as-list(documents, rows: true).map(((name, note)) => (checkbox(), name, note)).flatten(),
)

#v(1.5em)

#block(breakable: false)[
  #strong[Onboarding complete]

  #grid(
    columns: (1fr, 1fr),
    column-gutter: 2.5em,
    sign-block((name: employee.name, role: "Employee", date: true)),
    sign-block((..hr-manager, date: true)),
  )
]
