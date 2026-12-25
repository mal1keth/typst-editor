//! Formulas: LaTeX math tokens to Typst math, written so that a person would want to edit it.
//!
//! A formula is read into pieces, each a bit of Typst with its scripts; `piece.rs` puts them together.

use std::collections::HashSet;
use std::sync::LazyLock;

use crate::names;
use crate::symbols::{symbol, Kind};
use crate::text::{length_of, End, Inl, Parser, Style};
use crate::token::{plain, source, Cat, Pos, Tok, Token};

mod piece;

use piece::*;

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

const BUILT_IN: &[&str] = &[
    "arccos", "arcsin", "arctan", "arg", "cos", "cosh", "cot", "coth", "csc", "csch", "ctg", "deg", "det", "dim", "exp", "gcd",
    "lcm", "hom", "id", "im", "inf", "ker", "lg", "lim", "liminf", "limsup", "ln", "log", "max", "min", "mod", "Pr", "sec",
    "sech", "sin", "sinc", "sinh", "sup", "tan", "tanh", "tg", "tr",
];
const WITH_LIMITS: &[&str] = &["det", "gcd", "lcm", "inf", "lim", "liminf", "limsup", "max", "min", "Pr", "sup"];

/// The first part of every name the symbols come out as.
static SIGNS: LazyLock<HashSet<&str>> =
    LazyLock::new(|| crate::symbols::SYMBOLS.values().filter_map(|(t, _)| t.split(['.', '(']).next()).collect());

/// Names a `#let` for an operator must not take: they mean something in Typst's formulas.
fn taken(name: &str) -> bool {
    name.chars().count() < 2
        || !name.chars().all(|c| c.is_ascii_alphabetic())
        || SIGNS.contains(name)
        || names::is("taken", name)
        || names::is("typst", name)
        || (name.len() == 2 && name.chars().all(|c| c.is_ascii_uppercase()) && name.as_bytes()[0] == name.as_bytes()[1])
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

    /// A display formula up to `end`: `$$`, `\]`, or the end of the environment `env`.
    pub fn display_math(&mut self, env: &str) -> Vec<Eq> {
        let base = env.trim_end_matches('*');
        if matches!(base, "alignat" | "xalignat" | "xxalignat") {
            self.x.arg();
        }
        let ps = self.pieces(true, |p| match env {
            "$$" | "[" => p.math_list(End::Dollar),
            _ => p.math_list(End::Env),
        });
        let numbered = !env.ends_with('*') && !matches!(env, "$$" | "[" | "displaymath" | "xxalignat");
        // An equation that only holds an `aligned` is that alignment.
        let rows = ps.iter().filter(|p| p.k == K::Rows).count();
        let lone = ps.iter().all(|p| p.mark() || matches!(p.k, K::Rows | K::Punct | K::Space) || p.k == K::Empty && p.plain());
        let ps: Vec<Piece> = if rows == 1 && lone {
            let mut out = Vec::new();
            for p in ps {
                if p.k == K::Rows {
                    let mut inner = p.inner;
                    while inner.last().is_some_and(|p| p.k == K::Break) {
                        inner.pop();
                    }
                    out.extend(inner);
                } else {
                    out.push(p);
                }
            }
            out
        } else {
            ps
        };
        let each = matches!(
            base,
            "align"
                | "alignat"
                | "xalignat"
                | "flalign"
                | "gather"
                | "eqnarray"
                | "subeqnarray"
                | "IEEEeqnarray"
                | "dgroup"
                | "darray"
        );
        let mut lines: Vec<Vec<Piece>> = vec![Vec::new()];
        for p in ps {
            if p.k == K::Break {
                lines.push(Vec::new());
            } else {
                lines.last_mut().expect("never empty").push(p);
            }
        }
        // (row, labels, numbered, tag, text before)
        let mut out: Vec<Eq> = Vec::new();
        for l in lines {
            let mut e = Eq { rows: Vec::new(), labels: Vec::new(), numbered, tag: None, before: None, target: None };
            for p in &l {
                match p.k {
                    K::Label => e.labels.push((p.s.clone(), p.pos)),
                    K::NoNumber => e.numbered = false,
                    K::Tag => e.tag = p.s.parse().ok(),
                    K::Between => e.before = p.s.parse().ok(),
                    _ => {}
                }
            }
            let mut l: Vec<Piece> = l.into_iter().filter(|p| !p.mark() && p.k != K::Between).collect();
            if matches!(base, "eqnarray" | "subeqnarray" | "IEEEeqnarray") {
                // `a &=& b` is `a &= b`.
                let mut n = 0;
                l.retain(|p| {
                    n += usize::from(p.k == K::Align);
                    !(p.k == K::Align && n == 2)
                });
            }
            if base == "multline" {
                l.retain(|p| p.k != K::Align);
            }
            let row = join(&l, false);
            if !row.trim_matches(['&', ' ']).is_empty() {
                e.rows.push(row);
            }
            if e.rows.is_empty() && e.before.is_none() {
                // An empty last row: its label belongs to the formula.
                if let Some(last) = out.last_mut() {
                    last.labels.append(&mut e.labels);
                    last.tag = last.tag.or(e.tag);
                }
                continue;
            }
            out.push(e);
        }
        if out.is_empty() {
            return out;
        }
        if !each {
            // One number for the whole formula, unless it says it has none.
            let mut one = out.remove(0);
            for e in out {
                one.rows.extend(e.rows);
                one.labels.extend(e.labels);
                one.numbered &= e.numbered;
                one.tag = one.tag.or(e.tag);
            }
            one.numbered |= one.tag.is_some();
            return vec![one];
        }
        for e in &mut out {
            e.numbered |= e.tag.is_some();
        }
        out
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
            Tok::Ch(_, Cat::Close | Cat::Math | Cat::Align) | Tok::Stop | Tok::Begin(_) | Tok::End(_) => {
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
            Tok::End(_) | Tok::Stop => {}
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

    fn operator(&mut self, name: &str) -> Option<Piece> {
        let o = self.x.operators.get(name)?.clone();
        let ps = self.math_tokens(&o.text);
        let letters = word(&ps);
        if letters.as_deref() == Some(name) && BUILT_IN.contains(&name) && WITH_LIMITS.contains(&name) == o.limits {
            return Some(Piece::new(K::Large, name));
        }
        let body = letters.map_or_else(|| format!("${}$", join(&ps, true)), |w| quote(&w));
        if !taken(name) && !(self.x.is_macro(name)) {
            let def = format!("math.op({body}{})", if o.limits { ", limits: true" } else { "" });
            self.operators.insert(name.to_owned(), def);
            return Some(Piece::new(K::Large, name));
        }
        Some(Piece::new(K::Large, op_call(&body, o.limits)))
    }

    fn math_command(&mut self, n: &str, pos: Pos, out: &mut Vec<Piece>) {
        if let Some(p) = self.operator(n) {
            out.push(p);
            return;
        }
        if let Some((s, k)) = symbol(n) {
            let k = match k {
                Kind::Ord if s.contains('(') => K::Call,
                Kind::Ord => K::Id,
                Kind::Rel => K::Rel,
                Kind::Large => K::Large,
                Kind::Open => K::Open,
                Kind::Close => K::Close,
                Kind::Bar => K::Bar,
                Kind::Space => K::Space,
            };
            out.push(Piece::new(k, s));
            return;
        }
        if let Some(f) = names::get("font", n) {
            let a = self.math_arg();
            out.push(self.font(f, a));
            return;
        }
        if let Some(f) = names::get("call", n) {
            let a = self.math_arg();
            out.push(call(f, &[&a]));
            return;
        }
        if names::is("text-in-maths", n) {
            self.x.r.push(Token::new(Tok::Cs(n.into()), pos));
            self.x.r.read += 1;
            let v = self.as_text(Self::one_command);
            out.extend(self.text_pieces(v));
            return;
        }
        if let Some(spec) = names::get("shown", n) {
            let a = self.read(spec);
            out.extend(if spec.contains('A') { self.math_text(&a) } else { self.math_tokens(&a) });
            return;
        }
        let p = match n {
            "\\" | "newline" | "cr" | "tabularnewline" => {
                self.x.star();
                // `[A, B]` after it can be a commutator.
                if let Some(o) = self.x.opt().filter(|o| length_of(o).is_none() && !o.iter().any(|t| t.is_cs("jot"))) {
                    self.x.r.push(Token::other(']'));
                    self.x.r.push_all(&o);
                    self.x.r.push(Token::other('['));
                }
                Piece::new(K::Break, "\\")
            }
            "frac" => {
                let (a, b) = (self.math_arg(), self.math_arg());
                frac(&a, &b)
            }
            "nicefrac" => {
                let (a, b) = (self.math_arg(), self.math_arg());
                Piece::new(K::Call, format!("frac({}, {}, style: \"skewed\")", arg(&a), arg(&b)))
            }
            "infer" | "inferrule" => {
                self.x.star();
                let label = self.x.opt().map(|o| self.math_tokens(&o)).unwrap_or_default();
                let (a, b) = (self.math_arg(), self.math_arg());
                let (below, above) = if n == "infer" { (a, b) } else { (b, a) };
                let mut premises = Vec::new();
                for p in above {
                    premises.push(if matches!(p.k, K::Align | K::Break) { Piece::new(K::Space, "quad") } else { p });
                }
                out.push(call("frac", &[&premises, &below]));
                if !label.is_empty() {
                    out.push(Piece::new(K::Space, "space"));
                    out.extend(label);
                }
                return;
            }
            "binom" => {
                let (a, b) = (self.math_arg(), self.math_arg());
                call("binom", &[&a, &b])
            }
            "sqrt" => {
                let n = self.x.opt().map(|o| self.math_tokens(&o)).unwrap_or_default();
                let a = self.math_arg();
                if n.is_empty() {
                    call("sqrt", &[&a])
                } else {
                    call("root", &[&n, &a])
                }
            }
            "left" => {
                let (l, _) = self.delimiter();
                let inner = self.math_list(End::Right);
                let (r, _) = self.delimiter();
                bracketed(&l, &r, &inner)
            }
            "middle" => match self.delimiter() {
                (d, _) if d == "|" => Piece::new(K::Rel, "mid(|)"),
                (d, k) => Piece::new(k, d),
            },
            _ if names::is("big", n) => {
                let (d, k) = self.delimiter();
                Piece::new(if n.ends_with('m') && k == K::Bar { K::Rel } else { k }, d)
            }
            "operatorname" | "operatornamewithlimits" | "mathop" => {
                let limits = self.x.star() || n != "operatorname";
                let a: Vec<Piece> = self.math_arg().into_iter().filter(|p| !p.mark()).collect();
                match (&a[..], word(&a)) {
                    ([], _) => return,
                    (_, Some(w)) if BUILT_IN.contains(&w.as_str()) && WITH_LIMITS.contains(&w.as_str()) == limits => {
                        Piece::new(K::Large, w)
                    }
                    (_, Some(w)) => Piece::new(K::Large, op_call(&quote(&w), limits)),
                    ([p], _) if n == "mathop" && p.k == K::Large => p.clone(),
                    _ if n == "mathop" => Piece::new(K::Large, format!("limits({})", arg(&a))),
                    _ => Piece::new(K::Large, op_call(&format!("${}$", join(&a, true)), limits)),
                }
            }
            "overset" | "underset" => {
                let (a, b) = (self.math_arg(), self.math_arg());
                let mut p = match &b[..] {
                    [p] if p.plain() && matches!(p.k, K::Rel | K::Large) => Piece::new(p.k, format!("limits({})", p.s)),
                    _ => Piece::new(K::Call, format!("limits({})", arg(&b))),
                };
                *(if n == "underset" { &mut p.sub } else { &mut p.sup }) = Some(script(&a));
                p
            }
            _ if names::is("arrow", n) => {
                let below = self.x.opt().map(|o| self.math_tokens(&o)).unwrap_or_default();
                let above = self.math_arg();
                let mut p = Piece::new(K::Rel, format!("stretch({})", names::get("arrow", n).unwrap_or("->")));
                p.sup = (!above.is_empty()).then(|| script(&above));
                p.sub = (!below.is_empty()).then(|| script(&below));
                p
            }
            "limits" | "nolimits" => {
                if let Some(p) =
                    out.last_mut().filter(|p| !p.s.is_empty() && !matches!(p.k, K::Open | K::Close | K::Align | K::Break))
                {
                    let above = p.k == K::Large && !p.s.starts_with("integral");
                    if n == "limits" && !above && !p.s.starts_with("limits(") {
                        p.s = format!("limits({})", p.s);
                    } else if n == "nolimits" && above && !p.s.starts_with("scripts(") {
                        p.s = format!("scripts({})", p.s);
                    }
                }
                return;
            }
            "not" => {
                let mut v = Vec::new();
                // `\not\!\perp`: the space only moves the stroke.
                while let Some(t) = self.x.next() {
                    if matches!(t.tok, Tok::Stop | Tok::End(_)) || matches!(t.cat(), Some(Cat::Close | Cat::Math | Cat::Align)) {
                        self.x.r.push(t);
                        break;
                    }
                    self.math_step(&t, &mut v);
                    v.retain(|p| p.k != K::Space);
                    if !v.is_empty() {
                        break;
                    }
                }
                let Some(p) = v.first() else { return };
                let s = match names::get("negated", &p.s) {
                    _ if p.s == "=" => "!=".into(),
                    Some(s) if s == p.s => format!("{s}.not"),
                    Some(s) => s.into(),
                    None => format!("cancel({})", arg(&v)),
                };
                Piece::new(if v.len() == 1 && !matches!(p.k, K::Open | K::Close) { p.k } else { K::Call }, s)
            }
            "mathrel" | "mathbin" => {
                let a = self.math_arg();
                match &a[..] {
                    [] => return,
                    [p] if p.k == K::Rel => p.clone(),
                    _ => Piece::new(
                        K::Rel,
                        format!("class(\"{}\", {})", if n == "mathrel" { "relation" } else { "binary" }, arg(&a)),
                    ),
                }
            }
            "phantom" | "hphantom" | "boxed" | "reflectbox" => {
                let a = self.math_arg();
                let s = join(&a, false);
                match n {
                    _ if a.is_empty() => return,
                    "boxed" => Piece::new(K::Hash, format!("#box(stroke: 0.5pt, inset: 4pt, $display({})$)", arg(&a))),
                    "reflectbox" => Piece::new(K::Hash, format!("#scale(x: -100%, ${s}$)")),
                    _ => Piece::new(K::Hash, format!("#hide(${s}$)")),
                }
            }
            "hspace" | "mspace" => {
                self.x.star();
                let l = self.x.name_arg();
                match crate::text::length(&l).filter(|l| !l.starts_with('-')) {
                    Some(l) => Piece::new(K::Space, format!("#h({l})")),
                    None => return,
                }
            }
            "label" => {
                let l = self.x.arg();
                let mut p = Piece::new(K::Label, plain(&l));
                p.pos = pos;
                p
            }
            "nonumber" | "notag" => Piece::new(K::NoNumber, ""),
            "tag" | "eqno" | "leqno" => {
                self.x.star();
                let mut v = Vec::new();
                if n == "tag" {
                    v = self.x.arg();
                } else {
                    // Plain TeX: everything up to the closing `$$`; the brackets come from the numbering.
                    while let Some(t) = self.x.raw() {
                        let end = matches!(&t.tok, Tok::Stop | Tok::End(_)) || t.is_cs("]") || t.is_cs("end");
                        if end || t.cat() == Some(Cat::Math) {
                            self.x.r.push(t);
                            break;
                        }
                        v.push(t);
                    }
                    while v.last().is_some_and(Token::is_space) {
                        v.pop();
                    }
                    if v.len() > 2 && v[0].is_ch('(') && v[v.len() - 1].is_ch(')') {
                        v = v[1..v.len() - 1].to_vec();
                    }
                }
                Piece::new(K::Tag, self.hold_text(&v))
            }
            "intertext" | "shortintertext" => {
                let a = self.x.arg();
                if let Some(i) = out.last().filter(|p| p.k == K::Between).and_then(|p| p.s.parse::<usize>().ok()) {
                    let more = self.as_text(|p| p.inlines_from(&a));
                    self.held[i].push(Inl::Space(false));
                    self.held[i].extend(more);
                    return;
                }
                Piece::new(K::Between, self.hold_text(&a))
            }
            "hline" | "hdashline" | "toprule" | "midrule" | "bottomrule" => Piece::new(K::HLine, ""),
            "matrix" | "pmatrix" | "cases" => {
                // Plain TeX: `\matrix{a & b \cr}`.
                let a = grid(self.math_arg());
                match n {
                    "cases" => cases(a, ""),
                    _ => mat(a, if n == "matrix" { "delim: #none, " } else { "" }),
                }
            }
            "multicolumn" => {
                let n = self.x.name_arg().parse().unwrap_or(1usize).clamp(1, 200);
                self.x.count(40 * n as u64);
                let a = self.read("mM");
                out.extend(self.math_tokens(&a));
                out.extend((1..n).map(|_| Piece::new(K::Align, "&")));
                return;
            }
            "textcolor" => {
                self.x.opt();
                let c = self.x.name_arg();
                let a = self.math_arg();
                match crate::text::color(&c) {
                    Some(c) if !a.iter().any(|p| matches!(p.k, K::Align | K::Break)) => {
                        Piece::new(K::Call, format!("text(fill: #{c}, {})", arg(&a)))
                    }
                    _ => {
                        out.extend(a);
                        return;
                    }
                }
            }
            "mathaccent" => {
                // `\mathaccent"705E x`: the last three digits name the font and the sign.
                let code = format!("{:04X}", self.x.number());
                let a = self.math_arg();
                call(names::get("accent-code", &code[1..]).unwrap_or("hat"), &[&a])
            }
            "qedhere" => {
                self.qed_here = true;
                return;
            }
            "&" | "$" | "#" | "_" => Piece::new(K::Id, format!("\\{n}")),
            "%" => Piece::new(K::Id, "%"),
            _ if names::is("drawing", n) => {
                let i = self.drawing(n, pos);
                self.hold(i)
            }
            _ if names::known_environment(n) => {
                self.math_env(n, pos, out);
                return;
            }
            _ if names::is("unit", n) => {
                out.extend(names::get("unit", n).unwrap_or(n).chars().map(|c| Piece::new(K::Id, c)));
                return;
            }
            _ => match names::skipped(n) {
                Some(spec) => {
                    self.read(spec);
                    return;
                }
                None => {
                    let i = self.unconverted(&format!("\\{n}"), format!("\\{n}"), pos);
                    self.hold(i)
                }
            },
        };
        if !(p.s.is_empty() && matches!(p.k, K::Empty | K::Id)) {
            out.push(p);
        }
    }

    /// Tokens as text for the writer: where it is held.
    fn hold_text(&mut self, v: &[Token]) -> String {
        let v = self.as_text(|p| p.inlines_from(v));
        self.held.push(v);
        (self.held.len() - 1).to_string()
    }

    fn math_env(&mut self, name: &str, pos: Pos, out: &mut Vec<Piece>) {
        let base = name.trim_end_matches('*');
        let p = match base {
            "matrix" | "pmatrix" | "bmatrix" | "Bmatrix" | "vmatrix" | "Vmatrix" | "smallmatrix" | "psmallmatrix"
            | "bsmallmatrix" => {
                if name.ends_with('*') {
                    self.x.opt();
                }
                let g = grid(self.math_list(End::Env));
                let d = match base {
                    "pmatrix" | "psmallmatrix" => "",
                    "bmatrix" | "bsmallmatrix" => "delim: \"[\", ",
                    "Bmatrix" => "delim: \"{\", ",
                    "vmatrix" => "delim: \"|\", ",
                    "Vmatrix" => "delim: \"‖\", ",
                    _ => "delim: #none, ",
                };
                mat(g, d)
            }
            "cases" | "dcases" | "numcases" => cases(grid(self.math_list(End::Env)), ""),
            "rcases" | "drcases" => cases(grid(self.math_list(End::Env)), "reverse: #true, "),
            "array" | "subarray" | "tabular" => {
                self.x.opt();
                let spec = self.x.arg();
                let spec = self.columns(&spec);
                let inner = self.math_list(End::Env);
                let g = grid(inner.clone());
                let wide = g.iter().map(Vec::len).max().unwrap_or(0);
                let mut o = String::from("delim: #none, ");
                let h: Vec<String> = g
                    .iter()
                    .enumerate()
                    .filter(|(i, r)| *i > 0 && r.iter().flatten().any(|p| p.k == K::HLine))
                    .map(|(i, _)| i.to_string())
                    .collect();
                let v: Vec<String> = spec.lines.iter().filter(|&&l| l > 0 && l < wide).map(usize::to_string).collect();
                let list = |v: &[String]| if v.len() == 1 { v[0].clone() } else { format!("({})", v.join(", ")) };
                match (h.is_empty(), v.is_empty()) {
                    (true, true) => {}
                    (true, false) => o.push_str(&format!("augment: #(vline: {}), ", list(&v))),
                    (false, true) => o.push_str(&format!("augment: #(hline: {}), ", list(&h))),
                    (false, false) => o.push_str(&format!("augment: #(hline: {}, vline: {}), ", list(&h), list(&v))),
                }
                if spec.align.iter().all(|a| *a == 'l') && !spec.align.is_empty() {
                    o.push_str("align: #left, ");
                } else if spec.align.iter().all(|a| *a == 'r') && !spec.align.is_empty() {
                    o.push_str("align: #right, ");
                }
                let mut p = mat(g, &o);
                p.inner = inner;
                p
            }
            "aligned" | "alignedat" | "split" | "gathered" | "align" | "alignat" | "gather" | "eqnarray" | "multlined"
            | "lgathered" | "rgathered" | "multline" | "equation" | "flalign" | "dmath" | "math" | "displaymath"
            | "IEEEeqnarray" | "IEEEeqnarraybox" | "subequations" => {
                self.x.opt();
                if base.ends_with("at") || base.starts_with("IEEE") {
                    self.x.arg();
                }
                let mut inner = self.math_list(End::Env);
                if base == "eqnarray" || base.starts_with("IEEE") {
                    let mut n = 0;
                    inner.retain(|p| {
                        n = if p.k == K::Break { 0 } else { n + usize::from(p.k == K::Align) };
                        !(p.k == K::Align && n == 2)
                    });
                }
                while inner.last().is_some_and(|p| p.k == K::Break) {
                    inner.pop();
                }
                // Labels and tags act on the formula around it.
                let (marks, inner): (Vec<Piece>, Vec<Piece>) =
                    inner.into_iter().partition(|p| matches!(p.k, K::Label | K::Tag | K::NoNumber));
                if base == "equation" || base == "math" || base == "displaymath" || base == "dmath" || base == "subequations" {
                    out.extend(marks);
                    out.extend(inner);
                    return;
                }
                let mut p = Piece::new(K::Rows, "");
                // `\intertext` gets a row of its own.
                for i in inner {
                    let between = i.k == K::Between;
                    p.inner.push(if between { Piece::new(K::Hash, held(i.s.parse().unwrap_or(0))) } else { i });
                    p.inner.extend(between.then(|| Piece::new(K::Break, "\\")));
                }
                out.push(p);
                out.extend(marks);
                return;
            }
            "minipage" | "center" | "gmatrix" | "scriptsize" | "small" | "footnotesize" => {
                self.x.opt();
                if base == "minipage" {
                    self.x.arg();
                }
                let v = self.math_list(End::Env);
                out.extend(v);
                return;
            }
            _ => {
                let src = self.env_source(name);
                let i = self.unconverted(name, src, pos);
                self.hold(i)
            }
        };
        out.push(p);
    }
}
