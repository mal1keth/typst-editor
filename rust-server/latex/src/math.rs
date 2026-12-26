//! Formulas: LaTeX math tokens to Typst math, written so that a person would want to edit it.
//!
//! A formula is read into pieces, each a bit of Typst with its scripts; `piece.rs` puts them together.

use crate::names;
use crate::symbols::{symbol, Kind};
use crate::text::{length_of, End, Inl, Parser, Style};
use crate::token::{plain, source, Cat, Pos, Tok, Token};

mod command;
mod piece;
mod rows;
mod wide;

pub use command::reserved;
use piece::*;
pub use wide::breakable;

/// One numbered or unnumbered display formula.
#[derive(Debug, Clone)]
pub struct Eq {
    /// The rows, joined.
    pub rows: Vec<String>,
    pub labels: Vec<(String, Pos)>,
    pub numbered: bool,
    /// The held content of a `\tag`.
    pub tag: Option<usize>,
    /// Held text that goes before this formula (`\intertext`).
    pub before: Option<usize>,
    /// What the labels' references resolve to; set by the parser.
    pub target: Option<usize>,
}

impl Parser<'_> {
    /// A formula up to its closing `$`.
    pub fn inline_math(&mut self) -> String {
        self.formula(false, |p| p.math_list(End::Dollar))
    }

    /// A formula from tokens already read.
    pub fn math_from(&mut self, tokens: &[Token]) -> String {
        self.formula(false, |p| p.math_tokens(tokens))
    }

    fn formula(&mut self, display: bool, f: impl FnOnce(&mut Self) -> Vec<Piece>) -> String {
        let ps = self.pieces(display, f);
        let ps: Vec<Piece> = ps.into_iter().flat_map(|p| if p.k == K::Rows { p.inner } else { vec![p] }).collect();
        for p in ps.iter().filter(|p| p.k == K::Label) {
            self.label(&p.s.clone(), p.pos);
        }
        break_rows(&ps, false)
    }

    fn pieces(&mut self, display: bool, f: impl FnOnce(&mut Self) -> Vec<Piece>) -> Vec<Piece> {
        let was = (self.x.math, self.display);
        self.x.math = true;
        self.display = display;
        let ps = f(self);
        (self.x.math, self.display) = was;
        ps
    }

    fn math_tokens(&mut self, tokens: &[Token]) -> Vec<Piece> {
        self.x.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.x.r.push_all(tokens);
        self.math_list(End::Stop)
    }

    fn math_arg(&mut self) -> Vec<Piece> {
        let a = self.x.arg();
        self.math_tokens(&a)
    }

    fn math_list(&mut self, until: End) -> Vec<Piece> {
        if self.depth > self.limits.depth {
            let rest = self.too_deep(until);
            if until == End::Dollar && self.display {
                self.second_dollar();
            }
            return rest.map(|i| self.hold(i)).into_iter().collect();
        }
        self.depth += 1;
        self.x.open_group();
        let mut out: Vec<Piece> = Vec::new();
        // Font and style switches: from where in `out`, and what they do.
        let mut from: Vec<(usize, &str)> = Vec::new();
        while let Some(t) = self.x.next() {
            if until == End::Dollar && self.close_cell(&t) {
                continue;
            }
            let end = match &t.tok {
                Tok::Ch(_, Cat::Close) => until == End::Brace,
                Tok::Ch(_, Cat::Math) => {
                    if until == End::Dollar {
                        if self.display {
                            self.second_dollar();
                        }
                        true
                    } else if until == End::Stop || until == End::Brace {
                        false
                    } else {
                        self.x.r.push(t.clone());
                        true
                    }
                }
                Tok::Cs(n) if until == End::Env && n.strip_prefix("end").is_some_and(names::known_environment) => true,
                Tok::Cs(n) if until == End::Dollar && matches!(&**n, "]" | ")") => true,
                Tok::Cs(n) if &**n == "right" => {
                    if until == End::Right {
                        true
                    } else {
                        self.delimiter();
                        false
                    }
                }
                Tok::End(_) => {
                    if until == End::Env {
                        true
                    } else if until == End::Stop {
                        false
                    } else {
                        // The environment ends before the group does.
                        self.x.r.push(t.clone());
                        true
                    }
                }
                Tok::Stop => {
                    if until != End::Stop {
                        self.x.r.push(t.clone());
                    }
                    true
                }
                Tok::Cs(n) if &**n == "par" => false,
                _ => {
                    if let Tok::Cs(n) = &t.tok {
                        let n = n.clone();
                        if self.math_switch(&n, &mut out, &mut from, until) {
                            if matches!(&*n, "over" | "atop" | "choose" | "above" | "brack" | "brace") {
                                break;
                            }
                            continue;
                        }
                    }
                    self.math_step(&t, &mut out);
                    false
                }
            };
            if end {
                break;
            }
        }
        self.x.close_group();
        self.depth -= 1;
        self.switched(out, &from)
    }

    /// `out` with the font and style switches that stood in it applied.
    fn switched(&mut self, mut out: Vec<Piece>, from: &[(usize, &str)]) -> Vec<Piece> {
        if from.is_empty() {
            return out;
        }
        // A switch lasts until the next one of its kind: a font, or a size.
        let mut rest = out.split_off(from[0].0.min(out.len())).into_iter();
        let (mut font, mut size) = (None, None);
        for (i, &(at, f)) in from.iter().enumerate() {
            *(if matches!(f, "display" | "inline" | "script") { &mut size } else { &mut font }) = Some(f);
            let n = from.get(i + 1).map_or(usize::MAX, |next| next.0.saturating_sub(at));
            let part: Vec<Piece> = rest.by_ref().take(n).collect();
            for seg in part.split_inclusive(|p| matches!(p.k, K::Align | K::Break) || p.mark()) {
                let (body, end) = match seg.last() {
                    Some(p) if matches!(p.k, K::Align | K::Break) || p.mark() => (&seg[..seg.len() - 1], Some(p.clone())),
                    _ => (seg, None),
                };
                if !body.is_empty() {
                    let mut body = body.to_vec();
                    if let Some(f) = font {
                        body = vec![self.font(f, body)];
                    }
                    out.push(match size {
                        Some(f) => call(f, &[&body]),
                        None => body.remove(0),
                    });
                }
                out.extend(end);
            }
        }
        out
    }

    /// The second `$` of `$$`.
    fn second_dollar(&mut self) {
        if let Some(n) = self.x.raw() {
            if n.cat() != Some(Cat::Math) {
                self.x.r.push(n);
            }
        }
    }

    /// Text or a reference inside a formula, which the writer fills in.
    fn hold(&mut self, i: Inl) -> Piece {
        self.held.push(vec![i]);
        Piece::new(K::Hash, held(self.held.len() - 1))
    }

    /// Runs `f` as text, not as a formula.
    fn as_text<T>(&mut self, f: impl FnOnce(&mut Self) -> T) -> T {
        let was = std::mem::replace(&mut self.x.math, false);
        let v = f(self);
        self.x.math = was;
        v
    }

    /// Commands that act on the rest of the group.
    fn math_switch(&mut self, n: &str, out: &mut Vec<Piece>, from: &mut Vec<(usize, &str)>, until: End) -> bool {
        let f = match n {
            "over" | "atop" | "choose" | "above" | "brack" | "brace" => {
                if n == "above" {
                    self.x.arg();
                }
                let font = from.iter().rev().find(|f| !matches!(f.1, "display" | "inline" | "script")).map(|f| f.1);
                let num = std::mem::take(out);
                let num = self.switched(num, from);
                let mut den = self.math_list(until);
                if let Some(f) = font {
                    den = vec![self.font(f, den)];
                }
                let p = match n {
                    "choose" => call("binom", &[&num, &den]),
                    "atop" => mat(vec![vec![num], vec![den]], "delim: #none, "),
                    "brack" => mat(vec![vec![num], vec![den]], "delim: \"[\", "),
                    "brace" => mat(vec![vec![num], vec![den]], "delim: \"{\", "),
                    _ => frac(&num, &den),
                };
                from.clear();
                out.push(p);
                return true;
            }
            "displaystyle" if self.display && self.depth <= 1 => return true,
            _ => match names::get("maths-switch", n) {
                Some(f) => f,
                None => return false,
            },
        };
        from.push((out.len(), f));
        true
    }

    fn font(&mut self, f: &str, ps: Vec<Piece>) -> Piece {
        let ps: Vec<Piece> = ps.into_iter().filter(|p| !p.mark()).collect();
        // A word: letters and digits with nothing else.
        let word = ps.len() > 1
            && ps.iter().all(|p| {
                p.plain()
                    && (p.k == K::Num
                        || p.k == K::Id && p.s.chars().count() == 1
                        || p.k == K::Tight && p.s == "\\/"
                        || p.s == "-"
                        || p.s == ".")
            });
        let text: String =
            if word { ps.iter().map(|p| if p.s == "\\/" { "/" } else { p.s.as_str() }).collect() } else { String::new() };
        let one = ps.len() == 1 && ps[0].plain() && ps[0].k == K::Id && ps[0].s.chars().count() == 1;
        if ps.is_empty() {
            return Piece::new(K::Empty, "");
        }
        if let [p] = &ps[..] {
            // Already text or an operator name: `\mathrm{\max}`.
            if matches!(p.k, K::Str | K::Large) && matches!(f, "rm" | "it") {
                return p.clone();
            }
        }
        match f {
            "bb" if one && ps[0].s.chars().all(|c| c.is_ascii_uppercase()) => Piece::new(K::Id, ps[0].s.repeat(2)),
            "rm" if word => Piece::new(K::Str, quote(&text)),
            "it" if one => ps[0].clone(),
            "bf" if word && text.len() > 2 && text.chars().all(char::is_alphabetic) => {
                Piece::new(K::Call, format!("bold({})", quote(&text)))
            }
            "it" | "sf" | "tt" if word => {
                let f = match f {
                    "it" => "italic",
                    "sf" => "sans",
                    _ => "mono",
                };
                Piece::new(K::Call, format!("{f}({})", quote(&text)))
            }
            "rm" => call("upright", &[&ps]),
            "bf" => Piece::new(K::Call, format!("bold(upright({}))", arg(&ps))),
            "bm" => call("bold", &[&ps]),
            "it" => call("italic", &[&ps]),
            "sf" => call("sans", &[&ps]),
            "tt" => call("mono", &[&ps]),
            f => call(f, &[&ps]),
        }
    }

    /// A delimiter after `\left`, `\big` and the like.
    fn delimiter(&mut self) -> (String, K) {
        self.x.skip_spaces();
        let Some(t) = self.x.next() else { return (String::new(), K::Empty) };
        match &t.tok {
            Tok::Ch('.', _) => (String::new(), K::Empty),
            Tok::Ch('<', _) => ("⟨".into(), K::Open),
            Tok::Ch('>', _) => ("⟩".into(), K::Close),
            Tok::Ch(c @ ('(' | '['), _) => (c.to_string(), K::Open),
            Tok::Ch(c @ (')' | ']'), _) => (c.to_string(), K::Close),
            Tok::Ch('|', _) => ("|".into(), K::Bar),
            Tok::Ch('/', _) => ("\\/".into(), K::Tight),
            Tok::Ch(_, Cat::Open) => {
                // `\left{` is a slip for `\left\{`; the group goes on as usual.
                self.x.r.push(t);
                (String::new(), K::Empty)
            }
            Tok::Ch(_, Cat::Close | Cat::Math | Cat::Align) | Tok::Stop | Tok::File(_) | Tok::Begin(_) | Tok::End(_) => {
                self.x.r.push(t);
                (String::new(), K::Empty)
            }
            Tok::Cs(n) => match symbol(n) {
                Some((s, Kind::Open)) => (s.into(), K::Open),
                Some((s, Kind::Close)) => (s.into(), K::Close),
                Some((s, Kind::Bar)) => (s.into(), K::Bar),
                Some((s, _)) => (s.into(), K::Rel),
                None => (String::new(), K::Empty),
            },
            Tok::Ch(c, _) => {
                let mut v = Vec::new();
                self.math_char(*c, &mut v);
                v.pop().map_or((String::new(), K::Empty), |p| (p.s, p.k))
            }
        }
    }

    fn scripted(&mut self, out: &mut Vec<Piece>, sup: bool) {
        self.x.skip_spaces();
        let mut ps = Vec::new();
        if let Some(t) = self.x.next() {
            if t.cat() == Some(Cat::Open) {
                ps = self.math_list(End::Brace);
            } else if matches!(t.tok, Tok::Stop | Tok::End(_)) || matches!(t.cat(), Some(Cat::Close | Cat::Math | Cat::Align)) {
                self.x.r.push(t);
            } else if let Tok::Ch(c @ '0'..='9', _) = t.tok {
                ps.push(Piece::new(K::Num, c));
            } else {
                self.math_step(&t, &mut ps);
            }
        }
        let needs_base = match out.last() {
            None => true,
            Some(p) => {
                matches!(p.k, K::Space | K::Align | K::Break | K::Open | K::Punct | K::Between)
                    || p.mark()
                    || if sup { p.sup.is_some() } else { p.sub.is_some() }
            }
        };
        if needs_base {
            out.push(Piece::new(K::Empty, ""));
        }
        let base = out.last_mut().expect("just made sure");
        if sup {
            if ps.iter().all(|p| p.s == "prime" && p.plain() && p.k == K::Id) && !ps.is_empty() {
                base.primes += ps.len();
                return;
            }
            if base.k == K::Num && ps.len() == 1 && ps[0].s == "compose" {
                out.push(Piece::new(K::Id, "degree"));
                return;
            }
        }
        // `90^{\circ}C`, `x^{'}`.
        if let ([p], true) = (&ps[..], sup) {
            if p.k == K::Empty && p.primes > 0 && p.sup.is_none() && p.sub.is_none() {
                base.primes += p.primes;
                return;
            }
        }
        if ps.is_empty() {
            return;
        }
        let s = script(&ps);
        // What stands at a brace is an argument of the brace.
        let side = if sup { "over" } else { "under" };
        if base.k == K::Call
            && base.plain()
            && ["brace(", "bracket(", "paren("].iter().any(|b| base.s.strip_prefix(side).is_some_and(|s| s.starts_with(b)))
        {
            let inner = s.strip_prefix('(').and_then(|s| s.strip_suffix(')')).unwrap_or(&s);
            base.s.insert_str(base.s.len() - 1, &format!(", {}", for_call(inner)));
            return;
        }
        if sup {
            base.sup = Some(s);
        } else {
            base.sub = Some(s);
        }
    }

    /// One token and what belongs to it. `x^x^x` and `\not\not` come back here without a list between.
    fn math_step(&mut self, t: &Token, out: &mut Vec<Piece>) {
        if self.depth > self.limits.depth + 1 {
            let i = self.unconverted("nested text", source(std::slice::from_ref(t)), t.pos);
            out.push(self.hold(i));
            return;
        }
        // A piece takes far more memory than a token.
        self.x.count(3);
        self.depth += 1;
        self.math_token(t, out);
        self.depth -= 1;
    }

    fn math_token(&mut self, t: &Token, out: &mut Vec<Piece>) {
        match &t.tok {
            Tok::Ch(c, k) => {
                let c = *c;
                match k {
                    Cat::Open => {
                        let inner = self.math_list(End::Brace);
                        match &inner[..] {
                            [] => out.push(Piece::new(K::Empty, "")),
                            [p] if p.k == K::Punct && p.plain() => out.push(Piece::new(K::Str, quote(&p.s))),
                            // Braces take the space around a sign away.
                            [p] if p.s == "-" && p.plain() => out.push(Piece::new(K::Call, "class(\"normal\", -)")),
                            [p] if p.k == K::Rel && p.plain() && p.s.len() == 1 => out.push(Piece::new(K::Str, quote(&p.s))),
                            _ => out.extend(inner),
                        }
                    }
                    Cat::Sup => self.scripted(out, true),
                    Cat::Sub => self.scripted(out, false),
                    Cat::Align => out.push(Piece::new(K::Align, "&")),
                    Cat::Tie => out.push(Piece::new(K::Space, "space")),
                    Cat::Space | Cat::Close | Cat::Math | Cat::Param => {}
                    Cat::Letter | Cat::Other => self.math_char(c, out),
                }
            }
            Tok::Cs(n) => {
                let n = n.clone();
                self.math_command(&n, t.pos, out);
            }
            Tok::Begin(n) => {
                let n = n.clone();
                self.math_env(&n, t.pos, out);
            }
            Tok::End(_) | Tok::Stop | Tok::File(_) => {}
        }
    }

    fn math_char(&mut self, c: char, out: &mut Vec<Piece>) {
        let p = match c {
            '0'..='9' => {
                if let Some(p) = out.last_mut() {
                    if p.k == K::Num && p.plain() {
                        p.s.push(c);
                        return;
                    }
                }
                // `.5`, and the point of `1.5`.
                let n = out.len();
                if n >= 2
                    && out[n - 1].s == "."
                    && out[n - 1].plain()
                    && out[n - 2].k == K::Num
                    && out[n - 2].plain()
                    && !out[n - 2].s.contains('.')
                {
                    out.pop();
                    let p = out.last_mut().expect("checked");
                    p.s.push('.');
                    p.s.push(c);
                    return;
                }
                Piece::new(K::Num, c)
            }
            '\'' | '’' => {
                match out.last_mut() {
                    Some(p) if !matches!(p.k, K::Space | K::Align | K::Break) => p.primes += 1,
                    _ => {
                        let mut p = Piece::new(K::Empty, "");
                        p.primes = 1;
                        out.push(p);
                    }
                }
                return;
            }
            '=' if out.last().is_some_and(|p| p.s == ":" && p.plain()) => {
                out.pop();
                Piece::new(K::Rel, ":=")
            }
            '+' | '=' | '<' | '>' | '-' | '*' => Piece::new(K::Rel, c),
            '−' => Piece::new(K::Rel, "-"),
            '/' => Piece::new(K::Tight, "\\/"),
            '!' => Piece::new(K::Tight, "!"),
            ',' | ';' | ':' | '.' | '?' => Piece::new(K::Punct, c),
            '(' | '[' => Piece::new(K::Open, c),
            ')' | ']' => Piece::new(K::Close, c),
            '|' => Piece::new(K::Bar, c),
            '"' | '`' | '@' | '\\' | '~' | '#' | '$' | '_' | '^' | '&' => Piece::new(K::Id, format!("\\{c}")),
            c if c.is_alphanumeric() => Piece::new(K::Id, c),
            '⟨' | '⌊' | '⌈' => Piece::new(K::Open, c),
            '⟩' | '⌋' | '⌉' => Piece::new(K::Close, c),
            // Typst wants an argument after a root sign, and a partner for any other bracket.
            '√' | '∛' | '∜' => Piece::new(K::Id, format!("\\{c}")),
            '⌜'..='⌟'
            | '〈'
            | '〉'
            | '❨'..='❵'
            | '⟅'
            | '⟆'
            | '⟦'..='⟯'
            | '⦃'..='⦘'
            | '⧘'..='⧛'
            | '⧼'
            | '⧽'
            | '⸢'..='⸩'
            | '〈'..='】'
            | '〔'..='〛'
            | '（'
            | '）'
            | '［'
            | '］'
            | '｛'
            | '｝'
            | '｟'
            | '｠'
            | '｢'
            | '｣' => Piece::new(K::Id, format!("\\{c}")),
            c => Piece::new(K::Id, c),
        };
        out.push(p);
    }

    /// `\text{...}` and its relatives: words become quoted text, formulas inside stay formulas.
    fn math_text(&mut self, a: &[Token]) -> Vec<Piece> {
        let v = self.as_text(|p| p.inlines_from(a));
        let mut out = self.text_pieces(v);
        // Spaces inside at either end, as in `\text{ if }`, show.
        let space = |t: Option<&Token>| t.is_some_and(Token::is_space).then(|| Piece::new(K::Space, ""));
        out.splice(0..0, space(a.first()));
        out.extend(space(a.last()));
        out
    }

    fn text_pieces(&mut self, v: Vec<Inl>) -> Vec<Piece> {
        let mut out: Vec<Piece> = Vec::new();
        let add = |out: &mut Vec<Piece>, s: &str| match out.last_mut() {
            Some(p) if p.k == K::Str => {
                p.s.pop();
                p.s.push_str(&s.replace('\\', "\\\\").replace('"', "\\\""));
                p.s.push('"');
            }
            _ => out.push(Piece::new(K::Str, quote(s))),
        };
        for i in v {
            match i {
                Inl::Text(s) => add(&mut out, &s),
                Inl::Space(_) => add(&mut out, " "),
                Inl::Nbsp => add(&mut out, "\u{a0}"),
                Inl::Math(m) => out.push(Piece::new(K::Call, for_call(&m))),
                Inl::Styled(s, v) => {
                    let ps = self.text_pieces(v);
                    match s {
                        _ if ps.is_empty() => {}
                        Style::Strong => out.push(call("bold", &[&ps])),
                        Style::Emph => out.push(call("italic", &[&ps])),
                        Style::Sans => out.push(call("sans", &[&ps])),
                        Style::Mono => out.push(call("mono", &[&ps])),
                        _ => out.extend(ps),
                    }
                }
                other => out.push(self.hold(other)),
            }
        }
        out.retain(|p| !(p.k == K::Call && p.s.is_empty()));
        out
    }

    /// One formula command met in text.
    pub fn math_from_text(&mut self, n: &str, pos: Pos) -> String {
        self.formula(false, |p| {
            let mut out = Vec::new();
            p.math_command(n, pos, &mut out);
            out
        })
    }

    /// Tokens as text for the writer: where it is held.
    fn hold_text(&mut self, v: &[Token]) -> String {
        let v = self.as_text(|p| p.inlines_from(v));
        self.held.push(v);
        (self.held.len() - 1).to_string()
    }
}
