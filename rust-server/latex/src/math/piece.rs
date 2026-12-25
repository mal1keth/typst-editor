//! What a formula is made of while it is read, and how the pieces are written next to each other
//! so that Typst reads the same formula.

use crate::token::Pos;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum K {
    /// A letter or a name.
    Id,
    Num,
    /// Quoted text.
    Str,
    /// A function call or a bracketed group.
    Call,
    /// `a/b`; `alt` is the same as a call.
    Frac,
    Rel,
    Large,
    Open,
    Close,
    Bar,
    Punct,
    /// Follows the piece before it with no space (`!`, `/`).
    Tight,
    Space,
    /// `#...`
    Hash,
    /// Nothing, as a base for scripts.
    Empty,
    /// Rows of an `aligned`, in `inner`.
    Rows,
    Align,
    Break,
    HLine,
    Label,
    NoNumber,
    Tag,
    /// Text between the lines of an `align` (`\intertext`).
    Between,
}

#[derive(Debug, Clone)]
pub struct Piece {
    pub s: String,
    pub k: K,
    pub sub: Option<String>,
    pub sup: Option<String>,
    pub primes: usize,
    pub alt: String,
    pub inner: Vec<Piece>,
    pub pos: Pos,
}

impl Piece {
    pub fn new(k: K, s: impl Into<String>) -> Piece {
        Piece { s: s.into(), k, sub: None, sup: None, primes: 0, alt: String::new(), inner: Vec::new(), pos: Pos::NONE }
    }
    pub(super) fn plain(&self) -> bool {
        self.sub.is_none() && self.sup.is_none() && self.primes == 0
    }
    /// Whether it is Typst code, such as `#h(1em)`.
    fn code(&self) -> bool {
        self.k == K::Hash || self.s.starts_with('#')
    }
    pub(super) fn mark(&self) -> bool {
        matches!(self.k, K::Label | K::NoNumber | K::Tag | K::HLine)
    }
}

/// Stands for held content number `i` until the writer fills it in.
pub fn held(i: usize) -> String {
    format!("\u{e000}{i}\u{e001}")
}

pub(super) fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

pub(super) fn is_word(s: &str) -> bool {
    s.chars().next_back().is_some_and(|c| c.is_alphanumeric())
}

/// Puts pieces together. `args`: inside a call, where `,` and `;` separate arguments.
pub fn join<'a>(ps: impl IntoIterator<Item = &'a Piece>, args: bool) -> String {
    let ps: Vec<&Piece> = ps.into_iter().filter(|p| !p.mark() && !(p.k == K::Empty && p.plain())).collect();
    // Brackets that have no partner on this row are escaped, or Typst would look for one.
    let mut lone = vec![false; ps.len()];
    let mut depth_at = vec![0usize; ps.len()];
    let mut open: Vec<usize> = Vec::new();
    for (i, p) in ps.iter().enumerate() {
        depth_at[i] = open.len();
        match p.k {
            K::Open => open.push(i),
            K::Close => match open.pop() {
                Some(_) => depth_at[i] = open.len(),
                None => lone[i] = true,
            },
            K::Align | K::Break => {
                for j in open.drain(..) {
                    lone[j] = true;
                }
            }
            _ => {}
        }
    }
    for j in open {
        lone[j] = true;
    }
    let mut depth = 0usize;
    let mut s = String::new();
    let mut prev: Option<&Piece> = None;
    for (i, p) in ps.iter().enumerate() {
        let next = ps.get(i + 1);
        let mut text = p.s.clone();
        match p.k {
            K::Open | K::Close if lone[i] => text = format!("\\{text}"),
            K::Open => depth += 1,
            K::Close => depth = depth.saturating_sub(1),
            K::Punct if args && depth == 0 && matches!(text.as_str(), "," | ";") => text = format!("\\{text}"),
            K::Frac
                if !p.plain()
                    || next.is_some_and(|n| matches!(n.k, K::Open | K::Tight | K::Call | K::Str | K::Frac))
                    || prev.is_some_and(|n| n.k == K::Tight) =>
            {
                text = p.alt.clone();
            }
            // Typst ends code at a `;`.
            K::Punct if text == ";" && prev.is_some_and(Piece::code) => text = "\\;".into(),
            K::Rows => text = rows_call(&p.inner, args),
            K::Between => text = held(p.s.parse().unwrap_or(0)),
            K::Empty => text = "\"\"".into(),
            _ => {}
        }
        for _ in 0..p.primes {
            text.push('\'');
        }
        if let Some(b) = &p.sub {
            text.push('_');
            text.push_str(b);
        }
        if let Some(b) = &p.sup {
            text.push('^');
            text.push_str(b);
        }
        if let Some(q) = prev {
            let last = s.chars().next_back().unwrap_or(' ');
            let first = text.chars().next().unwrap_or(' ');
            // Two bars are the sign `||`.
            let double = q.k == K::Bar && p.k == K::Bar && q.plain() && last == '|' && first == '|';
            let space = match (q.k, p.k) {
                _ if double => false,
                _ if last == ' ' || last == '\n' => false,
                (K::Align, _) => p.k == K::Align,
                (_, K::Punct) => q.k == K::Rel,
                (K::Open, _) => q.primes > 0 || q.sub.is_some(),
                (_, K::Tight) | (K::Tight, _) if last != '!' => false,
                (_, K::Close) => false,
                // `f(x)`: a single letter can't be mistaken for a function call.
                (_, K::Open) | (_, K::Call) if first == '(' || first == '\\' || p.k == K::Open => {
                    let tail: String = s.chars().rev().take_while(|c| c.is_alphanumeric() || *c == '.').collect();
                    let word = tail.chars().count() > 1 && !tail.chars().all(|c| c.is_ascii_digit() || c == '.');
                    // `x_t(u)` would put `(u)` in the subscript.
                    let script = (q.sub.is_some() || q.sup.is_some()) && last.is_alphanumeric();
                    word || script
                        || matches!(q.k, K::Rel | K::Large | K::Punct | K::Space | K::Bar | K::Hash)
                        || last == '"' && !(q.k == K::Str && q.plain())
                }
                // Typst shows the spaces around quoted text.
                (K::Str, K::Id | K::Num | K::Str | K::Call | K::Frac) | (K::Id | K::Num | K::Call | K::Frac, K::Str)
                    if q.plain() && !p.code() =>
                {
                    false
                }
                (K::Num, K::Id) if q.plain() => p.s.chars().count() > 1,
                (K::Bar, _) | (_, K::Bar) => q.k == K::Rel || p.k == K::Rel || q.k == K::Punct || (last == '|' && first == '|'),
                _ => true,
            };
            if space
                || (is_word(&s) && first.is_alphanumeric() && !(q.k == K::Num && p.k == K::Id))
                || (last == '|' && !double && matches!(first, '|' | '-' | ']'))
                || (last == '[' && first == '|')
            {
                s.push(' ');
            }
        }
        // Inside a call `name:` would be a named argument.
        if args && text == ":" && !s.ends_with(' ') {
            s.push(' ');
        }
        s.push_str(&text);
        prev = Some(p);
    }
    // In a call `..` spreads what follows.
    if args && s.starts_with("..") {
        s.insert(0, '\\');
    }
    let s = s.trim_matches(' ');
    // Code would take the `;` between the rows of a matrix for its own end.
    let space = if args && prev.is_some_and(Piece::code) { " " } else { "" };
    format!("{s}{space}")
}

/// Pieces as one argument of a call.
pub(super) fn arg(ps: &[Piece]) -> String {
    let s = if ps.iter().any(|p| p.k == K::Align) && !ps.iter().any(|p| p.k == K::Break) {
        join(ps.iter().filter(|p| p.k != K::Align), true)
    } else {
        break_rows(ps, true)
    };
    if s.is_empty() {
        "\"\"".into()
    } else {
        s
    }
}

pub(super) fn break_rows(ps: &[Piece], args: bool) -> String {
    let mut rows: Vec<String> = ps.split(|p| p.k == K::Break).map(|r| join(r, args)).collect();
    // A `\` at the end would escape what closes the formula.
    while rows.last().is_some_and(String::is_empty) {
        rows.pop();
    }
    rows.join(" \\ ")
}

pub(super) fn call(f: &str, args: &[&[Piece]]) -> Piece {
    Piece::new(K::Call, format!("{f}({})", args.iter().map(|a| arg(a)).collect::<Vec<_>>().join(", ")))
}

/// What may stand after `_` or `^` with no brackets.
pub(super) fn script(ps: &[Piece]) -> String {
    let blank = |p: &Piece| p.k == K::Space && p.s.is_empty();
    let mut real: Vec<&Piece> = ps.iter().filter(|p| !p.mark() && !(p.k == K::Empty && p.plain())).collect();
    while real.last().is_some_and(|p| blank(p)) {
        real.pop();
    }
    let real = &real[real.iter().take_while(|p| blank(p)).count()..];
    if let [p] = real[..] {
        let simple = match p.k {
            K::Id | K::Str | K::Num => true,
            K::Rel => {
                p.s.chars().count() == 1 && matches!(p.s.as_str(), "+" | "-" | "*")
                    || p.s.chars().all(|c| c.is_ascii_alphabetic() || c == '.')
            }
            K::Large => p.s.chars().all(|c| c.is_ascii_alphabetic() || c == '.'),
            _ => false,
        };
        if simple && p.plain() && !p.s.contains([' ', '(']) {
            return p.s.clone();
        }
    }
    let rows = real.split(|p| p.k == K::Break).map(|r| join(r.iter().copied().filter(|p| p.k != K::Align), false));
    let s = rows.collect::<Vec<_>>().join(" \\ ");
    let s = s.trim_end_matches([' ', '\\']);
    format!("({})", if s.is_empty() { "\"\"" } else { s })
}

/// Rows split at `\\`, cells split at `&`.
pub(super) fn grid(ps: Vec<Piece>) -> Vec<Vec<Vec<Piece>>> {
    let mut rows = vec![vec![Vec::new()]];
    for p in ps {
        match p.k {
            K::Break => rows.push(vec![Vec::new()]),
            K::Align => rows.last_mut().expect("never empty").push(Vec::new()),
            _ => rows.last_mut().expect("never empty").last_mut().expect("never empty").push(p),
        }
    }
    let blank = |r: &Vec<Vec<Piece>>| r.iter().all(|c| c.iter().all(|p| p.mark() || p.k == K::Empty && p.plain()));
    if rows.len() > 1 && rows.last().is_some_and(blank) {
        let tail = rows.pop().expect("checked");
        // A rule after the last row stays.
        if tail.iter().flatten().any(|p| p.k == K::HLine) {
            rows.last_mut().expect("checked").last_mut().expect("never empty").push(Piece::new(K::HLine, ""));
        }
    }
    rows
}

/// `aligned` inside another formula: a matrix without brackets, one cell a row, `&` kept.
pub(super) fn rows_call(inner: &[Piece], args: bool) -> String {
    // Counted first: `join` twice at each level would double the work with every `aligned` in another.
    let shown = |r: &&[Piece]| r.iter().any(|p| !p.mark() && (p.k != K::Empty || !p.plain()));
    let rows = || inner.split(|p| p.k == K::Break).filter(shown);
    if rows().count() == 1 {
        return join(inner.iter().filter(|p| !matches!(p.k, K::Align | K::Break)), args);
    }
    format!("mat(delim: #none, {})", rows().map(|r| join(r, true)).collect::<Vec<_>>().join("; "))
}

pub(super) fn cases(rows: Vec<Vec<Vec<Piece>>>, options: &str) -> Piece {
    let rows: Vec<String> = rows
        .into_iter()
        .map(|r| {
            let cells: Vec<String> = r.iter().map(|c| join(c, true)).collect();
            let s = cells.join(" &");
            if s.trim_matches([' ', '&']).is_empty() {
                "\"\"".into()
            } else {
                s
            }
        })
        .collect();
    Piece::new(K::Call, format!("cases({options}{})", rows.join(", ")))
}

pub(super) fn mat(rows: Vec<Vec<Vec<Piece>>>, options: &str) -> Piece {
    let rows: Vec<String> = rows.iter().map(|r| r.iter().map(|c| arg(c)).collect::<Vec<_>>().join(", ")).collect();
    Piece::new(K::Call, format!("mat({options}{})", rows.join("; ")))
}

pub(super) fn delim_call(l: &str, r: &str, inner: &[Piece]) -> Piece {
    let opens = |s: &str| matches!(s, "(" | "[" | "{" | "⟨" | "⌊" | "⌈" | "⟦" | "⌜" | "⦅" | "⟪");
    let closes = |s: &str| matches!(s, ")" | "]" | "}" | "⟩" | "⌋" | "⌉" | "⟧" | "⌝" | "⦆" | "⟫");
    match (l, r) {
        ("|", "|") => call("abs", &[inner]),
        ("‖", "‖") => call("norm", &[inner]),
        ("⌊", "⌋") => call("floor", &[inner]),
        ("⌈", "⌉") => call("ceil", &[inner]),
        ("", "") => Piece::new(K::Call, format!("lr({})", arg(inner))),
        _ if opens(l) && closes(r) => Piece::new(K::Call, format!("{l}{}{r}", join(inner, false))),
        _ => {
            let esc = |s: &str| if opens(s) || closes(s) { format!("\\{s}") } else { s.to_owned() };
            // `arrow.t` would read on into what follows.
            let sep = if inner.first().is_some_and(|p| p.k == K::Bar) || is_word(l) { " " } else { "" };
            Piece::new(
                K::Call,
                format!("lr({}{sep}{}{})", esc(l), arg(inner), if r.is_empty() { String::new() } else { format!(" {}", esc(r)) }),
            )
        }
    }
}

pub(super) fn op_call(body: &str, limits: bool) -> String {
    let body = if body.starts_with('$') { body[1..body.len() - 1].to_owned() } else { body.to_owned() };
    let body = if body.is_empty() { "\"\"".into() } else { body };
    if limits {
        format!("op({body}, limits: #true)")
    } else {
        format!("op({body})")
    }
}

/// A finished formula made safe inside a call: `,` and `;` outside its brackets are signs, not
/// separators, and `a:` names no argument.
pub(super) fn for_call(m: &str) -> String {
    let mut out = String::with_capacity(m.len());
    let mut depth = 0usize;
    let mut quoted = false;
    let mut chars = m.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                out.push(c);
                out.extend(chars.next());
                continue;
            }
            '"' => quoted = !quoted,
            '(' | '[' | '{' if !quoted => depth += 1,
            ')' | ']' | '}' if !quoted => depth = depth.saturating_sub(1),
            ',' | ';' if !quoted && depth == 0 => out.push('\\'),
            ':' if !quoted && depth == 0 && !out.ends_with(' ') => out.push(' '),
            _ => {}
        }
        out.push(c);
    }
    out
}

/// The letters of a name such as `Tr` or `arg max`; None when it is more than letters.
pub(super) fn word(ps: &[Piece]) -> Option<String> {
    let simple = |p: &Piece| {
        p.plain() && (matches!(p.k, K::Num | K::Str | K::Space) || p.k == K::Id && p.s.chars().count() == 1) || p.s == "-"
    };
    let s: String = ps.iter().map(|p| if p.k == K::Space { " " } else { p.s.trim_matches('"') }).collect();
    (ps.iter().all(simple) && ps.iter().any(|p| matches!(p.k, K::Id | K::Str))).then(|| s.trim().to_owned())
}

/// `\left( ... \right)`, or the call Typst has for it.
pub(super) fn bracketed(l: &str, r: &str, inner: &[Piece]) -> Piece {
    if l == "{" && r.is_empty() {
        // `\left\{ \begin{array}...\right.` is `cases`.
        let real: Vec<&Piece> = inner.iter().filter(|p| !p.mark() && p.k != K::Empty && p.k != K::Space).collect();
        if let [p] = real[..] {
            if !p.inner.is_empty() && p.plain() {
                return cases(grid(p.inner.clone()), "");
            }
        }
    }
    // A bare matrix inside brackets takes them as its own.
    let delim = match (l, r) {
        ("(", ")") => Some(""),
        ("[", "]") => Some("delim: \"[\", "),
        ("{", "}") => Some("delim: \"{\", "),
        ("|", "|") => Some("delim: \"|\", "),
        ("‖", "‖") => Some("delim: \"‖\", "),
        _ => None,
    };
    if let (Some(d), [p]) = (delim, inner) {
        if let Some(rest) = p.s.strip_prefix("mat(delim: #none, ").filter(|_| p.plain() && p.k == K::Call) {
            return Piece::new(K::Call, format!("mat({d}{rest}"));
        }
    }
    delim_call(l, r, inner)
}

pub(super) fn frac(a: &[Piece], b: &[Piece]) -> Piece {
    let simple = |ps: &[Piece]| matches!(ps, [p] if p.plain() && matches!(p.k, K::Id | K::Num) && !p.s.starts_with('\\') && !p.s.contains(['(', ' ']));
    let mut p = call("frac", &[a, b]);
    if simple(a) && simple(b) {
        p.alt = std::mem::take(&mut p.s);
        p.s = format!("{}/{}", a[0].s, b[0].s);
        p.k = K::Frac;
    }
    p
}
