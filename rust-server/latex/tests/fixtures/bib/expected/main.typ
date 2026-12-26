#import "template.typ": *

#show: paper.with(
  title: [Citations],
  authors: (
    (name: [F. Example]),
  ),
  margin: (left: 1.86in, right: 1.86in, top: 1.69in, bottom: 1.69in),
)

#cite(<doe2020>, form: "prose") said it first, others later @roe-smith:21 @doe2020. See also
see @doe2020[p.~3], #cite(<doe2020>, form: "author") in #cite(<doe2020>, form: "year"), and #unconverted("[nobody?]").

#bibliography("references.bib", title: [References], style: "apa")
