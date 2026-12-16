> Design reference from the 2026-12-16 build. Paths under `/private/tmp/...` (mocks, comps, screenshots) were working files and are not kept; the text is the source.

# Design specs: the eight "Personal" templates

Art direction for T-11…T-18. The technical rules are D-015 in `docs/superpowers/specs/2026-12-16-format-bar-themes-templates-decisions.md`; this file decides the look.
Implement each section as written. If something cannot be built as specified, report it; do not improvise.

## Conventions used in every section

- **Coordinates:** `(x, y)` from the page's top-left corner, x to the right, y down. Millimetres, except
  `slides`, which uses points. Pages have `margin: 0mm` and blocks are `place`d, unless a section says otherwise.
- **Text position:** a y for text is its **cap-top**, which is what `place(dy: y, text(..))` gives with Typst's
  default text edges. Where a section says **baseline**, set `top-edge: "baseline", bottom-edge: "baseline"`
  on that text and place it at that y.
- **Leading** means Typst's `par.leading`. **Tracking** means `text.tracking`. Caps are typed with `upper()`.
- **Rotation** angles are Typst `rotate` angles: positive is clockwise. A shape rotates about its own centre
  unless a section says otherwise. "A x B" is a size, width by height.
- **Colour names** in each palette are the keys of that template's `colours` dict.
- **Contrast:** the ratio after each text colour is measured against the background named with it.
  "Graphics only" colours must never be used for text.
- **₹ is set in Noto Sans, always.** Measured on the CLI fonts: Libertinus Serif has ₹ only in Regular (not
  Bold, Italic, Bold Italic) and New Computer Modern lacks it in Bold Italic. A missing ₹ falls back to a
  foreign font and fails `check_fonts`.
- **No template uses New Computer Modern.** It is the look of the 15 existing templates.
- **DejaVu Sans Mono:** regular and bold only, never italic.
- **Drawn stars** are 5-point polygons: outer radius r, inner radius 0.45 r (0.41 r in the certificate), first
  point straight up.
- **Reference comps** (rough sketches I rendered to test sizes; this text wins where they differ):
  `/private/tmp/claude-501/s/362332880261/scratchpad/design/comps/<slug>-p<n>.png` and `<slug>-thumb.png`.

---

## resume

**Concept:** a calm, confident CV for a designer: one deep-teal column, one coral disc, and nothing shouting.
Sample person: Ananya Rao, Product Designer, Bengaluru. `fonts: ["Noto Sans"]`.

**Palette**
- `paper` #FFFFFF: main column background.
- `teal` #0E4A47: sidebar fill; name and section headings on paper (10.1:1).
- `teal-mid` #1F6763: bar tracks and arcs on the sidebar. Graphics only.
- `coral` #F26B4E: disc, bar fills, timeline dots, corner disc, short bar. Graphics only.
- `coral-dark` #B83A24: role line and employer names on paper (5.7:1).
- `ink` #1D2B2A: body text on paper (14.7:1). `muted` #55676A: dates, institutions on paper (5.9:1).
- `cream` #F4EFE6: sidebar text on teal (8.8:1). `mint` #A9D3CD: sidebar headings and dots on teal (6.2:1).
- `line` #CFDAD8: rules and the timeline line.
- Initials are teal on coral (3.4:1), allowed only because they are 32 pt bold.

**Typography** (all Noto Sans)
- Name: 40 pt bold, teal, tracking -0.015em, one line.
- Role: 10.5 pt bold, caps, tracking 0.12em, coral-dark.
- Summary: 10 pt regular, ink, leading 0.62em, 4 lines.
- Main section headings: 10.5 pt bold, caps, tracking 0.1em, teal.
- Job title 11 pt bold ink; employer 9 pt bold coral-dark; dates 8.5 pt regular muted, right-aligned on the
  job-title line; bullets 9.5 pt regular ink, leading 0.62em.
- Education: degree 10.5 pt bold ink, dates as above, institution 9.5 pt regular muted.
- Project title 10.5 pt bold ink; description 9.5 pt regular ink, at most 3 lines.
- Sidebar headings: 8 pt bold, caps, tracking 0.14em, mint. Sidebar text: 9 pt regular cream, leading 0.62em.
- Initials: 32 pt bold, teal, tracking 0.02em, centred in the disc.

**Layout** (A4 portrait, exactly 1 page)
- Sidebar: x 0 to 68, full page height, teal. Its text column is x 10 to 58 (48 wide).
- Main column: x 80 to 196 (116 wide).
- Sidebar, top to bottom: initials disc; then from y = 66 the blocks Contact (email, phone, website, city: 4
  lines), Skills (6), Languages (4). 9 mm above each heading after the first, 3.5 mm below a heading.
  - Skill item: label, 1.5 mm, bar. 3.2 mm between items.
  - Language row: name left, five dots right, vertically centred. Row pitch 5.2 mm.
- Main, top to bottom: name at y = 19; role at y = 35.5; coral bar at y = 41.5; summary at y = 49; then
  Experience, Education, Projects. 11 mm above each section heading, 4.5 mm below it.
  - Experience: 3 jobs with 3, 3 and 2 bullets. Rail column x 80 to 88, text x 88 to 196. 6 mm between jobs.
    Title line, 1.6 mm, employer, 2.4 mm, bullets 1.8 mm apart.
  - Education: 2 entries, 4 mm apart.
  - Projects: 2 equal columns, 6 mm gutter.
- **Fit:** the last line of Projects must end between y = 245 and y = 275 (the comp ends at 255). If it does
  not, lengthen or shorten the sample copy. Never change a type size or a gap.

**Decoration**
1. Initials disc: coral circle, r 20, centre (34, 36). Behind it a ring: r 20, 1.2 pt mint stroke, no fill,
   centre (36, 38), so it peeks out at the bottom right.
2. Sidebar arcs: three circles centred on the bottom-left page corner (0, 297), radii 20, 32, 44, stroke 6 pt
   teal-mid, no fill, clipped to the sidebar. Only the quarter arcs show.
3. Corner disc: coral circle r 26 centred on the top-right page corner (210, 0). Teal dot r 3.5, centre
   (183.5, 27.5), just below-left of it.
4. Short bar under the role: coral, 20 x 2.2, radius 1.1, at x = 80.
5. Skill bars: track 48 x 2.2, radius 1.1, teal-mid; fill coral, same height and radius, width = level times 48.
   Sample levels 0.95, 0.85, 0.9, 0.8, 0.7, 0.55.
6. Language dots: five per row, r 1.35, 1.3 apart; filled mint up to the level, the rest 0.8 pt mint outline
   with no fill. Sample levels 5, 5, 4, 2.
7. Section heading rule: 0.8 pt `line`, from 3 mm after the heading text to x = 196, centred on the caps.
8. Timeline: dots r 1.6 centred at x = 81.6, level with the middle of each job title's x-height. First dot
   filled coral; the others paper fill with a 1.3 pt coral stroke. One 1 pt `line`-coloured vertical line from
   the first dot's centre to the last dot's centre, drawn under the dots.
9. Bullet markers: teal dots r 0.7, text indented 3.4 mm.
10. Projects: a 2 pt teal rule across the top of each column, then 3 mm, title, 2 mm, description.

**Thumbnail:** the teal column with the coral disc, the big teal name, and the stack of coral bars.

**Don'ts**
- No contact icons, no photo placeholder, no gradients, shadows or tinted cards in the main column.
- No coloured left borders on anything. No third accent colour.
- Coral is never used for text below 18 pt bold; use coral-dark.
- The timeline line must not run past the last dot. Do not justify text.

---

## certificate

**Concept:** an engraved school certificate, formal but warm: thick navy frame, fine gold linework, a banknote
rosette faintly behind the name, and a crimson-ribboned seal. `fonts: ["Libertinus Serif", "Noto Sans"]`.
Sample: Aravalli Public School, Jaipur; Ishaan Mehta; Inter-School Science Fair 2026.

**Palette**
- `paper` #FBF6EA: page background. `watermark` #F1E6CC: guilloche lines. Graphics only.
- `navy` #14213D: frame, heading, name, reason, signature names on paper (14.8:1).
- `gold` #C0902F: border lines, corner ornaments, rules, rosette. Graphics only (2.7:1).
- `gold-light` #E2B84B: seal star and seal ring, on navy. Graphics only.
- `gold-dark` #806010: "of Achievement" and the school line on paper (5.4:1).
- `muted` #4E5568: "This is presented to", date line, signatory roles on paper (6.9:1).
- `ribbon` #A32A1E and `ribbon-dark` #7E1F16: the two ribbon tails. Graphics only.

**Typography**
- School line: Noto Sans 8.5 pt bold, caps, tracking 0.3em, gold-dark.
- "CERTIFICATE": Libertinus Serif 48 pt bold, caps, tracking 0.14em, navy.
- "of Achievement": Libertinus Serif 22 pt italic, gold-dark.
- "This is presented to": Libertinus Serif 13 pt italic, muted.
- Recipient: Libertinus Serif 56 pt bold italic, navy, one line.
- Reason: Libertinus Serif 13.5 pt regular, navy, one line.
- Date and place: Noto Sans 9 pt regular, tracking 0.08em, muted. Format "12 December 2026 · Jaipur, Rajasthan".
- Signatory name: Libertinus Serif 11 pt bold, navy. Role: Noto Sans 7.5 pt regular, caps, tracking 0.12em, muted.
- Tracked centred lines: add the tracking amount as space before the first letter too, so they centre optically.

**Layout** (A4 landscape 297 x 210, exactly 1 page). Everything is centred on x = 148.5. All y are **baselines**.
- School line 30. "CERTIFICATE" 52. "of Achievement" 64. Divider at y = 70.5.
- "This is presented to" 84. Recipient 107. Gold rule under the name at y = 113. Reason 123. Date and place 132.
- Seal centre (148.5, 159).
- Signature lines at y = 172: left x 38 to 100, right x 197 to 259 (each 62 long), 0.8 pt navy.
  Name baseline 177.5 and role baseline 182, centred under each line.
- **Fit:** if the recipient's name is wider than 190 mm at 56 pt, scale that one line down to fit 190 mm.

**Decoration** (draw in this order)
1. Guilloche watermark: 18 ellipses, each 156 x 60, no fill, 0.6 pt `watermark` stroke, all centred on
   (148.5, 100), ellipse i (0…17) rotated by 10 i degrees.
2. Frame: rectangle inset 8 mm from the page edges, stroke 5 mm navy, no fill (the band covers 5.5 to 10.5 mm
   from each edge).
3. Double gold border: rectangle inset 13.5 mm with a 1.2 pt gold stroke; rectangle inset 15.5 mm with a 0.5 pt
   gold stroke.
4. Corner ornaments, at each of the four corners of the 15.5 mm rectangle:
   - three quarter-circle arcs centred on the corner, radii 9, 13 and 17 mm, strokes 1.2, 0.8 and 0.5 pt gold,
     curving into the page (clip full circles to a box that covers only the inside quadrant);
   - on top, a gold square 6.4 mm rotated 45 degrees, centred on the corner, with a navy square 2.8 mm rotated
     45 degrees in its middle.
5. Divider: 70 mm wide; two 0.8 pt gold lines with a gold square 2.4 mm rotated 45 degrees between them, 2 mm
   clear on each side of the square.
6. Rule under the name: 124 mm long, 0.8 pt gold.
7. Seal, at (148.5, 159):
   - ribbon tails first: each a polygon 13 wide and 26 long with a V notch 5 deep at the bottom end, its top edge
     6 mm below the seal centre, rotated about the seal centre. Left tail swings 16 degrees to the left in
     ribbon-dark; right tail 16 degrees to the right in ribbon, drawn second so it overlaps;
   - rosette: 16 gold circles r 4.2, centres on a ring of radius 12.8 around the seal centre, every 22.5 degrees;
   - gold disc r 14; navy disc r 11.5 with a 1 pt gold-light stroke;
   - gold-light star, outer r 7, inner r 2.9.

**Thumbnail:** the navy frame, "CERTIFICATE" in spaced capitals, the large italic name, the gold seal with its
red tails. The card shows this page whole and small, so these four must stay bold.

**Don'ts**
- No script or blackletter imitation, no letter-by-letter arcs of text around the seal.
- No gradient "metallic" gold, no drop shadows, no parchment texture beyond the watermark.
- Do not thin the navy frame or darken the watermark. No text inside the seal.
- Nothing may cross the gold borders; the ribbon tails end above y = 192.

---

## event-poster

**Concept:** a loud screen-print for a neighbourhood gig: a sun going down behind flat shapes, a title you can
read from across the street. `fonts: ["Noto Sans", "DejaVu Sans Mono"]`. Sample: "Sunset Sounds", Gulmohar Park
Amphitheatre, Pune.

**Palette**
- `paper` #FBF4E4: page background.
- `ink` #17132E: title line 1, body, band, stripes, quarter disc, ring; on paper 16.4:1, on yellow 12.4:1.
- `magenta` #E6007E: title line 2 on paper (4.1:1, used only at 124 pt bold); discs; bottom strip.
- `yellow` #FFD21F: sun and price roundel. Graphics only.
- `white` #FFFFFF: strip text on magenta (4.5:1, used at 20 pt bold).
- `muted` #5C5870: the three small labels on paper (6.2:1).

**Typography**
- Title: Noto Sans bold, caps, tracking -0.02em, two lines of one word each, both at the same size.
  Size = 124 pt, or smaller if needed so the wider line is 182 mm wide (measure it). Line 1 ink, line 2 magenta.
- Subtitle: Noto Sans 15 pt bold, ink, one line.
- Labels (WHEN, WHERE, LINE-UP): DejaVu Sans Mono 8 pt bold, caps, tracking 0.12em, muted.
- Big info lines: Noto Sans 19 pt bold, ink. Small info lines and the line-up: DejaVu Sans Mono 10.5 pt regular,
  ink, leading 0.6em.
- Strip text: Noto Sans 20 pt bold, white.
- Roundel: "TICKETS" Noto Sans 9 pt bold, tracking 0.08em, ink; price Noto Sans 24 pt bold, ink ("₹250").

**Layout** (A4 portrait, exactly 1 page; left and right text margins 14 mm)
- y 0 to 132: the composition. y 132 to 136: the horizon band.
- Title: line 1 at y = 141, x = 13; line 2 follows with 7 mm between line 1's baseline and line 2's cap-top
  (at 124 pt that puts line 2 at y = 179.2 and its baseline at 210.4).
- Subtitle at y = 222, x = 14.
- Info block: top y = 234, x 14 to 196, three columns in the ratio 1 : 1 : 1.25 with 6 mm gutters.
  - Column 1: label "WHEN", 2 mm, "Sat 23 Jan" (big), 1.5 mm, "5.30 pm to 9 pm" (small).
  - Column 2: label "WHERE", "Gulmohar Park" (big), "Amphitheatre, Pune" (small).
  - Column 3: label "LINE-UP", then three acts, one per line (small).
- Strip: y 271 to 297, full width. Its text at x = 14, vertically centred: "Book at sunsetsounds.example".

**Decoration** (draw in this order; all flat fills, no strokes unless stated)
1. Sun: yellow circle r 70, centre (128, 132), clipped at y = 132 so only the upper half shows.
2. Magenta disc: r 42, centre (46, 52). It stays whole: 4 mm clear of the left edge, 10 mm clear of the top.
3. Striped half-disc: circle r 36, centre (44, 132), upper half only. Fill it with `paper` first (it must cover
   the sun's edge), then ink diagonal stripes clipped to it: 45 degrees rising to the right, 3.5 mm stripe,
   3.5 mm gap, measured horizontally.
4. Ink quarter disc: circle r 46 centred on the top-right page corner (210, 0).
5. Small magenta disc: r 11, centre (161, 95), sitting on the sun.
6. Ring: circle r 17, centre (113, 39), 3.5 pt ink stroke, no fill.
7. Horizon band: ink rectangle, full width, y 132 to 136.
8. Bottom strip: magenta rectangle, full width, y 271 to 297.
9. Price roundel: yellow circle r 18, centre (174, 277), rotated -8 degrees with its two centred text lines,
   1 mm apart. It overlaps the strip's top edge and is drawn last.

**Thumbnail:** the two-line SUNSET / SOUNDS block fills the middle; above it the yellow half-sun and magenta
disc; below, the magenta strip with the yellow price roundel.

**Don'ts**
- No gradients, no transparency, no outlines on the filled shapes, no shadows.
- No extra shapes "to fill a gap"; the off-white space top-centre is deliberate.
- No drawn musical notes or instruments. No centred title; it is flush left.
- Do not set the title lines at different sizes. Do not put small text on magenta or yellow.
- Do not repeat the price in the strip; it lives in the roundel only.

---

## birthday-invitation

**Concept:** a sticker sheet come to life: three fat balloons, cut-out letters with white edges, and confetti
thrown from the corners. `fonts: ["Noto Sans", "Libertinus Serif"]`. Sample: Kabir turns six, Bandra West, Mumbai.

**Palette**
- Background: `gradient.linear` from `peach` #FFDCC4 (top) to `lilac` #DDCBF6 (bottom), angle 90deg.
- `grape` #43205F: all running text (10.1:1 on peach, 8.7:1 on lilac, 13.0:1 on white); strings; RSVP bar.
- `white` #FFFFFF: card fill, letter edges, age numeral on pink (4.0:1 at 76 pt bold), RSVP text on grape (13.0:1).
- Party colours (balloons and confetti; graphics only): `pink` #E63E6D, `teal` #12A39A, `yellow` #FFC62B,
  `blue` #3F6FE0, `orange` #FF8A3D.
- Letter colours (name only, 82 pt bold on their white edge): pink (4.0:1), blue (4.6:1), `teal-deep` #0E8F87
  (4.0:1), `orange-deep` #E8641A (3.4:1). Never yellow.
- `label` #A62A4C: WHEN / WHERE labels on white (6.9:1).

**Typography**
- "You're invited!": Libertinus Serif 28 pt bold italic, grape, rotated -3 degrees about its centre. Use ’.
- Name: Noto Sans 82 pt bold, caps, one letter at a time (see Decoration 4). If wider than 124 mm, scale down.
- "is turning six!": Noto Sans 16 pt bold, grape. The age is written as a word here and as a numeral on the balloon.
- Age numeral: Noto Sans 76 pt bold, white.
- Card labels: Noto Sans 7.5 pt bold, caps, tracking 0.14em, `label`. Card main lines: 13 pt bold grape.
  Card second lines: 10 pt regular grape.
- Theme line: Noto Sans 10.5 pt, grape; "Theme: Jungle safari." bold, the rest regular. One line, 124 mm at most.
- RSVP: Noto Sans 10 pt, white; "RSVP" bold, the rest regular.

**Layout** (A5 portrait 148 x 210, exactly 1 page; all text centred on x = 74)
- Balloons y 9 to 68. "You're invited!" at y = 87. Name at y = 99. "is turning six!" at y = 131.
- Card: x 16 to 132, top y = 143, inset 7 mm left/right and 5 mm top/bottom, two equal columns, 6 mm gutter
  (WHEN: "Sunday 17 January" / "4 pm to 7 pm"; WHERE: "14 Jacaranda Lane" / "Bandra West, Mumbai").
- Theme line at y = 175. RSVP bar: x 30 to 118, y 185 to 196, text centred in it.

**Decoration** (draw in this order)
1. Confetti, fixed seed. Start with `s = 20260`. For each candidate i = 0…139 draw six numbers in this order,
   each as "step the LCG, then `v = calc.quo(s, 65536)`":
   `x = calc.rem(v, 1000) / 1000 * 148mm`; `y = calc.rem(v, 1000) / 1000 * 210mm`; `shape = calc.rem(v, 3)`;
   `colour = calc.rem(v, 5)` (0…4 = pink, teal, yellow, blue, orange); `angle = calc.rem(v, 180) * 1deg`;
   `u = 1.6 + calc.rem(v, 100) / 100 * 2.2`.
   - Shapes: 0 = circle of diameter u mm; 1 = bar 1.5u by 0.55u mm, radius 0.3 mm; 2 = triangle, base 1.2u mm,
     height u mm. Flat fill, no stroke, box top-left at (x, y), rotated by the angle.
   - Skip a candidate if 18 < x < 130 and 84 < y < 200 (text zone). If 12 < x < 136 and 8 < y < 80 (balloon
     zone), keep it only when i is divisible by 3.
   - Check: at least 35 pieces show and none touches text. If one does, widen the text zone; keep the seed.
2. Strings: 0.9 pt grape cubic curves from the middle of each knot's base to the tie point T = (74, 87). From start
   (x0, y0): control 1 = (x0 + 0.10 (74 - x0), y0 + 0.55 (87 - y0)); control 2 = (74 - 0.35 (74 - x0),
   87 - 0.25 (87 - y0)).
3. Balloons. For width w, height h = 1.2 w, origin at the top-left of the body's box: start (0.5w, 0); cubic
   via (0.80w, 0), (w, 0.20h) to (w, 0.44h); cubic via (w, 0.72h), (0.66w, 0.93h) to (0.5w, h); mirror both for
   the left side; close. Flat fill.
   - Knot: triangle in the balloon's colour, apex at (0.5w, h - 0.4 mm), base 0.12w wide, 0.09w below the apex.
   - Highlight: white ellipse at 55 % opacity, 0.13w wide, 0.30w high, rotated 28 degrees, its box (before
     rotation) top-left at (0.20w, 0.13h).
   - Left: teal, w 30, centre x 30, top y 20. Right: yellow, w 32, centre x 119, top y 16. Centre (drawn last):
     pink, w 46, centre x 74, top y 9, with the age numeral centred in the upper 90 % of the body.
4. Name as sticker letters, in two passes so edges never cover a neighbour: first every letter in white with an
   8 pt white stroke and round joins; then every letter again with its colour fill and no stroke. Letter i is
   rotated about its own centre by the cycle -5, 4, -3, 5, -4 degrees and coloured by the cycle pink, blue,
   teal-deep, orange-deep. Normal letter spacing.
5. Card: white fill, radius 5 mm, 1.2 pt grape dashed stroke (3 pt dash, 3 pt gap).
6. RSVP bar: grape fill, radius 5.5 mm (fully round ends).

**Thumbnail:** the pink balloon with the white "6", the multicoloured sticker name under it, the white card.

**Don'ts**
- No outlines on balloons or confetti. No shadows, glows or blur. No second gradient.
- No bunting, cake, candles, stars or hearts; three balloons and confetti are the whole cast.
- Confetti never sits on text, the card or the RSVP bar. No yellow letters.
- Do not rotate anything other than the heading, the letters and the confetti.

---

## cafe-menu

**Concept:** a South Indian coffee house with a striped awning over the door: warm, a little old-fashioned,
easy to read at arm's length. `fonts: ["Libertinus Serif", "Noto Sans"]`. Sample: Kaapi Corner, Mylapore, Chennai.

**Palette**
- `cream` #FBF1DE: page background; text on brown (12.7:1) and on terracotta (4.8:1).
- `terracotta` #B34A30: awning stripes, stamp, section headings, tagline, leaders, rules; on cream 4.8:1.
- `butter` #F2D49B: the alternate awning stripes. Graphics only.
- `brown` #3E2418: café name, item names, prices on cream (12.7:1); awning rod; footer band.
- `muted` #6B4F42: descriptions on cream (6.6:1).
- `salmon` #F0B79F: footer labels on brown (8.2:1).
- `veg` #2E7D32 and `egg` #B26A00: the markers. Graphics only.

**Typography**
- Café name: Libertinus Serif 58 pt bold italic, brown.
- Tagline: Noto Sans 9 pt bold, caps, tracking 0.22em, terracotta.
- Section headings: Libertinus Serif 25 pt bold italic, terracotta.
- Item name: Libertinus Serif 13.5 pt bold, brown. Price: Noto Sans 11.5 pt bold, brown, "₹60" with no space.
- Description: Noto Sans 9 pt regular, muted, leading 0.55em, at most 2 lines.
- Stamp: Noto Sans bold, cream: "SINCE" and "CHENNAI" 6.5 pt, tracking 0.12em; "2014" 17 pt; leading 0.35em.
- Footer labels: Noto Sans 7.5 pt bold, caps, tracking 0.14em, salmon. Footer text: Noto Sans 9 pt regular, cream.

**Layout** (A4 portrait, 1 page with the sample content; a longer menu may run to 2)
- Awning y 0 to 31. Café name at y = 43, x = 16, flush left. Tagline at y = 65, x = 17.
- Menu: top y = 80, two columns x 16 to 99 and x 111 to 194 (83 wide, 12 gutter).
  Left: Coffee (5 items), Tea (4). Right: Bites (5), Desserts (4).
- Section heading, then a rule 2.5 mm under its baseline, then items. 9 mm above a heading that is not first
  in its column. 4.6 mm above every item.
- Item, line 1: marker, 1.8 mm, name, 1.8 mm, leader filling the space, 1.8 mm, price; all on one baseline.
  Line 2, 2 mm below: description, indented 5 mm (under the name), with 12 mm kept clear on the right.
  An item never breaks across columns or pages.
- Footer band y 272 to 297. Its text block: top y = 279, x 16 to 194, three columns (1fr, 1.1fr, auto), 8 mm
  gutters: OPEN + hours; FIND US + address; KEY + the two markers with "Vegetarian" and "Contains egg".
- On a second page: no awning; start the columns at y = 20; repeat the footer band.

**Decoration**
1. Awning: 15 vertical stripes, each 14 wide, from y = 0 to y = 24, alternating terracotta and butter, starting
   and ending with terracotta. Each stripe ends in a half-disc of its own colour: circle r 7 centred at the
   stripe's centre, y = 24 (so the scallops reach y = 31). On top, the rod: brown rectangle, full width,
   y 0 to 5.
2. Stamp: terracotta circle r 13, centre (178, 54), with its three centred text lines, all rotated 10 degrees.
   Around it a ring r 14.2, same centre, 1 pt terracotta stroke, dashed 2 pt on, 2 pt off, no fill.
3. Section rule: terracotta rectangle 20 mm x 1.8 pt, flush left.
4. Leaders: a dotted line, 1.1 pt terracotta, round caps, dash (0 pt, 3.4 pt), sitting 1.3 mm above the
   baseline. Draw it as a stroked line, not as typed full stops.
5. Markers: square 3.2 mm, radius 0.3 mm, 0.9 pt stroke, cream fill, with a centred dot r 0.85 mm; stroke and
   dot in `veg` (vegetarian) or `egg` (contains egg). The square's bottom sits 0.2 mm below the baseline.
   Sample: Masala Omelette Pav and three of the four desserts are egg; everything else is veg.

**Thumbnail:** the terracotta-and-butter awning across the top, the big italic café name, the round stamp,
then two tidy columns with terracotta headings, and the brown footer band.

**Don'ts**
- Never set ₹ or a price in Libertinus Serif. Never set small text in terracotta on butter or brown.
- No drawn cups, beans, steam or cutlery. No photos-style placeholders. No boxes or tints behind sections.
- Do not centre the café name; the stamp balances it on the right.
- No gradient or shadow on the awning. Do not let the stamp touch the name or the awning.
- Do not shrink type to fit more items; let the menu flow to a second page.

---

## newsletter

**Concept:** a residents' newsletter that looks like a small local paper printed by people who like their
garden: dark-green nameplate, serif headlines, section slugs on rules.
`fonts: ["Libertinus Serif", "Noto Sans"]`. Sample: The Peepal Post, Peepal Grove, Hyderabad, issue 24.

**Palette**
- `paper` #FFFDF7: page background. `ink` #1C2B22: body and headlines on paper (14.6:1).
- `forest` #123F2B: masthead, running head, Notices slug (white on it 11.9:1); pull-quote text on paper.
- `leaf` #2F7D3B: News slug (white on it 5.1:1), far hill, big leaf, initials disc.
- `leaf-dark` #27692F: notice titles on leaf-tint (5.8:1); tree crowns. `leaf-tint` #E8F3E4: Notices panel.
- `sky` #1B6CA8: Events slug, date chips, footer strip (white on it 5.6:1); masthead circle.
- `sky-dark` #17608F: "This month" title on sky-tint (5.9:1). `sky-tint` #E3F1F9: sidebar box.
- `sky-light` #BFE3F5: issue line on forest (8.8:1); the picture's sky.
- `marigold` #F2B134: Spotlight slug (forest text on it 6.3:1), sun, small leaf, quote rules. Never text on paper.
- `muted` #55655B: standfirst, captions, footer on paper (6.1:1) and on sky-tint (5.4:1). `line` #CCD8CF: rules.

**Typography**
- Masthead title: Libertinus Serif 52 pt bold, white, tracking -0.01em. Tagline: Noto Sans 10 pt regular, white.
- Issue line: Noto Sans 8.5 pt bold, caps, tracking 0.16em, sky-light ("ISSUE 24 · DECEMBER 2026").
- Lead headline: Libertinus Serif 27 pt bold, ink, leading 0.42em, at most 3 lines.
  Standfirst: Noto Sans 11 pt regular, muted, at most 3 lines.
- Other headlines: Libertinus Serif bold, ink: 19 pt (Events, Spotlight), 15 pt (second News story).
- Body: Noto Sans 9.3 pt regular, ink, leading 0.62em, paragraph spacing 0.85em, ragged right, no indent.
- Slug labels: Noto Sans 8 pt bold, caps, tracking 0.14em.
- Pull quote: Libertinus Serif 15 pt bold italic, forest, leading 0.5em, in “ ”.
  Attribution: Noto Sans 8 pt regular, muted.
- "This month": Libertinus Serif 15 pt bold, sky-dark. Notice titles: Libertinus Serif 12.5 pt bold, leaf-dark.
- Date chip: day Noto Sans 12 pt bold over month 5.5 pt bold, caps, tracking 0.1em; both white.
- Footer line: Noto Sans 7.5 pt regular, muted.

**Layout** (A4 portrait, exactly 2 pages with an explicit `pagebreak()`; page margins 15 mm left and right,
14 mm top, 20 mm bottom; content flows inside them)
- Page 1:
  - Masthead band, full bleed, y 0 to 62: issue line at y = 12, title at y = 20, tagline at y = 46, all at x = 15.
  - From y = 66: slug NEWS; then a row (1.15fr, 1fr), 7 mm gutter: headline, 3 mm, standfirst | the picture.
  - 4 mm; then a row (1fr, 1fr, 58 mm), 6 mm gutters: body, about 140 words | body, about 65 words, the pull
    quote, about 40 words | the "This month" box with 8 dated entries.
- Page 2:
  - Running head band, full bleed, y 0 to 13: "The Peepal Post" (Libertinus Serif 13 pt bold, white) at x = 15;
    the issue line (7.5 pt) right-aligned to x = 195; both centred vertically.
  - From y = 20: two columns (1fr, 1fr), 8 mm gutter. Left: slug EVENTS, headline, about 95 words, a 3-row
    timetable; slug NEWS, headline, about 70 words. Right: slug SPOTLIGHT, headline, profile row, about 175 words.
  - Slug NOTICES, full width; the Notices panel: 3 columns, 6 mm gutters, each a title and about 34 words.
  - 3 mm; footer strip.
- Both pages, in the bottom margin: a 0.6 pt `line` rule, then the footer line: newsletter name, association,
  city and email on the left; "Page 1 of 2" on the right.
- **Fit:** the last block on each page must end between y = 250 and y = 272. Tune word counts by up to 10 %.
  Never change a type size.

**Decoration**
1. Masthead shapes, clipped to the band, drawn before the text, in this order: sky circle r 34, centre
   (184, 16); a leaf-green leaf, length 52, centre (196.8, 45.1), tilted 35 degrees anticlockwise (right tip
   up); a marigold leaf, length 30, centre (152, 48.8), tilted 20 degrees clockwise. A leaf of length L is a
   lens: from (-0.5L, 0) a quadratic via (0, -0.62L) to (0.5L, 0), then a quadratic via (0, 0.62L) back; it is
   0.62L thick. The tagline must end left of x = 134.
2. Slug: a filled rectangle with no radius (inset 2.8 mm left/right, 1.4 mm top/bottom) holding the label, sitting
   on a 2 pt rule of the same colour that spans the full column. 6 mm above, 3 mm below. NEWS: leaf, white text.
   EVENTS: sky, white. SPOTLIGHT: marigold, forest text. NOTICES: forest, white.
3. The picture (stands in for the lead photo): height 50, radius 2, clipped, sky-light fill. With W its width,
   measured from its top-left: marigold sun r 8, centre (W - 14, 15); leaf ellipse 80 x 50, top-left (-20, 28);
   forest ellipse 90 x 50, top-left (30, 33); tree 1: forest trunk 1.2 x 16 at (16, 16), leaf-dark crown r 6,
   centre (16.6, 14); tree 2: trunk 1 x 12 at (34, 22), crown r 4.5, centre (34.5, 19.5).
4. Pull quote: 2 pt marigold rules above and below, column width; 2.5 mm padding inside, 4 mm outside.
5. "This month" box: sky-tint fill, radius 2, inset 4.5. Rows 3.6 mm apart: a sky chip 11 x 11, radius 1.5, day
   over month centred in it; 3 mm; event name (9 pt bold ink) over detail (8 pt muted).
6. Timetable rows: name (9.3 pt bold) left, time (8.5 pt muted) right, 1.8 mm padding, a 0.6 pt `line` rule under
   each. Notices panel: leaf-tint fill, radius 2, inset 5; text 8.8 pt ink.
7. Profile row: leaf disc r 11 with white initials (Noto Sans 17 pt bold); behind it a marigold disc r 11 offset
   (1.2, 1.2); 4 mm to its right: name (10.5 pt bold ink) over caption (8.5 pt muted).
8. Footer strip: sky fill, radius 2, inset 5 mm left/right, 3.6 mm top/bottom; left "Have a story, a photo or a
   recipe for the January issue?" (11 pt bold white); right the email and deadline (9.5 pt white).

**Thumbnail:** the dark-green nameplate with the white title, the blue circle and leaves at its right; the big
serif headline; the sky-and-hills picture; the pale blue box of date chips.

**Don'ts**
- No justified text, no drop caps. No grey "image placeholder" box. No gradients.
- Slugs are square-cornered labels on rules, not rounded pills. No slug above the sidebar box.
- No green or blue body text. No marigold text on paper.
- Do not add a third leaf, clouds or birds to the masthead or the picture.

---

## slides

**Concept:** a community group's annual review: big friendly type on warm paper, one indigo, one orange, and a
circle or two per slide, never more. `fonts: ["Noto Sans", "DejaVu Sans Mono"]`. Sample: Kochi Coastal Clean-up.
Units in this section are **points**; the page is 841.89 x 473.56 (W x H).

**Palette**
- `paper` #FAF7F2: background of slides 2, 3, 4. `ink` #1E1E3F: body text on paper (15.0:1).
- `indigo` #2A2A72: background of slides 1 and 6; titles on paper (11.8:1); bar, chart bars, small disc.
- `indigo-dark` #1B1B4D: all text on orange (6.1:1). `indigo-soft` #44446D: rings on indigo. Graphics only.
- `orange` #FF7A1A: background of slide 5; discs, bar cap, title rule, bullet markers, the highlighted chart bar;
  the dateline on indigo (4.8:1). Never text on paper.
- `orange-dark` #B84A06: agenda numerals on paper (4.9:1).
- `white` #FFFFFF on indigo (12.6:1). `lavender` #C9C9EE: secondary text on indigo (7.8:1).
- `muted` #5B5B78: captions, chart labels, slide numbers on paper (6.1:1). `line` #DDD9EC: agenda rules.

**Typography**
- Deck title (slide 1): Noto Sans 62 pt bold, white, tracking -0.015em, leading 0.3em, 2 lines, 480 wide at most.
- Dateline (slide 1) and label (slide 5): DejaVu Sans Mono 12 pt bold, caps, tracking 0.14em.
- Slide titles (2, 3, 4): Noto Sans 36 pt bold, indigo, one line.
- Body: Noto Sans 20 pt regular, ink, leading 0.6em. Bullets: 24 pt regular. Captions: 15 pt regular, muted.
- Agenda: numeral Noto Sans 34 pt bold orange-dark; item 22 pt bold ink; note 15 pt regular muted.
- Chart: value labels Noto Sans 15 pt bold ink; category labels DejaVu Sans Mono 11 pt muted.
- Big number: Noto Sans 190 pt bold, indigo-dark, tracking -0.03em. Its caption: 26 pt bold, indigo-dark.
- "Thank you": Noto Sans 76 pt bold, white. Lines under it: 22 pt regular, lavender.
- Presenter and contact lines: DejaVu Sans Mono 12 pt regular, white.
- Slide number: DejaVu Sans Mono 11 pt regular, "2 / 6".

**Layout** (paper "presentation-16-9", exactly 6 pages; text starts at x = 64 on every slide)
- Chrome on slides 2 to 6: a bar x 0 to 14, full height, whose top 96 pt is the cap colour; the slide number
  right-aligned to x = W - 36 with its baseline at y = H - 26, drawn above every shape.
  - Slides 2, 3, 4: bar indigo, cap orange, number muted (on slide 3 the number sits on the orange quarter
    disc, so it is indigo-dark there).
  - Slide 5: bar indigo, cap paper, number indigo-dark. Slide 6: bar orange, cap paper, number lavender.
- Slides 2, 3, 4: title at y = 52; under it an orange rule 56 x 6, 14 below the title's baseline.
- 1 Title (indigo): dateline at y = 64 in orange; title at y = 150; subtitle (20 pt lavender, 440 wide) at
  y = 330; presenter line at y = H - 60. No bar, no number.
- 2 Agenda: 4 rows from y = 150, 640 wide, row pitch 68: numeral in a 56-wide column, item over note beside it,
  a 1 pt `line` rule under each row.
- 3 Bullets: 3 bullets from y = 170, 520 wide, 20 between bullets; marker 30 left of the text.
- 4 Two columns: left, text 300 wide at y = 160 (a sentence with one bold phrase, then a caption 24 lower);
  right, the chart with its top-left at (430, 150).
- 5 Big number (orange): label at y = 60; number at x = 58, y = 110; caption at y = 350, 560 wide.
- 6 Thank you (indigo): "Thank you" at y = 150; two lines at y = 270, 480 wide; contact line at y = H - 60.

**Decoration**
1. Slide 1: orange disc r 210, centre (W - 90, H - 120); ring r 150, 14 pt indigo-soft stroke, centre
   (W - 270, 30); paper disc r 34, centre (W - 136, 94). All run off the page edges where they meet them.
2. Slide 3: orange disc r 150 centred on the bottom-right corner (W, H); indigo disc r 26, centre
   (W - 224, H - 224). Bullet markers: orange squares 12 x 12, radius 3, centred on the first line's x-height.
3. Slide 4 chart: plot height 220. Four bars 62 wide, 28 apart, the first starting 10 right of the chart's left
   edge; height = 218 times value / largest value; top corners radius 6; indigo, the tallest bar orange.
   Baseline: 1.5 pt ink line, 352 long, at y = 370. Value labels centred 8 above each bar; category labels
   centred 10 below the line.
   Sample: Jan–Mar 780, Apr–Jun 1040, Jul–Sep 1980, Oct–Dec 1020.
4. Slide 6: orange disc r 210, centre (W - 50, 60); ring r 150, 14 pt indigo-soft stroke, centre
   (W - 370, H + 40).
5. Slides 2, 4 and 5 have no shapes beyond the chrome, the title rule and the chart.

**Thumbnail:** slide 1: indigo field, the big white two-line title on the left, the orange disc rising from the
bottom right. The card shows it whole and small.

**Don'ts**
- No gradients, no shadows, no cards or boxes around content, no icons.
- No kicker line above slide titles. No zero-padded numbers ("01"); write 1, 2, 3, 4.
- No gridlines, y-axis, legend or 3D on the chart. No white or orange text on paper; no white text on orange.
- No extra circles. No footer text other than the slide number. No logo placeholder.

---

## kids-worksheet

**Concept:** a cheerful worksheet a six-year-old wants to scribble on: chunky navy outlines, soft tints of red,
blue, yellow and green, lots of white left to colour in. `fonts: ["Noto Sans"]`.

**Palette**
- `paper` #FFFFFF: page background (it will be printed and drawn on).
- `ink` #22305A: all text and every outline; on paper 12.8:1, on the tints at least 9.8:1, on yellow 8.3:1.
- `muted` #5A6485: instructions on paper (5.8:1) and on green-tint (4.8:1).
- `red` #E23D3D, `blue` #2F6FDE, `green` #1F8A45: badges and small shapes. The white numerals on them (4.2:1,
  4.7:1, 4.4:1) are 18 pt bold. Never used for text.
- `yellow` #FFC928: title banner fill.
- `red-tint` #FFD9D2, `blue-tint` #D6E6FF, `yellow-tint` #FFEFAE, `green-tint` #D5F0DC: cards and shape fills.
- **Outline** means a 2.2 pt ink stroke with round joins. Every "outlined" shape below has exactly this.

**Typography** (all Noto Sans)
- Title "Maths fun!": 58 pt bold, ink, tracking -0.01em. Subtitle: 11 pt bold, ink.
- "Name", "Date": 14 pt bold, ink. Key words ("red", "blue"): 11 pt bold, ink. Page note: 11 pt bold, muted.
- Section titles: 19 pt bold, ink. Instructions: 12 pt regular, muted, on the same line as the title.
- Badge numerals: 18 pt bold, white.
- Sums: 30 pt bold, ink, written "3 + 4 =" with a fixed 4 mm gap each side of the operator and before "=".
  Use − (U+2212) for minus.

**Layout** (A4 portrait, exactly 2 pages with an explicit `pagebreak()`; margins 14 mm all round; content
width 182)
- Page 1, top to bottom:
  - Banner, 38.5 high including its shadow; 6 mm gap.
  - Name and Date row: columns 1.6fr and 1fr, 8 mm gutter; in each, the word, 3 mm, then a dotted line on the
    baseline to the end of the column; 8 mm gap.
  - Section 1 header: badge 1 (red), "Add and take away", "Write the answer in the box."; 4 mm gap.
  - Sums: 10 cards in 2 columns, 7 mm gutter, 6 mm row gap, each card 87.5 x 30. Reading order:
    3 + 4, 9 − 2, 5 + 5, 8 − 3, 6 + 7, 12 − 4, 8 + 9, 15 − 6, 7 + 6, 20 − 8 (additions on the left).
  - Page note centred at y = 279: "Turn over for counting and colouring!".
- Page 2, top to bottom:
  - Section 2 header: badge 2 (blue), "Count and write", "How many are there?"; 4 mm gap.
  - Three count cards, 5 mm gutters, each 78 high; 10 mm gap.
  - Section 3 header: badge 3 (green), "Colour the shapes", "Colour the circles red and the squares blue.";
    4 mm gap.
  - Shapes panel, 66 high; 10 mm gap. Stars panel, 50 high.

**Decoration**
1. Banner: yellow rectangle 179.5 x 36, radius 8, outlined; behind it the same rectangle in blue with no
   outline, offset (2.5, 2.5): a hard shadow. Title at (10, 5.5) and subtitle at (11, 26.5) from the banner's
   top-left. On its right, centres measured from the banner's top-left: a white outlined star r 13, rotated
   12 degrees, centre (151, 17); a red outlined disc r 5, centre (129, 25); a green-tint outlined triangle
   12 wide and 10 high, rotated 20 degrees, centre (170, 27).
2. Dotted lines: 1.6 pt ink, round caps, dash (0 pt, 5 pt).
3. Badges: circle r 5.2, colour fill, outlined, numeral centred; 3.5 mm before the section title.
4. Sum cards: radius 6, tint fill, no outline, inset 6 mm left and right; the sum flush left, the answer box
   flush right, both centred vertically. Tints in reading order: red, blue, green, red, yellow, green, blue,
   yellow, red, blue. Answer box: 24 x 18, radius 4, white fill, outlined, at least 4 mm from the "=".
5. Count cards: white fill, outlined, radius 6, inset 4. Shapes in a 3-column grid from the top-left, 3 mm row
   gap, each outlined: card 1, seven circles r 5, red-tint; card 2, five triangles 11 wide and 10 high,
   yellow-tint; card 3, nine squares 10 x 10, radius 1.5, blue-tint. An answer box 22 x 16 (radius 4, white,
   outlined) in the bottom-right corner of each card.
6. Shapes panel: green-tint fill, radius 6, no outline, inset 6. Top-left, a key: a red disc r 2.5, 2 mm, "red",
   6 mm, a blue square 5 x 5, 2 mm, "blue" (key shapes have no outline). Below it one row of six white
   outlined shapes, evenly spaced and centred: circle r 11; square 20 x 20, radius 2; triangle 22 wide and
   20 high; square; circle; star r 11.
7. Stars panel: white fill, radius 6, inset 6, outlined but dashed (6 pt on, 5 pt off). Left: "How did you do?"
   (19 pt bold) over "Colour one star for every part you finished, and two more for trying hard." (12 pt muted).
   Right: five white outlined stars r 10, 3 mm apart, rotated -8, 6, -4, 8, -6 degrees.

**Thumbnail:** page 1: the yellow banner with "Maths fun!" and its blue shadow, then two columns of tinted cards
with big sums and white answer boxes.

**Don'ts**
- No pure black; outlines and text are ink. No line thinner than 1.6 pt.
- No gradients, no soft shadows; the only shadow is the banner's hard blue offset.
- Do not pre-colour the panel shapes or the stars. Answer boxes stay white and empty.
- No faces, animals or mascots. No coloured text. No sharp-cornered boxes.
- Do not squeeze everything onto one page; the size is the point.

---

## D-015 rules that limit these designs

1. **Four families, regular and bold only.** There is no rounded, script, condensed or light face. The party and
   worksheet designs fake playfulness with drawn tricks (sticker letters, rotation); the certificate has no
   script hand; the poster cannot use a condensed display face, so its title is two short words by necessity.
2. **₹ coverage is patchy in the allowed fonts.** Libertinus Serif has it only in Regular and New Computer
   Modern lacks it in Bold Italic (measured with Typst 0.15.1's fonts). D-015 does not say so; a serif price
   silently pulls in a foreign font and fails `check_fonts`. Worth adding "₹ in Noto Sans only" to the rule.
3. **No icon glyphs, emoji or images.** Contact icons, music notes, a coffee cup and a real photo slot are all
   out. I left them out rather than draw weak imitations; the newsletter's "photo" is a drawn landscape.
4. **The character ranges exclude Indian scripts.** An Indian-flavoured poster, menu or invitation would
   naturally carry a line in Devanagari, Tamil or Kannada. The flavour has to come from names and places alone.
5. **Same output on Typst 0.14.2, 0.15.1 and the browser.** The invitation's sticker letters need `text(stroke:)`
   and the balloons and leaves need `curve`; I only verified them on 0.15.1. If stroke on text misbehaves on
   0.14.2 or in the browser, the fallback is a white disc (diameter 1.15 times the cap height) behind each letter.
6. **Thumbnails at 50 ppi, landscape pages shown whole in a portrait card.** The certificate and the title slide
   are seen at roughly half the size of the portrait templates, so fine linework (guilloche, small labels) is
   invisible there and the designs lean on a thick frame and one big shape instead.
7. **Exactly `template.json` and `main.typ`, no shared library.** The LCG, the star polygon and the clipped-circle
   helpers are repeated in each file. Fine for eight templates, but they will drift.
