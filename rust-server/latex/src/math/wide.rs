//! Lets a long list in a formula run on over the next line.
//!
//! Typst breaks a formula in the text after `=` and `+`, but not in brackets. With brackets wider than
//! the column it doesn't break the whole paragraph.

use std::collections::BTreeMap;

const PAIRS: [(char, char); 10] =
    [('(', ')'), ('[', ']'), ('{', '}'), ('⟨', '⟩'), ('⌊', '⌋'), ('⌈', '⌉'), ('⟦', '⟧'), ('⌜', '⌝'), ('⦅', '⦆'), ('⟪', '⟫')];

/// Calls that leave a letter about as high as it is.
const LOW: &[&str] = &[
    "bb",
    "bold",
    "cal",
    "frak",
    "italic",
    "mono",
    "op",
    "sans",
    "scr",
    "upright",
    "acute",
    "arrow",
    "breve",
    "caron",
    "circle",
    "dot",
    "dot.double",
    "grave",
    "hat",
    "macron",
    "overline",
    "tilde",
    "underline",
];

#[derive(Default)]
struct Bracket {
    from: usize,
    to: usize,
    around: Option<usize>,
    /// It holds a script or the arguments of a call.
    bound: bool,
    commas: Vec<usize>,
    /// What was last read in it has an index.
    index: bool,
    /// Typst makes it much higher, for `x_i^2` or `x_(i_1)` in it.
    grows: bool,
    /// There are such brackets in it, which would stand out from it once it is escaped.
    uneven: bool,
}

/// `m` cut after the commas of a list that is wide for its `column`, with the brackets around it escaped:
/// `$(a, b, c, d)$` becomes `$\(a,$ $b,$ $c,$ $d\)$`. `operators` are the author's, as `math.op("Tr")`.
/// Widths are in em, and a guess.
pub fn breakable(m: &str, column: f64, operators: &BTreeMap<String, String>) -> String {
    let mut out = String::with_capacity(m.len());
    let mut done = 0;
    for (at, what) in cuts(m, column, operators).unwrap_or_default() {
        out.push_str(&m[done..at]);
        out.push_str(what);
        // The space after a comma is between the formulas now.
        done = at + usize::from(what != "\\");
    }
    out + &m[done..]
}

/// Where to cut, and what to put there. None when the formula has anything in it but a line of letters,
/// signs and pairs of brackets: an escaped bracket doesn't grow with what is in it, and has no partner.
fn cuts(m: &str, column: f64, operators: &BTreeMap<String, String>) -> Option<Vec<(usize, &'static str)>> {
    let mut width = vec![0.0; m.len() + 1];
    let mut brackets: Vec<Bracket> = Vec::new();
    // Commas in no brackets.
    let mut bare: Vec<usize> = Vec::new();
    let mut inside: Option<usize> = None;
    // Whether what was last read takes a bracket that follows as its own.
    let mut bound = false;
    let mut total = 0.0;
    let mut at = 0;
    while let Some(c) = m[at..].chars().next() {
        let rest = &m[at..];
        let is_name = |c: char| c.is_alphanumeric() || c == '.';
        let mut len = c.len_utf8();
        let was_bound = std::mem::take(&mut bound);
        total += match c {
            '"' => {
                let mut escaped = false;
                len = 2 + rest[1..].find(|c| {
                    let ends = c == '"' && !escaped;
                    escaped = c == '\\' && !escaped;
                    ends
                })?;
                0.5 * rest[..len].chars().count() as f64
            }
            // The others are brackets with no partner, roots and the end of a line.
            '\\' if rest[1..].starts_with(|c: char| c.is_ascii_punctuation() && !"()[]{}".contains(c)) => {
                len = 2;
                0.4
            }
            // Code, held text, a fraction, columns.
            '\\' | '#' | '\u{e000}' | '/' | '&' => return None,
            '_' | '^' => {
                bound = true;
                if let Some(i) = inside {
                    let b = &mut brackets[i];
                    b.grows |= b.bound || b.index && c == '^';
                    b.index = c == '_';
                }
                0.0
            }
            c if PAIRS.iter().any(|p| p.0 == c) => {
                brackets.push(Bracket { from: at, around: inside, bound: was_bound, ..Bracket::default() });
                inside = Some(brackets.len() - 1);
                0.4
            }
            c if PAIRS.iter().any(|p| p.1 == c) => {
                let b = &mut brackets[inside?];
                if !PAIRS.contains(&(m[b.from..].chars().next()?, c)) {
                    return None;
                }
                b.to = at;
                inside = b.around;
                let (grows, uneven) = (b.grows, b.uneven || b.grows && !b.bound);
                if let Some(i) = inside {
                    brackets[i].grows |= grows;
                    brackets[i].uneven |= uneven;
                }
                0.4
            }
            ',' => {
                // A line shouldn't start with a wide space.
                if rest.starts_with(", ") && !rest.starts_with(", quad") && !rest.starts_with(", wide") {
                    inside.map_or(&mut bare, |i| &mut brackets[i].commas).push(at);
                }
                0.45
            }
            c if is_name(c) => {
                len = rest.find(|c| !is_name(c)).unwrap_or(rest.len());
                let name = &rest[..len];
                let letters = name.chars().count();
                bound = letters > 1 && name.starts_with(char::is_alphabetic) && rest[len..].starts_with('(');
                let big = ["sum", "product", "integral"].contains(&name.split('.').next()?) || name.ends_with(".big");
                if big || bound && !LOW.contains(&name) {
                    return None;
                }
                match operators.get(name) {
                    _ if bound => 0.0,
                    // One that is a formula can be high.
                    Some(o) => 0.5 * o.strip_prefix("math.op(\"")?.split('"').next()?.chars().count() as f64,
                    None if letters == 1 || name.starts_with(|c: char| c.is_ascii_digit()) => 0.5 * letters as f64,
                    None => 0.8,
                }
            }
            ' ' => {
                if let Some(i) = inside {
                    brackets[i].index = false;
                }
                0.0
            }
            '\'' | '!' | '|' | ':' | ';' => 0.4,
            _ => 1.2,
        };
        at += len;
        width[at] = total;
    }
    if inside.is_some() || total < 0.7 * column {
        return None;
    }
    let mut cut = vec![false; brackets.len()];
    let mut out: Vec<(usize, &str)> = Vec::new();
    for (i, b) in brackets.iter().enumerate() {
        // A list or a box has less room than its column.
        let wide = width[b.to] - width[b.from] >= 0.7 * column;
        cut[i] = wide && !b.bound && !b.uneven && b.commas.len() >= 3 && b.around.is_none_or(|a| cut[a]);
        if cut[i] {
            out.extend([(b.from, "\\"), (b.to, "\\")]);
            out.extend(b.commas.iter().map(|c| (c + 1, "$ $")));
        }
    }
    if bare.len() >= 3 {
        out.extend(bare.iter().map(|c| (c + 1, "$ $")));
    }
    out.sort_unstable();
    Some(out)
}
