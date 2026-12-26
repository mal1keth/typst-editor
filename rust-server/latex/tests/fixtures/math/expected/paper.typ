#import "template.typ": *

#show: paper.with(
  title: [Formulas],
  authors: (
    (name: [C. Example], email: "c@example.org"),
  ),
  affiliations: (
    (text: [Department of Tests, Nowhere]),
  ),
  margin: (left: 1.76in, right: 1.76in, top: 1.46in, bottom: 1.46in),
)

= Inline

Let $x_1, dots.h, x_n in RR^n$ with $norm(x) <= 1$, $alpha -> infinity$, $f colon A -> B$,
$a\/b$, $x'' + y^ast.op$, $hat(theta)$, $overline(A B)$, $root(3, x + 1)$, $bold(v)^top$,
$cal(O)(n log n)$, ${a divides b}$, $P(A|B)$, $n!$, and $1/2$.
Here $a b c$ is a product and $"abc"$ a word. If $x > 0$, $2x$ is $"more than "x" itself"$.

= Display

Unnumbered:
$ integral_0^infinity e^(- x^2) thin d x = frac(sqrt(pi), 2), wide sum_(i = 1)^n i = binom(n + 1, 2). $
$ frac(partial u, partial t) = Delta u + tr (A) quad "in" Omega. $ <eq:one>
$ E = m c^2 $ <eq-1>
$ a &= b + c $ <eq:two>
$
  &= d \
  e &= f
$ <eq:three>
$
  x &= cases(1 &"if" y > 0\,, 0 &"otherwise") \
  M &= mat(1, 2; 3, 4) + mat(delim: "[", a; b)
$
$
  g(x) &= 1 + x \
  &quad + x^2
$ <eq:split>
#tagged[$star.op$][$ hat(w) = argmin_w underbrace(ell (w), "loss") + lambda abs(w)_1 $ <eq:star>]
$
  a + b + c \
  + d + e
$ <eq-2>
By @eq:one, @eq:two, Eq.~@eq:three, equation @eq:split and~@eq:star,
$
  a = 1 \
  b = 2
$
which is all.
$ lim_(n -> infinity) (1 + 1/n)^n = e $
