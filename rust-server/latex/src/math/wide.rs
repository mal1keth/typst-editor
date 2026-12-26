//! Lets a long list in a formula run on over the next line.
//!
//! Typst breaks a formula in the text after `=` and `+`, but not in brackets. With brackets wider than
//! the column it doesn't break the whole paragraph.

struct Bracket {
    from: usize,
    to: usize,
    around: Option<usize>,
    /// It holds a script or the arguments of a call, in code or in the formula.
    bound: bool,
    code: bool,
}

/// `m` with brackets wider than `room` escaped, so that Typst breaks what is in them, and with the formula
/// cut after the commas there: `$(a, b)$` becomes `$\(a,$ $b\)$`. `shown` gives the letters that a name of the
/// author's shows. Widths are in em, and a guess.
pub fn breakable(m: &str, room: f64, shown: impl Fn(&str) -> Option<usize>) -> String {
    let mut width = vec![0.0; m.len() + 1];
    let mut brackets: Vec<Bracket> = Vec::new();
    let mut commas: Vec<(usize, Option<usize>)> = Vec::new();
    let mut inside: Option<usize> = None;
    // What was last read takes a bracket that follows as its own, and is code.
    let (mut bound, mut code) = (false, false);
    let mut total = 0.0;
    let mut at = 0;
    while let Some(c) = m[at..].chars().next() {
        let rest = &m[at..];
        let is_name = |c: char| c.is_alphanumeric() || c == '.';
        let mut len = c.len_utf8();
        let mut wide = 0.0;
        let (was_bound, was_code) = (std::mem::take(&mut bound), std::mem::take(&mut code));
        match c {
            '"' => {
                let end = rest[1..].char_indices().scan(false, |escaped, (i, c)| {
                    let ends = c == '"' && !*escaped;
                    *escaped = c == '\\' && !*escaped;
                    Some((i, ends))
                });
                len = end.into_iter().find(|e| e.1).map_or(rest.len(), |e| e.0 + 2);
                wide = 0.5 * rest[..len].chars().count() as f64;
            }
            '\\' => {
                len += rest[1..].chars().next().map_or(0, char::len_utf8);
                wide = 0.4;
            }
            // Held text.
            '\u{e000}' => {
                len = rest.find('\u{e001}').map_or(rest.len(), |i| i + '\u{e001}'.len_utf8());
                wide = 2.0;
            }
            '#' => (bound, code) = (true, true),
            '_' | '^' => bound = true,
            '(' | '[' | '{' | '⟨' => {
                brackets.push(Bracket { from: at, to: 0, around: inside, bound: was_bound, code: was_code });
                inside = Some(brackets.len() - 1);
                wide = 0.4;
            }
            ')' | ']' | '}' | '⟩' => {
                if let Some(i) = inside {
                    brackets[i].to = at;
                    inside = brackets[i].around;
                    // `#text(..)[..]`
                    (bound, code) = (brackets[i].code, brackets[i].code);
                }
                wide = 0.4;
            }
            ',' => {
                commas.push((at, inside));
                wide = 0.45;
            }
            c if is_name(c) => {
                len = rest.find(|c| !is_name(c)).unwrap_or(rest.len());
                let name = &rest[..len];
                let letters = name.chars().count();
                code = was_code;
                bound = code || letters > 1 && name.starts_with(char::is_alphabetic);
                wide = match shown(name) {
                    _ if bound && rest[len..].starts_with(['(', '[']) => 0.0,
                    Some(letters) => 0.5 * letters as f64,
                    None if letters == 1 || name.starts_with(|c: char| c.is_ascii_digit()) => 0.5 * letters as f64,
                    None => 0.8,
                };
            }
            ' ' => {}
            '\'' | '!' | '/' | '|' | ':' | ';' => wide = 0.4,
            _ => wide = 1.2,
        }
        at += len;
        total += wide;
        width[at] = total;
    }
    if total < room {
        return m.to_owned();
    }
    let mut opened = vec![false; brackets.len()];
    let mut signs: Vec<usize> = Vec::new();
    for (i, b) in brackets.iter().enumerate() {
        let outer = b.around.is_none_or(|a| opened[a]);
        opened[i] = !b.bound && b.to > 0 && outer && width[b.to] - width[b.from] >= room;
        if opened[i] {
            signs.extend([b.from, b.to]);
        }
    }
    // A list without brackets.
    let bare = commas.iter().filter(|c| c.1.is_none()).count() >= 3;
    let mut cuts: Vec<(usize, &str)> = signs.into_iter().map(|at| (at, "\\")).collect();
    let cut = commas.iter().filter(|c| c.1.map_or(bare, |b| opened[b]) && m[c.0..].starts_with(", "));
    cuts.extend(cut.map(|c| (c.0 + 1, "$ $")));
    cuts.sort_unstable();
    let mut out = String::with_capacity(m.len() + 4 * cuts.len());
    let mut done = 0;
    for (at, what) in cuts {
        out.push_str(&m[done..at]);
        out.push_str(what);
        // The space after a comma is between the formulas now.
        done = at + usize::from(what != "\\");
    }
    out + &m[done..]
}
