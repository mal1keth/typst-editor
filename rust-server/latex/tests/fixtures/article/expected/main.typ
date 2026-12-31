#import "template.typ": *

#show: paper.with(
  title: [Tides in a Small Harbour#footnote[Written for this test.]],
  authors: (
    (name: [Ada Example#footnote[Corresponding author.]]),
    (name: [Bo Sample]),
  ),
  date: [May 2024],
  abstract: [
    We watch the water rise and fall for 30~days. It does so twice a day.
  ],
  paper: "a4",
  margin: (left: 1.64in, right: 1.64in, top: 1.73in, bottom: 1.73in),
  size: 11pt,
)

#outline()

= Introduction <sec:intro>

The harbour is "small", and its keeper calls it 'tiny'---but the tide doesn't
mind. Levels of 1--3 m are common, e.g., in spring. We use _gauges_ and
_poles_; see @sec:method and @sec:sub[Sec.], or
@sec:intro[] again on page~#ref(<sec:intro>, form: "page", supplement: none).

Müller, Erdős, Ørsted and François agree.#footnote[In a letter, with
100% certainty & \$5.] A *bold _and_ loud* claim, some `code_name`,
a #smallcaps[Tool], and half#emph[way] emphasis. Visit #link("https://example.org/a_b?c=d")
or #link("https://example.org")[the site].

#heading(level: 2, numbering: none)[A heading with $ a = b $ and no number] <eq:head>

See #link(<eq:head>)[A heading with and no number].

2024\. This line starts with a number and a dot.

\- This one starts with a dash.

= Method <sec:method>

== Steps <sec:sub>

- Read the gauge.
- Write it down:

  + #metadata(none) <it:ink>in ink,
  + twice.

Item~#link(<it:ink>)[1] matters.

#[
  #set enum(numbering: "(i)", full: false)
  + First.

  + Second.

    With another paragraph.
]

/ High water: The top.
/ Low water: The bottom.

#quote(block: true)[#text(size: 0.9em)[The sea is patient.]]

#align(center)[Centred words.]

#show: appendix

= Raw data <app:raw>

See @app:raw. \# \@here \[not a link\] \<neither> a \/\/ b \* c \_d\_ \\.
