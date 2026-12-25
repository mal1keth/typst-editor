//! What each command in a formula becomes.

use std::collections::HashSet;
use std::sync::LazyLock;

use super::*;

const BUILT_IN: &[&str] = &[
    "arccos", "arcsin", "arctan", "arg", "cos", "cosh", "cot", "coth", "csc", "csch", "ctg", "deg", "det", "dim", "exp", "gcd",
    "lcm", "hom", "id", "im", "inf", "ker", "lg", "lim", "liminf", "limsup", "ln", "log", "max", "min", "mod", "Pr", "sec",
    "sech", "sin", "sinc", "sinh", "sup", "tan", "tanh", "tg", "tr",
];
const WITH_LIMITS: &[&str] = &["det", "gcd", "lcm", "inf", "lim", "liminf", "limsup", "max", "min", "Pr", "sup"];

/// The first part of every name the symbols come out as.
static SIGNS: LazyLock<HashSet<&str>> =
    LazyLock::new(|| crate::symbols::SYMBOLS.values().filter_map(|(t, _)| t.split(['.', '(']).next()).collect());

/// Whether the name means something in Typst's formulas.
pub fn reserved(name: &str) -> bool {
    SIGNS.contains(name) || BUILT_IN.contains(&name) || names::is("taken", name) || names::is("typst", name)
}

/// Names a `#let` for an operator must not take.
fn taken(name: &str) -> bool {
    name.chars().count() < 2
        || !name.chars().all(|c| c.is_ascii_alphabetic())
        || reserved(name)
        || (name.len() == 2 && name.chars().all(|c| c.is_ascii_uppercase()) && name.as_bytes()[0] == name.as_bytes()[1])
}

impl Parser<'_> {
    fn operator(&mut self, name: &str) -> Option<Piece> {
        // Not there for its own text: a definition can't use itself.
        let o = self.x.operators.remove(name)?;
        let ps = self.math_tokens(&o.text);
        self.x.operators.insert(name.to_owned(), o.clone());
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

    pub(super) fn math_command(&mut self, n: &str, pos: Pos, out: &mut Vec<Piece>) {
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
}
