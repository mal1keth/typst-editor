//! `tabular` and its relatives.

use crate::text::{color, length_of, Blk, End, Parser};
use crate::token::{Pos, Tok, Token};

/// A column specification.
#[derive(Debug, Default, Clone)]
pub struct Columns {
    /// `l`, `c` or `r` for each column.
    pub align: Vec<char>,
    /// A fixed width, from `p{3cm}`; `1fr` for tabularx's `X`.
    pub width: Vec<Option<String>>,
    /// The column boundaries that have a rule.
    pub lines: Vec<usize>,
}

#[derive(Debug, Clone, Default)]
pub struct Cell {
    pub body: Vec<Blk>,
    pub cols: usize,
    pub rows: usize,
    pub align: Option<char>,
    pub fill: Option<String>,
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

const MAX_COLUMNS: usize = 200;

impl Parser<'_> {
    /// Reads a column specification.
    pub fn columns(&mut self, spec: &[Token]) -> Columns {
        self.x.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.x.r.push_all(spec);
        let mut c = Columns::default();
        // From `>{\centering}`, for the next column.
        let mut side = None;
        while let Some(t) = self.x.next() {
            let ch = match t.tok {
                Tok::Stop => break,
                Tok::Ch(ch, _) if c.align.len() < MAX_COLUMNS => ch,
                _ => continue,
            };
            let (align, width) = match ch {
                'l' | 'c' | 'r' | 'L' | 'C' | 'R' => (ch.to_ascii_lowercase(), None),
                'S' | 'd' | 'D' => {
                    self.read(if ch == 'D' { "mmm" } else { "o" });
                    ('c', None)
                }
                'X' | 'Y' | 'Z' => ('l', Some("1fr".into())),
                'p' | 'm' | 'b' | 'w' | 'W' => {
                    let w = self.read(if matches!(ch, 'w' | 'W') { "mA" } else { "A" });
                    ('l', length_of(&w))
                }
                '|' => {
                    c.lines.push(c.align.len());
                    continue;
                }
                '@' | '!' | '<' | '>' => {
                    let g = self.x.arg();
                    let has = |n: &str| g.iter().any(|t| t.is_cs(n));
                    if ch == '!' && has("vrule") {
                        c.lines.push(c.align.len());
                    }
                    if ch == '>' {
                        side = if has("centering") { Some('c') } else { has("raggedleft").then_some('r') };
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
                _ => continue,
            };
            c.align.push(side.take().unwrap_or(align));
            c.width.push(width);
        }
        c.lines.dedup();
        c
    }

    /// The rows of a table up to the end of its environment.
    pub fn table(&mut self, name: &str) -> Table {
        let base = name.trim_end_matches('*');
        if matches!(base, "tabularx" | "tabulary" | "xltabular") || name == "tabular*" {
            self.x.arg();
        }
        self.x.opt();
        let spec = if base == "tblr" { Vec::new() } else { self.x.arg() };
        let mut t = Table { cols: self.columns(&spec), size: self.size, ..Table::default() };
        let mut row: Vec<Cell> = Vec::new();
        let mut fill = None;
        let mut cells = 0usize;
        self.multirow = None;
        loop {
            let mut cell = Cell { cols: 1, rows: 1, ..Cell::default() };
            self.cell_start(&mut t, &mut fill, row.is_empty());
            self.x.open_group();
            let mut body = self.flow(End::Cell);
            self.x.close_group();
            if let Some(c) = self.multicolumn.take() {
                body = c.body;
                cell.cols = c.cols;
                cell.align = c.align;
                cell.rows = c.rows;
            }
            if let Some(n) = self.multirow.take() {
                cell.rows = n;
            }
            if let Some(f) = self.cell_fill.take() {
                cell.fill = Some(f);
            }
            if cell.fill.is_none() {
                cell.fill.clone_from(&fill);
            }
            cell.body = body;
            cells += 1;
            let ended = self.cell_end.take();
            match ended.as_deref() {
                Some("&") if cells < 100_000 => row.push(cell),
                Some("\\") => {
                    // `\\` with nothing before it is only space.
                    if !row.is_empty() || !cell.body.is_empty() || t.cols.align.len() == 1 {
                        row.push(cell);
                        t.rows.push(std::mem::take(&mut row));
                    }
                    fill = None;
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
        let wide = t.rows.iter().map(|r| r.iter().map(|c| c.cols).sum::<usize>()).max().unwrap_or(1);
        while t.cols.align.len() < wide.min(MAX_COLUMNS) {
            t.cols.align.push('l');
            t.cols.width.push(None);
        }
        t
    }

    /// Rules and other things before a cell's content; `first` in its row.
    fn cell_start(&mut self, t: &mut Table, fill: &mut Option<String>, first: bool) {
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
                "par" | "endhead" | "endfirsthead" | "endfoot" | "endlastfoot" | "centering" | "raggedright"
                | "arraybackslash" => continue,
                _ => return self.x.r.push(tok),
            };
            self.read(spec);
            let r = Rule { y: t.rows.len(), from: 0, to: usize::MAX, heavy };
            if !t.rules.iter().rev().take_while(|o| o.y == r.y).any(|o| *o == r) {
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
        let rows = self.multirow.take().unwrap_or(1);
        self.multicolumn = Some(Cell { body, cols: n, rows, align: spec.align.first().copied(), fill: None });
    }

    pub fn read_multirow(&mut self) -> Vec<Blk> {
        self.x.opt();
        let n = self.x.name_arg().trim_start_matches('-').parse::<usize>().unwrap_or(1).clamp(1, 500);
        self.x.opt();
        self.x.arg();
        self.x.opt();
        let a = self.x.arg();
        self.multirow = Some(n);
        let b = self.blocks_from(&a);
        self.multirow = Some(n);
        b
    }
}
