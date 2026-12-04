// Profit and loss statement
//
// Fill in the blocks below: company, statement, then one list of lines for
// each part of the statement. The layout after them only reads these values,
// so you should not need to edit it. All names and numbers here are made up.
//
// Each line is ("Label", this period, previous period), in rupees; every
// line needs both figures. To print a single column, set `previous: none`
// in the statement block; the third number on each line is then ignored and
// can be left out. Enter a figure that reduces its section as a negative
// number, as closing stock is below.
//
// Worked out for you, with margins as a percentage of revenue:
//   Gross profit       = revenue − cost of goods sold
//   EBITDA             = gross profit − operating expenses
//   Profit before tax  = EBITDA + other income − depreciation − finance costs
//   Profit after tax   = profit before tax − tax

#import "lib.typ": *

// ---------------------------------------------------------------------------
// Company

#let company = (
  name: "Acme Traders Pvt Ltd",
  address: ("Unit 4, Example Industrial Estate", "Andheri East, Mumbai 400 093"),
  cin: "U46100MH2020PTC000000",    // none to leave out
)

// ---------------------------------------------------------------------------
// Statement details

#let statement = (
  covering: "For the month ended 30 November 2026",
  current: "Nov 2026",             // heading of the first column
  previous: "Oct 2026",            // heading of the comparison column; none for one column
  basis: "Unaudited management accounts",  // none to leave out
)

// ---------------------------------------------------------------------------
// Revenue from operations

#let revenue = (
  ("Sales of goods", 1645000, 1520000),
  ("Installation and services", 112500, 98000),
)

// ---------------------------------------------------------------------------
// Cost of goods sold

#let cost-of-goods-sold = (
  ("Opening stock", 480000, 435000),
  ("Purchases", 1085000, 1020000),
  ("Freight inward", 22400, 19800),
  ("Less closing stock", -510000, -480000),
)

// ---------------------------------------------------------------------------
// Operating expenses

#let operating-expenses = (
  ("Salaries and wages", 245000, 245000),
  ("Rent", 85000, 85000),
  ("Electricity and utilities", 18650, 21300),
  ("Marketing", 42000, 30500),
  ("Travel and conveyance", 16820, 12450),
  ("Repairs and maintenance", 9400, 6800),
  ("Professional fees", 25000, 25000),
  ("Office and administration", 13275, 11960),
)

// ---------------------------------------------------------------------------
// Other income

#let other-income = (
  ("Interest on deposits", 4200, 4100),
  ("Discount received", 3150, 1880),
)

// ---------------------------------------------------------------------------
// Depreciation and amortisation

#let depreciation = (
  ("Depreciation on furniture and equipment", 21500, 21500),
)

// ---------------------------------------------------------------------------
// Finance costs

#let finance-costs = (
  ("Interest on working capital loan", 14800, 15250),
  ("Bank charges", 1180, 960),
)

// ---------------------------------------------------------------------------
// Tax expense

#let tax = (
  ("Current tax", 49040, 38620),
  ("Deferred tax", 1200, -850),
)

// ---------------------------------------------------------------------------
// Sums. Amounts are kept in whole paise so every total agrees with its lines.

#let has-previous = statement.previous != none

// A section: its lines in paise and its totals for both periods.
#let section(name, rows) = {
  let rows = as-list(rows, rows: true).map(row => {
    assert(
      type(row) == array and row.len() in (2, 3) and type(row.at(0)) == str,
      message: name + ": each line is (\"Label\", this period, previous period)",
    )
    assert(
      not has-previous or row.len() == 3,
      message: name + ": line \"" + row.at(0) + "\" has no previous-period figure; "
        + "write (\"" + row.at(0) + "\", this period, previous period), "
        + "or set previous: none in the statement block",
    )
    (
      label: row.at(0),
      now: to-paise(row.at(1)),
      before: if has-previous { to-paise(row.at(2)) } else { 0 },
    )
  })
  (
    rows: rows,
    now: rows.map(row => row.now).sum(default: 0),
    before: rows.map(row => row.before).sum(default: 0),
  )
}

#let revenue = section("revenue", revenue)
#let cost-of-goods-sold = section("cost-of-goods-sold", cost-of-goods-sold)
#let operating-expenses = section("operating-expenses", operating-expenses)
#let other-income = section("other-income", other-income)
#let depreciation = section("depreciation", depreciation)
#let finance-costs = section("finance-costs", finance-costs)
#let tax = section("tax", tax)

// Combine sections or results period by period: combine(a, b, (x, y) => x - y).
#let combine(a, b, f) = (now: f(a.now, b.now), before: f(a.before, b.before))

#let gross-profit = combine(revenue, cost-of-goods-sold, (x, y) => x - y)
#let ebitda = combine(gross-profit, operating-expenses, (x, y) => x - y)
#let profit-before-tax = (
  now: ebitda.now + other-income.now - depreciation.now - finance-costs.now,
  before: ebitda.before + other-income.before - depreciation.before - finance-costs.before,
)
#let profit-after-tax = combine(profit-before-tax, tax, (x, y) => x - y)

// A share of revenue as a percentage with one decimal place, e.g. "38.7%".
#let margin(result, period) = {
  let base = revenue.at(period)
  if base == 0 { return "–" }
  let tenths = to-paise(result.at(period) / base * 100, decimals: 1)
  let sign = if tenths < 0 { "−" } else { "" }
  let tenths = calc.abs(tenths)
  sign + str(calc.quo(tenths, 10)) + "." + str(calc.rem(tenths, 10)) + "%"
}

// ---------------------------------------------------------------------------
// Layout

#show: doc-setup.with(title: "Profit and loss statement")

#grid(
  columns: (1fr, auto),
  column-gutter: 2em,
  {
    show strong: set text(size: 14pt)
    party(company)
  },
  align(right)[
    #heading(level: 1)[Profit and loss statement]
    #statement.covering
    #if statement.at("basis", default: none) != none [
      \ #text(fill: muted, statement.basis)
    ]
  ],
)

#v(0.6em)

#{
  let columns = if has-previous { 3 } else { 2 }
  let periods = if has-previous { ("now", "before") } else { ("now",) }
  let amounts(x, style: it => it) = periods.map(p => style(money(x.at(p))))

  // A section heading, its lines, and a total when it has more than one line.
  let part(title, s, total-label) = {
    if s.rows.len() == 0 { return () }
    let cells = (table.cell(colspan: columns, inset: (top: 9pt, bottom: 3pt), strong(title)),)
    for row in s.rows {
      cells += (pad(left: 1em, row.label), ..amounts(row))
    }
    if s.rows.len() > 1 {
      cells += (
        table.hline(start: 1, stroke: 0.5pt + hairline),
        pad(left: 1em, total-label),
        ..amounts(s),
      )
    }
    cells
  }

  // A computed result in bold, then its margin.
  let result(label, x, margin-label) = (
    table.hline(stroke: 0.75pt + ink),
    table.cell(inset: (top: 6pt, bottom: 3pt), strong(label)),
    ..amounts(x, style: it => table.cell(inset: (top: 6pt, bottom: 3pt), strong(it))),
    text(fill: muted, margin-label),
    ..periods.map(p => text(fill: muted, margin(x, p))),
  )

  table(
    columns: (1fr,) + (auto,) * (columns - 1),
    align: (col, row) => if col == 0 { left } else { right },
    stroke: none,
    inset: (x: 5pt, y: 2.5pt),
    table.header(
      [],
      strong(statement.current),
      ..if has-previous { (strong(statement.previous),) },
      table.hline(stroke: 0.5pt + hairline),
    ),
    ..part("Revenue from operations", revenue, "Total revenue"),
    ..part("Cost of goods sold", cost-of-goods-sold, "Total cost of goods sold"),
    ..result("Gross profit", gross-profit, "Gross margin"),
    ..part("Operating expenses", operating-expenses, "Total operating expenses"),
    ..result("EBITDA", ebitda, "EBITDA margin"),
    ..part("Other income", other-income, "Total other income"),
    ..part("Depreciation and amortisation", depreciation, "Total depreciation and amortisation"),
    ..part("Finance costs", finance-costs, "Total finance costs"),
    ..result("Profit before tax", profit-before-tax, "Profit before tax margin"),
    ..part("Tax expense", tax, "Total tax expense"),
    ..result("Profit after tax", profit-after-tax, "Net profit margin"),
    table.hline(stroke: 0.75pt + ink),
  )
}

#v(0.6em)
#text(size: 8.5pt, fill: muted)[Margins are shown as a percentage of revenue from operations.]
