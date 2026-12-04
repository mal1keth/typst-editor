// Meeting minutes
//
// A record of a meeting: who came, what was discussed, what was decided and
// who will do what by when. Fill in the blocks below: company, meeting,
// people, agenda, action items and the next meeting. The layout after them
// only reads these values, so you should not need to edit it. All names
// here are made up.
//
// To add a row (an attendee, an agenda item, a decision or an action),
// copy a line in its list and change it. Keep the comma at the end.

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
)

// ---------------------------------------------------------------------------
// The meeting

#let meeting = (
  title: "Monthly operations review",
  number: "OPS/2026/12",            // none to leave out
  date: "4 December 2026",
  time: "11:00 am to 12:15 pm",
  place: "Conference room 2, Andheri East office, and video call",
  chair: "Neha Joshi",              // the person running the meeting
  minutes-by: "Rahul Verma",        // the person taking the minutes
)

// ---------------------------------------------------------------------------
// People: (name, role)

#let attendees = (
  ("Neha Joshi", "Head of operations"),
  ("Suresh Nair", "Finance manager"),
  ("Priya Sharma", "Area sales manager"),
  ("Rahul Verma", "Operations executive"),
  ("Farhan Qureshi", "Warehouse supervisor"),
)

// People invited who could not come: (name, role). () if everyone came.
#let absentees = (
  ("Kavita Menon", "HR manager"),
)

// ---------------------------------------------------------------------------
// Agenda. One entry per item, in order:
//   title       the agenda item
//   discussion  what was said, in a few sentences
//   decisions   what was agreed, one line each; () if nothing was decided

#let agenda = (
  (
    title: "Action items from the last meeting",
    discussion: "All four actions from the November meeting are done except the courier rate comparison, which is waiting for one more quote.",
    decisions: (
      "The courier rate comparison carries over to this month.",
    ),
  ),
  (
    title: "Late deliveries in November",
    discussion: "Farhan reported 38 late deliveries out of 1,240, mostly in the last week of the month, when two vehicles were under repair. Priya said three large customers had complained. The team discussed hiring a standby vehicle during peak weeks.",
    decisions: (
      "Hire a standby vehicle on a monthly contract from January to March.",
      "Call the three customers who complained and explain what we are changing.",
    ),
  ),
  (
    title: "Year-end stock count",
    discussion: "Suresh proposed counting stock on 27 and 28 December so the figures are ready for the quarterly accounts. Dispatch will be paused on those days.",
    decisions: (
      "Stock count on 27 and 28 December; no dispatches on those days.",
    ),
  ),
  (
    title: "Any other business",
    discussion: "Rahul asked for the meeting room booking system to be fixed. No other items.",
    decisions: (),
  ),
)

// ---------------------------------------------------------------------------
// Action items: (action, owner, due date)

#let actions = (
  ("Get three quotes for a standby vehicle and share them", "Farhan Qureshi", "11 Dec 2026"),
  ("Call the three customers who complained about late delivery", "Priya Sharma", "9 Dec 2026"),
  ("Finish the courier rate comparison", "Rahul Verma", "18 Dec 2026"),
  ("Tell customers about the dispatch pause on 27 and 28 December", "Priya Sharma", "15 Dec 2026"),
  ("Prepare stock count sheets and assign counting teams", "Suresh Nair", "22 Dec 2026"),
  ("Raise a ticket to fix the meeting room booking system", "Rahul Verma", "8 Dec 2026"),
)

// ---------------------------------------------------------------------------
// Next meeting. none for any field you do not know yet.

#let next-meeting = (
  date: "8 January 2027",
  time: "11:00 am",
  place: "Conference room 2, and video call",
)

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Minutes: " + meeting.title)

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right, heading(level: 1)[Minutes of meeting]),
)

#line(length: 100%, stroke: 0.5pt + hairline)

#text(size: 12pt, weight: "bold", meeting.title)

#kv-table((
  ..if meeting.at("number", default: none) != none { (("Meeting no.", meeting.number),) },
  ("Date", meeting.date),
  ("Time", meeting.time),
  ("Place", meeting.place),
  ("Chaired by", meeting.chair),
  ("Minutes by", meeting.minutes-by),
))

// The lists as arrays, even when a list of one lost its trailing comma.
#let present = as-list(attendees, rows: true)
#let absent = as-list(absentees, rows: true)
#let items = as-list(agenda).map(item => (..item, decisions: as-list(item.at("decisions", default: ()))))
#let action-rows = as-list(actions, rows: true)

// One line per person: the name, then the role in grey.
#let people(rows) = rows.map(((name, role)) => [#name #text(fill: muted)[(#role)]]).join(linebreak())

#grid(
  columns: (1fr, 1fr),
  column-gutter: 2em,
  [
    == Present
    #people(present)
  ],
  [
    == Absent
    #if absent.len() == 0 [None] else { people(absent) }
  ],
)

== Agenda

#enum(..items.map(item => [#item.title]))

== Discussion

#for (i, item) in items.enumerate() {
  block(breakable: false, below: 1em)[
    #strong[#(i + 1). #item.title] \
    #item.discussion
  ]
}

== Decisions

#let decided = items.enumerate().filter(((i, item)) => item.decisions.len() > 0)
#if decided.len() == 0 [
  No decisions were recorded.
] else {
  table(
    columns: (auto, 1fr),
    table-head([Item], [Decision]),
    ..decided
      .map(((i, item)) => item.decisions.map(d => (str(i + 1), d)))
      .flatten(),
  )
}

== Action items

#if action-rows.len() == 0 [
  No action items.
] else {
  table(
    columns: (auto, 1fr, auto, auto),
    align: (col, row) => if col == 0 { right } else { left },
    table-head([\#], [Action], [Owner], [Due by]),
    ..action-rows.enumerate().map(((i, (action, owner, due))) => (str(i + 1), action, owner, due)).flatten(),
  )
}

== Next meeting

#let next = (
  ("Date", next-meeting.date),
  ("Time", next-meeting.time),
  ("Place", next-meeting.place),
).filter(((label, value)) => value != none)
#if next.len() == 0 [To be fixed.] else { kv-table(next) }

#v(2em)

#block(breakable: false, grid(
  columns: (1fr, 1fr),
  column-gutter: 2.5em,
  [
    #strong[Recorded by]
    #sign-block((name: meeting.minutes-by, role: "Minute taker", date: true))
  ],
  [
    #strong[Approved by]
    #sign-block((name: meeting.chair, role: "Chair", date: true))
  ],
))
