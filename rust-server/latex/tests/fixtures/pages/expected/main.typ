#import "template.typ": *

#show: paper.with(
  title: [Pages],
  authors: (
    (name: [A. Author]),
  ),
  margin: (left: 0.68in, right: 0.68in, top: 0.75in, bottom: 1in),
  columns: 2,
  column-gap: 0.17in,
)

= Protocol

The end of a column.

#colbreak(weak: true)

The next one, with $cal(F)_(mono(Z))^(cal(R)_Q)$ below $sans("ct")_(b_(i_0))$.
A scheme has the parts $T = \(sans("Prepare"),$ $sans("Collect"),$ $sans("Inspect"),$ $sans("Answer"),$ $sans("Reconstruct")\)$.

#figure(
  kind: image,
  placement: auto,
  scope: "parent",
  [
    #block(width: 100%, stroke: 0.5pt, inset: 8pt)[
      #set align(start)
      #set par(justify: false)
      *Setup.* One.

      Two.

      + Generates $(sans(q), sans("st")) := sans("Query")(i)$.
      + Sends $sans(q)$.
    ]
  ],
  caption: [A protocol.],
)

The end of the page.

#pagebreak(weak: true)

See @one, @deep and @eq.

#show: appendix

== First proof <one>

$ a = b $ <eq>

=== A detail <deep>

Text.

== Second proof

Text.
