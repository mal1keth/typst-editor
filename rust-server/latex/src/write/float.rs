//! Figures, tables and what stands side by side in them.

use std::collections::HashSet;

use super::{brackets, indent, prose, At, Writer};
use crate::table::{Cell, Rule, Table};
use crate::text::{Blk, FloatKind, Image, Inl};

enum Unit<'b> {
    Image(&'b Image),
    Block(&'b Blk),
    Text(Vec<Inl>),
}

/// The cell of `row` over column `x`.
fn cell_at(row: &[Cell], x: usize) -> Option<&Cell> {
    let mut end = 0;
    row.iter().find(|c| {
        end += c.cols.max(1);
        end > x
    })
}

fn side(a: char) -> &'static str {
    match a {
        'c' => "center",
        'r' => "right",
        _ => "left",
    }
}

/// A Typst array.
fn array(v: &[&str]) -> String {
    match v {
        [one] => format!("({one},)"),
        _ => format!("({})", v.join(", ")),
    }
}

/// The parts of a float's body, row by row.
fn rows(body: &[Blk]) -> Vec<Vec<Unit<'_>>> {
    let mut rows: Vec<Vec<Unit>> = Vec::new();
    let mut row: Vec<Unit> = Vec::new();
    let blank = |i: &Inl| matches!(i, Inl::Space(_) | Inl::Nbsp | Inl::Gap(_) | Inl::Fill);
    for b in body {
        match b {
            Blk::Par(v) if v.iter().all(blank) => {}
            Blk::PageEnd(_) => {}
            Blk::Par(v) if v.iter().any(|i| matches!(i, Inl::Image(_))) => {
                for i in v {
                    match (i, row.last_mut()) {
                        (Inl::Image(im), _) => row.push(Unit::Image(im)),
                        (Inl::Break, _) => rows.push(std::mem::take(&mut row)),
                        (i, Some(Unit::Text(t))) => t.push(i.clone()),
                        (i, _) if blank(i) => {}
                        (i, _) => row.push(Unit::Text(vec![i.clone()])),
                    }
                }
                rows.push(std::mem::take(&mut row));
            }
            Blk::Part { .. } | Blk::Mini { .. } => row.push(Unit::Block(b)),
            b => {
                rows.push(std::mem::take(&mut row));
                rows.push(vec![if let Blk::Par(v) = b { Unit::Text(v.clone()) } else { Unit::Block(b) }]);
            }
        }
    }
    rows.push(row);
    rows.retain(|r| !r.is_empty());
    rows
}

impl Writer<'_> {
    pub(super) fn float(
        &mut self,
        kind: FloatKind,
        body: &[Blk],
        caption: Option<&[Inl]>,
        target: usize,
        wide: bool,
        floats: bool,
    ) -> String {
        let inner = self.arrange(body);
        let l = self.label(target);
        // A reference to a part needs the figure around it.
        let numbered = caption.is_some() || !l.is_empty() || body.iter().any(|b| self.has_named_part(b));
        if !numbered && !wide {
            return if inner.starts_with('[') { format!("#align(center){inner}") } else { format!("#align(center, {inner})") };
        }
        let kind = match kind {
            // Typst sees the kind of a lone image or table itself.
            FloatKind::Figure if inner.starts_with("image(") => "",
            FloatKind::Table if inner.starts_with("table(") => "",
            FloatKind::Figure => "kind: image",
            FloatKind::Table => "kind: table",
            FloatKind::Algorithm => "kind: \"algorithm\",\nsupplement: [Algorithm]",
            FloatKind::Listing => "kind: \"listing\",\nsupplement: [Listing]",
        };
        let mut a = vec![kind.to_owned()];
        if !numbered {
            a.push("numbering: none".into());
        }
        if floats || wide {
            self.now.uses.insert("floats");
            a.push("placement: auto".into());
        }
        if wide {
            a.push("scope: \"parent\"".into());
        }
        a.push(inner);
        if let Some(c) = caption {
            self.now.repeated = true;
            a.push(format!("caption: {}", brackets(self.inlines(c, At::default()).trim())));
            self.now.repeated = false;
        }
        a.retain(|a| !a.is_empty());
        format!("#figure(\n{},\n){l}", indent(&a.join(",\n"), 2))
    }

    /// The content of a float as one Typst expression: an image, a table, a grid, or `[...]`.
    pub(super) fn arrange(&mut self, body: &[Blk]) -> String {
        let rows = rows(body);
        let mut wide = rows.iter().map(Vec::len).max().unwrap_or(0);
        // Percentages say how many parts fit on a line.
        if let [row] = &rows[..] {
            let share = row.iter().filter_map(|u| match u {
                Unit::Block(Blk::Part { width, .. } | Blk::Mini { width, .. }) => width.as_deref(),
                Unit::Image(im) => im.width.as_deref(),
                _ => None,
            });
            let share: Vec<f64> = share.filter_map(|w| w.strip_suffix('%')?.parse().ok()).collect();
            if share.len() == row.len() && row.len() > 1 {
                let mean = share.iter().sum::<f64>() / share.len() as f64;
                wide = ((101.0 / mean.max(1.0)).floor() as usize).clamp(1, row.len());
            }
        }
        let wide = wide.min(6);
        let mut cells = Vec::new();
        for r in &rows {
            let alone = r.len() == 1;
            for u in r {
                // The width of a picture is a share of the line, and this cell is only a part of it.
                let share = if alone { self.share } else { (self.share * wide.max(1)).min(1000) };
                let outer = std::mem::replace(&mut self.share, share);
                let s = self.unit(u, alone || wide == 1);
                self.share = outer;
                // A row of its own spans the grid.
                cells.push(if alone && wide > 1 { format!("grid.cell(colspan: {wide}, {s})") } else { s });
            }
            if !alone && wide > 1 && rows.len() > 1 {
                cells.extend(std::iter::repeat_n("[]".to_owned(), (wide - r.len() % wide) % wide));
            }
        }
        match &cells[..] {
            [] => "[]".into(),
            [one] => one.clone(),
            _ => {
                let cols = if wide > 1 { format!("columns: {},\n", array(&vec!["1fr"; wide])) } else { String::new() };
                format!("grid(\n{}\n)", indent(&format!("{cols}gutter: 1em,\n{},", cells.join(",\n")), 2))
            }
        }
    }

    fn unit(&mut self, u: &Unit, alone: bool) -> String {
        let b = match u {
            Unit::Image(im) => return self.image(im, if alone { None } else { Some("100%") }),
            Unit::Text(v) => return format!("[{}]", self.inlines(v, At::default()).trim()),
            Unit::Block(b) => b,
        };
        match b {
            Blk::Table(t) => self.table(t),
            Blk::Steps(v) => self.steps(v),
            Blk::Mini { width: Some(_), .. } | Blk::Part { width: Some(_), .. } if self.share > 1 => {
                // Its pictures are sized by its own width.
                let outer = (self.share, self.column);
                (self.share, self.column) = (1, self.column / self.share as f64);
                let s = self.unit(u, alone);
                (self.share, self.column) = outer;
                s
            }
            Blk::Mini { body, .. } if body.iter().any(prose) => {
                let s = self.blocks(body, At::default());
                format!("[\n  #set align(start)\n{}\n]", indent(&s, 2))
            }
            Blk::Mini { body, .. } | Blk::Aligned(_, body) => self.arrange(body),
            Blk::Part { body, caption, target, .. } => {
                let inner = self.arrange(body);
                let c = caption.as_ref().map(|c| self.inlines(c, At::default()).trim().to_owned());
                let c = c.filter(|c| !c.is_empty()).map(|c| format!(", caption: [{c}]")).unwrap_or_default();
                self.now.uses.insert("parts");
                let s = format!("part({inner}{c})");
                match self.label(*target) {
                    l if l.is_empty() => s,
                    l => format!("[#{s}{l}]"),
                }
            }
            b => format!("[\n{}\n]", indent(&self.block(b, At::default()), 2)),
        }
    }

    fn has_named_part(&self, b: &Blk) -> bool {
        match b {
            Blk::Part { target, .. } => self.names.contains_key(target),
            Blk::Mini { body, .. } | Blk::Aligned(_, body) => body.iter().any(|b| self.has_named_part(b)),
            _ => false,
        }
    }

    pub(super) fn table(&mut self, t: &Table) -> String {
        let n = t.cols.align.len().max(1);
        // Pictures sized by the line, side by side in a table: equal columns, and widths within them.
        let sized = |i: &Inl| matches!(i, Inl::Image(im) if im.width.as_ref().is_some_and(|w| w.ends_with('%')));
        let pictures = t.rows.iter().flatten().flat_map(|c| &c.body).any(|b| matches!(b, Blk::Par(v) if v.iter().any(sized)));
        // A table in a cell gets the size of the one around it.
        let column = std::mem::replace(&mut self.column, f64::INFINITY);
        let room = column / self.share as f64;
        let (own, others) = t.widths(room);
        // Smaller text doesn't help much when most of it is in columns that stay as they are.
        let fit = if own < 0.7 * room { (room - own) / others } else { 1.0 };
        let outer = self.share;
        if pictures {
            self.share = (self.share * n).min(1000);
        }
        let height = t.rows.len();
        // Lay the cells out as Typst will, leaving out those a taller cell above covers.
        let mut busy: Vec<usize> = vec![0; n];
        let mut lines: Vec<String> = Vec::new();
        for (y, row) in t.rows.iter().enumerate() {
            let mut cells: Vec<String> = Vec::new();
            let mut x = 0;
            let empty = Cell { cols: 1, rows: 1, ..Cell::default() };
            for c in row.iter().chain(std::iter::repeat(&empty)) {
                if x >= n {
                    break;
                }
                let cols = c.cols.clamp(1, n - x);
                if busy[x] > 0 {
                    x += cols;
                    continue;
                }
                let cols = (0..cols).take_while(|i| busy[x + i] == 0).count();
                // A `\multirow` ends where the column has something again.
                let below =
                    t.rows[y + 1..].iter().take_while(|r| (x..x + cols).all(|x| cell_at(r, x).is_none_or(|c| c.body.is_empty())));
                let rows = c.rows.clamp(1, 1 + below.take(c.rows).count());
                let mut o = Vec::new();
                if cols > 1 {
                    o.push(format!("colspan: {cols}"));
                }
                if rows > 1 {
                    o.push(format!("rowspan: {rows}"));
                }
                if let Some(a) = c.align.filter(|a| Some(a) != t.cols.align.get(x) || cols > 1) {
                    o.push(format!("align: {}", side(a)));
                }
                o.extend(c.fill.as_ref().map(|f| format!("fill: {f}")));
                let body = brackets(&self.blocks(&c.body, At { cell: true, ..At::default() }));
                cells.push(if o.is_empty() { body } else { format!("table.cell({}){body}", o.join(", ")) });
                busy[x..x + cols].fill(rows);
                x += cols;
            }
            for b in &mut busy {
                *b = b.saturating_sub(1);
            }
            let line = cells.join(", ");
            if !self.check(line.len()) {
                break;
            }
            lines.push(line);
        }
        (self.share, self.column) = (outer, column);
        // With every line drawn, Typst's own strokes do.
        let ruled: HashSet<usize> = t.rules.iter().filter(|r| r.from == 0 && r.to >= n).map(|r| r.y).collect();
        let all_lines = height > 1 && (0..=n).all(|x| t.cols.lines.contains(&x)) && (0..=height).all(|y| ruled.contains(&y));
        let mut o: Vec<String> = Vec::new();
        o.push(if pictures {
            format!("columns: (1fr,) * {n}")
        } else if t.cols.width.iter().any(Option::is_some) {
            format!("columns: {}", array(&t.cols.width.iter().map(|w| w.as_deref().unwrap_or("auto")).collect::<Vec<_>>()))
        } else {
            format!("columns: {n}")
        });
        let sides: Vec<&str> = t.cols.align.iter().map(|a| side(*a)).collect();
        let same = sides.windows(2).all(|w| w[0] == w[1]);
        o.push(format!("align: {}", if same { sides.first().unwrap_or(&"left").to_string() } else { array(&sides) }));
        if !all_lines {
            o.push("stroke: none".into());
        }
        let mut out = vec![o.join(", ")];
        if !all_lines {
            let inside = t.cols.lines.iter().filter(|&&x| x <= n);
            out.extend(inside.map(|x| format!("table.vline(x: {x}, stroke: 0.5pt)")));
        }
        let mut rules: Vec<&Rule> = t.rules.iter().filter(|r| r.from < n && !all_lines).collect();
        rules.sort_by_key(|r| r.y);
        let mut rules = rules.into_iter().peekable();
        for y in 0..=height {
            while let Some(r) = rules.next_if(|r| r.y <= y) {
                let mut a = Vec::new();
                if r.from > 0 {
                    a.push(format!("start: {}", r.from));
                }
                if r.to < n {
                    a.push(format!("end: {}", r.to));
                }
                a.push(if r.heavy { "stroke: 0.8pt" } else { "stroke: 0.5pt" }.into());
                out.push(format!("table.hline({})", a.join(", ")));
            }
            out.extend(lines.get(y).filter(|l| !l.is_empty()).cloned());
        }
        let s = format!("table(\n{},\n)", indent(&out.join(",\n"), 2));
        let own: f64 = t.size.and_then(|z| z.strip_suffix("em")?.parse().ok()).unwrap_or(1.0);
        match own.min((fit * 20.0).floor() / 20.0).max(own.min(0.7)) {
            1.0 => s,
            size => format!("text(size: {size}em, {s})"),
        }
    }
}
