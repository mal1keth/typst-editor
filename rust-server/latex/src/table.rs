//! `tabular` and its relatives.

use crate::text::Blk;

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
