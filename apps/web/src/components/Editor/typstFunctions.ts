/** Typst 0.14's functions and their common named arguments, one function a line. */
const TABLE = `
align
array
assert message
bibliography title full style
block width height breakable fill stroke radius inset outset spacing above below clip sticky
box width height baseline fill stroke radius inset outset clip
calc
cbor
circle radius width height fill stroke inset outset
cite supplement form style
cmyk
colbreak weak
columns gutter
counter
csv delimiter row-type
curve fill fill-rule stroke
datetime year month day hour minute second
document title author description keywords date
ellipse width height fill stroke inset outset
emph
enum tight numbering start full reversed indent body-indent spacing number-align
eval mode scope
figure alt placement scope caption kind supplement numbering gap outlined
float
footnote numbering
grid columns rows gutter column-gutter row-gutter align fill stroke inset
h weak
heading level depth offset numbering supplement outlined bookmarked hanging-indent
here
hide
highlight fill stroke top-edge bottom-edge extent radius
image format width height alt page fit scaling
int
json
label
layout
line start end length angle stroke
linebreak justify
link
list tight marker indent body-indent spacing
locate
lorem
lower
luma
measure width height
metadata
move dx dy
numbering
outline title target depth indent
overline stroke offset extent evade background
pad left right top bottom x y rest
page paper width height flipped margin binding columns fill numbering supplement number-align header header-ascent footer footer-descent background foreground
pagebreak weak to
panic
par leading spacing justify linebreaks first-line-indent hanging-indent
parbreak
place scope float clearance dx dy
polygon fill fill-rule stroke
query
quote block quotes attribution
range step
raw block lang align syntaxes theme tab-size
read encoding
rect width height fill stroke radius inset outset
ref supplement form
regex
repeat gap justify
rgb
repr
rotate origin reflow
scale x y origin reflow
skew ax ay origin reflow
smallcaps all
smartquote double enabled alternative quotes
square size width height fill stroke radius inset outset
stack dir spacing
state
str
strike stroke offset extent background
strong delta
sub typographic baseline size
super typographic baseline size
table columns rows gutter column-gutter row-gutter align fill stroke inset
terms tight separator indent hanging-indent spacing
text font fallback style weight stretch size fill stroke tracking spacing baseline top-edge bottom-edge lang region dir hyphenate costs number-type number-width features
tiling size spacing relative
title
toml
type
underline stroke offset extent evade background
upper
v weak
xml
yaml
`;

export const TYPST_FUNCTIONS: ReadonlyMap<string, readonly string[]> = new Map(
  TABLE.trim().split("\n").map((line) => {
    const [name, ...args] = line.split(" ");
    return [name!, args];
  }),
);
