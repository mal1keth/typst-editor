#import "template.typ": *

#let definition = theorem-like("Definition", kind: "theorem-definition", upright: true)
#let lemma = theorem-like("Lemma", numbering: in-section)
#let note = theorem-like("Note", numbering: none, upright: true)
#let theorem = theorem-like("Theorem", numbering: in-section)

#show: paper.with(
  title: [Statements],
  authors: (
    (name: [I. Example]),
  ),
)

= Claims

#definition[A number is _even_ if it is $#unconverted("2k")$.] <def:even>

#theorem(title: [Sum of evens])[The sum of two even numbers is even.] <thm:sum>

#proof[$#unconverted("2k + 2l = 2(k+l)")$, by @def:even.]

#lemma[Zero is even.] <lem:zero>

#proof(title: [Proof of @lem:zero])[Take $#unconverted("k=0")$ in @thm:sum.]

#note[Nothing more.]

= Procedures

#figure(
  kind: "algorithm",
  supplement: [Algorithm],
  placement: auto,
  steps[
    *Require:* $#unconverted("n \\ge0")$

    + $#unconverted("c \\gets0")$  ▷ a counter
    + *while* $#unconverted("n > 1")$ *do*
      + *if* $#unconverted("n")$ is even *then*
        + $#unconverted("n \\gets n/2")$
      + *else*
        + $#unconverted("n \\gets n - 1")$
      + *end if*
      + $#unconverted("c \\gets c + 1")$
    + *end while*
    + *return* $#unconverted("c")$
  ],
  caption: [Halving],
) <alg:half>

@alg:half in a program:

```python
def half(n):
    return n // 2  # `rounds` $down$
```

and `a_b{c}` inline.

```
  kept   as  \it is
```
