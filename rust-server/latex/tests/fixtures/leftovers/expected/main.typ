#import "template.typ": *

#show: paper.with(
  title: [What stays],
  authors: (
    (name: [J. Example]),
  ),
  margin: (left: 1.86in, right: 1.86in, top: 1.69in, bottom: 1.69in),
)

Before #unconverted("\\unknowncommand")with an argument after.

x
Words inside a strange environment.

#figure(
  kind: image,
  placement: auto,
  [#unconverted(```tex
  \begin{tikzpicture}
      \draw (0,0) -- (1,1);
    \end{tikzpicture}
  ```)],
  caption: [A drawing in code.],
) <fig:tikz>

#unconverted("\\input{not-there}")
See #unconverted("nowhere?"), #unconverted("[nobody?]"), and @fig:tikz.
A formula with $#unconverted("\\strangesymbol") x + 1$.
