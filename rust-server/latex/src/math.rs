//! Formulas. Reading them comes with a later part; until then they stay marked, as LaTeX.

use crate::text::{End, Inl, Parser};
use crate::token::{source, Cat, Pos, Token};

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

/// Stands for held content number `i` until the writer fills it in.
pub fn held(i: usize) -> String {
    format!("\u{e000}{i}\u{e001}")
}

impl Parser<'_> {
    pub fn inline_math(&mut self) -> String {
        self.too_deep(End::Dollar).map_or(String::new(), |i| self.hold(i))
    }

    pub fn math_from(&mut self, tokens: &[Token]) -> String {
        self.left(source(tokens), Pos::NONE)
    }

    pub fn math_from_text(&mut self, n: &str, pos: Pos) -> String {
        self.left(format!("\\{n}"), pos)
    }

    pub fn display_math(&mut self, env: &str) -> Vec<Eq> {
        let i = self.too_deep(if env == "$$" || env == "[" { End::Dollar } else { End::Env });
        if env == "$$" {
            if let Some(t) = self.x.raw().filter(|t| t.cat() != Some(Cat::Math)) {
                self.x.r.push(t);
            }
        }
        let rows = i.map(|i| self.hold(i)).into_iter().collect();
        vec![Eq { rows, labels: Vec::new(), numbered: false, tag: None, before: None, target: None }]
    }

    fn left(&mut self, src: String, pos: Pos) -> String {
        let i = self.unconverted("formula", src, pos);
        self.hold(i)
    }

    fn hold(&mut self, i: Inl) -> String {
        self.held.push(vec![i]);
        held(self.held.len() - 1)
    }
}
