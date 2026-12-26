#import "template.typ": *

#show: paper.with(
  paper: "a4",
  margin: (left: 0.98in, right: 1.18in, top: 1in, bottom: 1in),
  size: 11pt,
)

#align(center)[
  #text(size: 1.7em)[Counting Pebbles in the Dark \
  and Telling Nobody]

  #text(size: 1.2em)[Ada Example#footnote[Institute of Pebbles, `ada@example.org`.] <note-0>#h(1em)Bo Sample#footnote[School of the Dark.]#h(1em)Cy Case#footnote(<note-0>)]

  #text(size: 0.9em)[26 December 2026]
]

#align(center)[*Abstract*]

#quote(block: true)[We count pebbles in the dark, and tell nobody how many there are.]

= Introduction

The parties hold $c t_(a_0)$ and $c t_(a_1)$, and ask the ideal functionality $cal(F)_(mono("NIZK"))^(cal(R)_Q)$ whether the pebbles were counted
as they should be, which $cal(F)_(mono("NIZK"))^(cal(R)_Q)$ answers with yes or no for each of the pebbles $p_1, dots.h, p_n$ in turn.

#text(size: 1.4em)[*A line that stands alone*]

A word in the middle of a line does not. The two games are
$
  #ruled(table(
  columns: 1, align: left, stroke: none,
  table.vline(x: 0, stroke: 0.5pt),
  table.vline(x: 1, stroke: 0.5pt),
  table.hline(stroke: 0.5pt),
  [$underline(sans("Game")_0 (lambda))$],
  [$x <- {0, 1}^lambda$],
  [$"return" A(x)$],
  table.hline(stroke: 0.5pt),
)) approx #ruled(table(
  columns: 2, align: left,
  [$y <- 0$], [$"one"$],
  [$y/2$], [$"two"$],
))
$
and $mat(delim: "[", augment: #(hline: 1, vline: 1), A, B; C, D)$ is a matrix.
