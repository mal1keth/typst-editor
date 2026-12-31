#import "template.typ": *

#show: paper.with(
  title: [Pictures and Tables],
  authors: (
    (name: [Dee Example], marks: "1"),
    (name: [Eli Sample], marks: "2"),
  ),
  affiliations: (
    (mark: "1", text: [Test University, Somewhere, dee\@example.org]),
    (mark: "2", text: [Sample Institute]),
  ),
  abstract: [
    Squares, twice.
  ],
  keywords: [squares, tests],
  margin: (left: 0.68in, right: 0.68in, top: 0.75in, bottom: 1in),
  columns: 2,
  column-gap: 0.17in,
)

= Figures

@fig:one is a drawing, @fig:two[Fig.] has parts, @fig:two:b[] is the second one.

#figure(
  placement: auto,
  image("figures/square.pdf", width: 50%),
  caption: [A square, from a PDF.],
) <fig:one>

#figure(
  kind: image,
  placement: auto,
  scope: "parent",
  grid(
    columns: (1fr, 1fr),
    gutter: 1em,
    [#part(image("figures/square.pdf", width: 100%), caption: [First]) <fig:two:a>],
    [#part(image("figures/dot.png", width: 100%), caption: [Second]) <fig:two:b>],
  ),
  caption: [Two parts.],
) <fig:two>

#figure(
  kind: image,
  placement: auto,
  unconverted("Image: missing-file"),
  caption: [This one's file is not in the project.],
)

= Tables

See @tab:a.

#figure(
  placement: auto,
  table(
    columns: 3, align: (left, center, right), stroke: none,
    table.hline(stroke: 0.8pt),
    [Name], table.cell(colspan: 2, align: center)[Score],
    table.hline(start: 1, stroke: 0.5pt),
    [], [first], [second],
    table.hline(stroke: 0.5pt),
    table.cell(rowspan: 2)[Both], [1], [2.5],
    [3], [$pi$],
    [One], [5], [*6*],
    table.hline(stroke: 0.8pt),
  ),
  caption: [Results, in points],
) <tab:a>

#figure(
  kind: table,
  placement: auto,
  text(size: 0.8em, table(
    columns: 7, align: (left, center, center, center, center, center, center), stroke: none,
    [Method], [Accuracy], [Precision], [Recall], [F1 score], [Time], [Memory],
    [First], [0.12345], [0.23456], [0.34567], [0.45678], [12.34], [123.45],
  )),
  caption: [Wider than the column],
)

#align(center, table(
  columns: (auto, 3cm), align: left,
  [a], [b],
  [c], [d, with more words in it],
))

#figure(
  kind: image,
  numbering: none,
  placement: auto,
  scope: "parent",
  [
    #block(width: 100%, stroke: 0.5pt, inset: 8pt)[
      #set align(start)
      #set par(justify: false)
      The first half of a box, without a caption.
    ]
  ],
)

- A figure in a list.

#figure(
  kind: image,
  placement: auto,
  scope: "parent",
  [
    #block(width: 100%, stroke: 0.5pt, inset: 8pt)[
      #set align(start)
      #set par(justify: false)
      The second half.
    ]
  ],
  caption: [A box in two halves.],
)
