//! `tabular` and its relatives.

use std::rc::Rc;

use crate::text::{color, length_of, only_space, Blk, End, Inl, Parser};
use crate::token::{Cat, Pos, Tok, Token};

/// A column specification.
#[derive(Debug, Default, Clone)]
pub struct Columns {
    /// `l`, `c` or `r` for each column.
    pub align: Vec<char>,
    /// A fixed width, from `p{3cm}`; `1fr` for tabularx's `X`.
    pub width: Vec<Option<String>>,
    /// The column boundaries that have a rule.
    pub lines: Vec<usize>,
    /// What `>{..}`, `<{..}` and `@{..}` put before and after each cell.
    pub around: Vec<(Vec<Token>, Vec<Token>)>,
}

#[derive(Debug, Clone, Default)]
pub struct Cell {
    pub body: Vec<Blk>,
    pub cols: usize,
    pub rows: usize,
    pub align: Option<char>,
    pub fill: Option<String>,
    /// The rows of a `\multirow{-2}` go up from this cell.
    pub up: bool,
}

/// A horizontal rule above row `y`, over columns `from..to`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub y: usize,
    pub from: usize,
    pub to: usize,
    pub heavy: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Table {
    pub cols: Columns,
    pub rows: Vec<Vec<Cell>>,
    pub rules: Vec<Rule>,
    /// A smaller text size, as a factor.
    pub size: Option<&'static str>,
}

/// How wide the line is in em, about.
fn line(v: &[Inl]) -> f64 {
    let letters = |s: &str| s.chars().map(letter).sum::<f64>();
    v.iter()
        .map(|i| match i {
            Inl::Text(s) | Inl::Code(s) => letters(s),
            Inl::Space(_) | Inl::Nbsp => 0.3,
            Inl::Math(m) => formula(m),
            Inl::Styled(_, v) | Inl::Jump { body: v, .. } | Inl::Link { body: v, .. } => line(v),
            Inl::Ref { labels, .. } => labels.len() as f64,
            Inl::Cite { keys, .. } => 2.0 * keys.len() as f64,
            _ => 0.0,
        })
        .sum()
}

fn letter(c: char) -> f64 {
    match c {
        'i' | 'j' | 'l' | 't' | 'f' | 'r' | '.' | ',' | ':' | ';' | '(' | ')' | '\'' | ' ' => 0.33,
        'm' | 'w' | 'A'..='Z' | '%' | '=' | '+' => 0.75,
        _ => 0.5,
    }
}

/// The length of the word, the number, the text in quotes or the sign that `s` starts with.
fn token(s: &str) -> usize {
    let run = |f: fn(char) -> bool| s.find(|c| !f(c)).unwrap_or(s.len());
    match s.chars().next() {
        Some('"') => s[1..].find('"').map_or(s.len(), |i| i + 2),
        Some(c) => run(|c| c.is_alphabetic() || c == '.').max(run(|c| c.is_ascii_digit() || c == '.')).max(c.len_utf8()),
        None => 0,
    }
}

/// The length of the bracket that `s` starts with, both signs included.
fn group(s: &str) -> Option<usize> {
    let mut depth = 0;
    let (end, _) = s.char_indices().find(|&(_, c)| {
        depth += i32::from(c == '(') - i32::from(c == ')');
        depth <= 0
    })?;
    (end > 0).then_some(end + 1)
}

fn formula(m: &str) -> f64 {
    let (mut width, mut index, mut rest) = (0.0, 0f64, m);
    while let Some(c) = rest.chars().next() {
        if c == '_' || c == '^' {
            // One above the other.
            rest = &rest[1..];
            let len = group(rest).unwrap_or_else(|| token(rest));
            index = index.max(0.7 * formula(rest[..len].trim_matches(['(', ')'])));
            rest = &rest[len..];
            continue;
        }
        width += std::mem::take(&mut index);
        let (name, after) = rest.split_at(token(rest));
        rest = after;
        width += match (c, group(rest).filter(|_| c.is_alphabetic() && name.len() > 1)) {
            (_, Some(len)) => {
                let inside = formula(&rest[1..len - 1]);
                rest = &rest[len..];
                if name == "frac" { inside / 2.0 } else { inside }
            }
            (' ' | '&' | '\\', _) => 0.0,
            ('=' | '<' | '>', _) => 1.2,
            _ if c.is_alphabetic() => 0.6,
            _ => name.chars().map(letter).sum(),
        };
    }
    width + index
}

fn block(b: &Blk) -> f64 {
    match b {
        Blk::Par(v) => v.split(|i| matches!(i, Inl::Break)).map(line).fold(0.0, f64::max),
        Blk::Table(t) => {
            let (own, others) = t.widths(f64::INFINITY);
            own + others
        }
        Blk::Aligned(_, v) => v.iter().map(block).fold(0.0, f64::max),
        _ => 0.0,
    }
}

impl Table {
    /// The width in em of the columns that have one of their own, and of the others, a guess from their letters. A cell
    /// over half as wide as the text around the table doesn't count, as it wraps, nor does a `\multicolumn`.
    pub fn widths(&self, column: f64) -> (f64, f64) {
        let own = |w: &String| {
            let unit = w.find(|c: char| c.is_ascii_alphabetic() || c == '%').unwrap_or(w.len());
            let em = match &w[unit..] {
                "cm" => 2.6,
                "mm" => 0.26,
                "in" => 6.6,
                "pt" => 0.09,
                "em" => 1.0,
                "%" => column / 100.0,
                _ => 0.0,
            };
            w[..unit].parse().unwrap_or(0.0) * em
        };
        let own: Vec<Option<f64>> = self.cols.width.iter().map(|w| w.as_ref().map(own)).collect();
        let mut widest = vec![0f64; self.cols.align.len()];
        for row in &self.rows {
            let mut x = 0;
            for c in row {
                let own = c.body.iter().map(block).fold(0.0, f64::max);
                if let Some(w) = widest.get_mut(x).filter(|_| c.align.is_none() && own < column / 2.0) {
                    *w = w.max(own);
                }
                x += c.cols.max(1);
            }
        }
        let others = widest.iter().enumerate().filter(|(x, _)| !matches!(own.get(*x), Some(Some(_))));
        (own.iter().flatten().sum(), others.map(|(_, w)| w + 1.0).sum())
    }

    fn append(&mut self, mut part: Table) {
        let y = self.rows.len();
        self.rows.append(&mut part.rows);
        self.rules.extend(part.rules.into_iter().map(|r| Rule { y: r.y + y, ..r }));
    }

    /// Moves what stands in the last of the rows of a `\multirow{-2}` to the first.
    fn turn_up(&mut self) {
        let start = |row: &[Cell], i: usize| row[..i].iter().map(|c| c.cols).sum::<usize>();
        for y in 0..self.rows.len() {
            for i in 0..self.rows[y].len().min(MAX_COLUMNS) {
                let to = (y + 1).saturating_sub(self.rows[y][i].rows);
                if !self.rows[y][i].up || to == y {
                    continue;
                }
                let (x, cols) = (start(&self.rows[y], i), self.rows[y][i].cols);
                let above = &self.rows[to];
                // The empty cells above it, which can be more than one below a `\\multicolumn`.
                let from = (0..above.len().min(MAX_COLUMNS)).find(|j| start(above, *j) == x);
                let end = from.and_then(|j| (j..above.len()).find(|k| start(above, k + 1) >= x + cols));
                let fits = |j: usize, k: usize| {
                    start(above, k + 1) == x + cols && above[j..=k].iter().all(|c| c.body.is_empty() && c.rows == 1)
                };
                if let Some((j, k)) = from.zip(end).filter(|(j, k)| fits(*j, *k)) {
                    let empty = Cell { cols, rows: 1, fill: self.rows[y][i].fill.clone(), ..Cell::default() };
                    let cell = std::mem::replace(&mut self.rows[y][i], empty);
                    self.rows[to].splice(j..=k, [cell]);
                } else {
                    self.rows[y][i].rows = 1;
                }
            }
        }
    }
}

const MAX_COLUMNS: usize = 200;

impl Parser<'_> {
    /// Reads a column specification.
    pub fn columns(&mut self, spec: &[Token]) -> Columns {
        self.x.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.x.r.push_all(spec);
        let mut c = Columns::default();
        // From `>{\centering}`, for the next column.
        let mut side = None;
        let mut before: Vec<Token> = Vec::new();
        while let Some(t) = self.x.next() {
            let ch = match t.tok {
                Tok::Stop => break,
                // From `\newcolumntype`.
                Tok::Ch(ch, _) if self.x.is_macro(&format!("column@{ch}")) => {
                    self.x.r.push(Token::cs(&format!("column@{ch}")));
                    continue;
                }
                Tok::Ch(ch, _) if c.align.len() < MAX_COLUMNS => ch,
                _ => continue,
            };
            let (align, width) = match ch {
                'l' | 'c' | 'r' | 'L' | 'C' | 'R' => (ch.to_ascii_lowercase(), None),
                'S' | 'd' | 'D' => {
                    self.read(if ch == 'D' { "mmm" } else { "o" });
                    ('c', None)
                }
                'X' | 'Y' | 'Z' => {
                    self.x.opt();
                    ('l', Some("1fr".into()))
                }
                'p' | 'm' | 'b' | 'w' | 'W' => {
                    let w = self.read(if matches!(ch, 'w' | 'W') { "mA" } else { "A" });
                    ('l', length_of(&w))
                }
                '|' => {
                    c.lines.push(c.align.len());
                    continue;
                }
                '@' | '!' | '<' | '>' => {
                    let mut g = self.x.arg();
                    if let Some(i) = g.iter().position(|t| t.is_cs("extracolsep")) {
                        let end = g[i..].iter().position(|t| t.cat() == Some(Cat::Close)).map_or(g.len(), |n| i + n + 1);
                        g.drain(i..end);
                    }
                    let has = |n: &str| g.iter().any(|t| t.is_cs(n));
                    if matches!(ch, '!' | '@') && (has("vrule") || has("vline")) {
                        c.lines.push(c.align.len());
                        continue;
                    }
                    if ch == '>' {
                        side = if has("centering") { Some('c') } else { has("raggedleft").then_some('r') };
                        let place = ["centering", "raggedleft", "raggedright", "arraybackslash"];
                        g.retain(|t| !place.iter().any(|n| t.is_cs(n)));
                        before.extend(g);
                    } else if ch == '<' || self.shows(&g) {
                        c.around.last_mut().map_or(&mut before, |a| &mut a.1).extend(g);
                    }
                    continue;
                }
                '*' => {
                    let n = self.x.name_arg().parse().unwrap_or(1).min(MAX_COLUMNS);
                    let sub = self.x.arg();
                    for _ in 0..n {
                        self.x.count(sub.len() as u64);
                        if self.x.over.is_some() {
                            break;
                        }
                        self.x.r.push_all(&sub);
                    }
                    continue;
                }
                ch if ch.is_ascii_alphabetic() => {
                    self.x.group();
                    self.x.report.add("unconverted", format!("The column type `{ch}`"), t.pos);
                    ('l', None)
                }
                _ => continue,
            };
            c.align.push(side.take().unwrap_or(align));
            c.width.push(width);
            c.around.push((std::mem::take(&mut before), Vec::new()));
        }
        c.lines.dedup();
        c
    }

    /// Whether text between columns is more than space.
    fn shows(&mut self, g: &[Token]) -> bool {
        self.inlines_from(g).iter().any(|i| match i {
            Inl::Text(t) => !t.trim().is_empty(),
            Inl::Math(m) => !only_space(m),
            i => !matches!(i, Inl::Space(_) | Inl::Nbsp | Inl::Gap(_) | Inl::Fill | Inl::Break),
        })
    }

    /// The rows of a table up to the end of its environment.
    pub fn table(&mut self, name: &str) -> Table {
        let base = name.trim_end_matches('*');
        if matches!(base, "tabularx" | "tabulary" | "xltabular") || name == "tabular*" {
            self.x.arg();
        }
        self.x.opt();
        if matches!(base, "tabu" | "longtabu") && self.x.keyword(&["to", "spread"]).is_some() {
            self.x.length();
        }
        let spec = if base == "tblr" { Vec::new() } else { self.x.arg() };
        let mut t = Table { cols: self.columns(&spec), size: self.size, ..Table::default() };
        let mut row: Vec<Cell> = Vec::new();
        let mut fill = None;
        let mut x = 0;
        let mut parts: Vec<(Rc<str>, Table)> = Vec::new();
        self.multirow = None;
        let outer = self.cell_after.take();
        loop {
            let mut cell = Cell { cols: 1, rows: 1, ..Cell::default() };
            self.cell_start(&mut t, &mut fill, row.is_empty(), &mut parts);
            // Tables of many cells take far more memory than their tokens.
            self.x.count(40);
            self.x.open_group();
            let empty =
                |t: &Token| matches!(t.tok, Tok::Ch(_, Cat::Align) | Tok::End(_)) || t.is_cs("\\") || t.is_cs("multicolumn");
            if let Some(next) = self.x.next() {
                let around = t.cols.around.get(x).filter(|_| !empty(&next));
                self.x.r.push(next);
                if let Some((before, after)) = around {
                    self.x.r.push_all(before);
                    self.cell_after = Some(after.clone()).filter(|a| !a.is_empty());
                }
            }
            let mut body = self.flow(End::Cell);
            self.x.close_group();
            self.cell_after = None;
            if let Some(c) = self.multicolumn.take() {
                // What follows it in the cell comes after its content.
                let mut rest = std::mem::replace(&mut body, c.body);
                if let (Some(Blk::Par(a)), Some(Blk::Par(b))) = (body.last_mut(), rest.first_mut()) {
                    a.append(b);
                    rest.remove(0);
                }
                body.extend(rest);
                cell.cols = c.cols;
                cell.align = c.align;
                (cell.rows, cell.up) = (c.rows, c.up);
            }
            if let Some((n, up)) = self.multirow.take() {
                (cell.rows, cell.up) = (n, up);
            }
            if let Some(f) = self.cell_fill.take() {
                cell.fill = Some(f);
            }
            if cell.fill.is_none() {
                cell.fill.clone_from(&fill);
            }
            cell.body = body;
            x += cell.cols;
            let ended = self.cell_end.take();
            match ended.as_deref() {
                Some("&") => row.push(cell),
                Some("\\") => {
                    // `\\` with nothing before it is only space.
                    if !row.is_empty() || !cell.body.is_empty() || t.cols.align.len() == 1 {
                        row.push(cell);
                        t.rows.push(std::mem::take(&mut row));
                    }
                    fill = None;
                    x = 0;
                }
                _ => {
                    if !(row.is_empty() && cell.body.is_empty()) {
                        row.push(cell);
                        t.rows.push(row);
                    }
                    break;
                }
            }
        }
        self.cell_after = outer;
        // The running heads and feet of a longtable: the first head and the last foot stay.
        let has = |n: &str| parts.iter().any(|p| &*p.0 == n);
        let (more_heads, more_feet) = (has("endfirsthead"), has("endlastfoot"));
        let mut whole = Table::default();
        let mut foot = Table::default();
        for (name, part) in parts {
            match &*name {
                "endhead" if more_heads => {}
                "endfoot" if more_feet => {}
                "endfoot" | "endlastfoot" => foot = part,
                _ => whole.append(part),
            }
        }
        whole.append(Table { rows: t.rows, rules: t.rules, ..Table::default() });
        whole.append(foot);
        (t.rows, t.rules) = (whole.rows, whole.rules);
        t.turn_up();
        let wide = t.rows.iter().map(|r| r.iter().map(|c| c.cols).sum::<usize>()).max().unwrap_or(1);
        if wide > MAX_COLUMNS {
            let what = format!("The columns of a table after number {MAX_COLUMNS} were left out");
            self.x.report.add("dropped", what, Pos::NONE);
        }
        while t.cols.align.len() < wide.min(MAX_COLUMNS) {
            t.cols.align.push('l');
            t.cols.width.push(None);
        }
        t
    }

    /// Rules and other things before a cell's content; `first` in its row.
    fn cell_start(&mut self, t: &mut Table, fill: &mut Option<String>, first: bool, parts: &mut Vec<(Rc<str>, Table)>) {
        loop {
            self.x.skip_spaces();
            let Some(tok) = self.x.next() else { return };
            let name = if let Tok::Cs(n) = &tok.tok { n.clone() } else { "".into() };
            // The arguments, and whether the line is a thick one.
            let (spec, heavy) = match &*name {
                "hline" | "firsthline" | "lasthline" if first => ("-", false),
                "midrule" | "hdashline" if first => ("o", false),
                "toprule" | "bottomrule" | "thickhline" | "Hline" if first => ("o", true),
                "Xhline" if first => ("m", true),
                "specialrule" if first => ("mmm", false),
                "cline" | "cmidrule" | "cdashline" | "Cline" => {
                    self.read("opo");
                    let r = self.x.name_arg();
                    let (a, b) = r.split_once('-').unwrap_or((&r, &r));
                    if let (Ok(a @ 1..), Ok(b)) = (a.trim().parse::<usize>(), b.trim().parse::<usize>()) {
                        t.rules.extend((b >= a).then_some(Rule { y: t.rows.len(), from: a - 1, to: b, heavy: false }));
                    }
                    continue;
                }
                "rowcolor" => {
                    self.x.opt();
                    *fill = color(&self.x.name_arg());
                    self.read("oo");
                    continue;
                }
                "addlinespace" | "morecmidrules" | "noalign" | "tabucline" => {
                    self.read(if matches!(&*name, "noalign" | "tabucline") { "om" } else { "o" });
                    continue;
                }
                "endhead" | "endfirsthead" | "endfoot" | "endlastfoot" => {
                    let (rows, rules) = (std::mem::take(&mut t.rows), std::mem::take(&mut t.rules));
                    parts.push((name, Table { rows, rules, ..Table::default() }));
                    continue;
                }
                "par" | "centering" | "raggedright" | "arraybackslash" => continue,
                _ => return self.x.r.push(tok),
            };
            self.read(spec);
            let r = Rule { y: t.rows.len(), from: 0, to: usize::MAX, heavy };
            if t.rules.last() != Some(&r) {
                t.rules.push(r);
            }
        }
    }

    pub fn read_multicolumn(&mut self) {
        let n = self.x.name_arg().parse::<usize>().unwrap_or(1).clamp(1, MAX_COLUMNS);
        let spec = self.x.arg();
        let spec = self.columns(&spec);
        let a = self.x.arg();
        self.multirow = None;
        let body = self.blocks_from(&a);
        let (rows, up) = self.multirow.take().unwrap_or((1, false));
        self.multicolumn = Some(Cell { body, cols: n, rows, align: spec.align.first().copied(), fill: None, up });
    }

    /// `\multirow`, or `\multirowcell`, which has no `width`.
    pub fn read_multirow(&mut self, width: bool) -> Vec<Blk> {
        self.x.opt();
        let n = self.x.name_arg();
        let up = n.starts_with('-');
        let n = n.trim_start_matches('-').parse::<usize>().unwrap_or(1).clamp(1, 500);
        self.x.opt();
        if width {
            self.x.arg();
        }
        self.x.opt();
        let a = self.x.arg();
        self.multirow = Some((n, up));
        let b = self.blocks_from(&a);
        self.multirow = Some((n, up));
        b
    }
}
