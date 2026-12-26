//! Formulas of several rows: `align` and its relatives, matrices, `cases`.

use super::*;
use crate::table::{Cell, Columns, Rule, Table};
use crate::text::Blk;

impl Parser<'_> {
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

    pub(super) fn math_env(&mut self, name: &str, pos: Pos, out: &mut Vec<Piece>) {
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
                self.arrays += 1;
                let inner = self.math_list(End::Env);
                self.arrays -= 1;
                let g = grid(inner.clone());
                let wide = g.iter().map(Vec::len).max().unwrap_or(0);
                // Typst stops at tables that are nested deeper than a few levels.
                if let Some(t) = ruled(&g, &spec, wide).filter(|_| self.arrays < 3) {
                    out.push(self.hold(Inl::Blocks(vec![Blk::Table(t)])));
                    return;
                }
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

/// An array with lines around it or several across, which `mat` can't draw.
fn ruled(rows: &[Vec<Vec<Piece>>], spec: &Columns, wide: usize) -> Option<Table> {
    let line = |y| Rule { y, from: 0, to: wide, heavy: false };
    let mut rules = Vec::new();
    for (y, row) in rows.iter().enumerate() {
        for (x, cell) in row.iter().enumerate() {
            // One after the last row stands behind what is in it.
            let first = cell.iter().take_while(|p| p.mark()).count();
            let lines = cell.iter().enumerate().filter(|(_, p)| p.k == K::HLine);
            rules.extend(lines.map(|(i, _)| line(if x == 0 && i < first { y } else { y + 1 })));
        }
    }
    rules.dedup();
    let outer = spec.lines.iter().any(|&x| x == 0 || x >= wide) || rules.iter().any(|r| r.y == 0 || r.y == rows.len());
    if wide == 0 || !outer && rules.len() < 2 {
        return None;
    }
    let cell = |c: &Vec<Piece>| {
        let s = join(c, false);
        let body = if s.is_empty() { Vec::new() } else { vec![Blk::Par(vec![Inl::Math(s)])] };
        Cell { body, cols: 1, rows: 1, ..Cell::default() }
    };
    let align = (0..wide).map(|x| spec.align.get(x).copied().unwrap_or('c')).collect();
    let cols = Columns { align, lines: spec.lines.iter().map(|&x| x.min(wide)).collect(), ..Columns::default() };
    Some(Table { cols, rows: rows.iter().map(|r| r.iter().map(cell).collect()).collect(), rules, size: None })
}
