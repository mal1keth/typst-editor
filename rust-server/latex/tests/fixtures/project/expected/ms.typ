#import "template.typ": *

#show: paper.with(
  title: [A Paper in Pieces],
  authors: (
    (name: [Gil Example], marks: "1"),
    (name: [Hana Sample], marks: "1,2"),
  ),
  affiliations: (
    (mark: "1", text: [Institute One, City gil\@example.org]),
    (mark: "2", text: [Institute Two]),
  ),
  abstract: [
    In files.
  ],
  keywords: [files, pieces],
  margin: (left: 1.85in, right: 1.85in, top: 1.7in, bottom: 1.7in),
)

#include "sections/intro.typ"

#include "sections/end.typ"

#heading(numbering: none)[References]

#reference[Author, A.: A title. _Journal_ *12*, 3--4 (2001)] <a>

#reference[Writer, B.: Another title. Press (2002)] <b>
