//! The document tree the parser builds and the writer reads.

use super::*;
use crate::page::Page;

#[derive(Debug, Clone, PartialEq)]
pub enum Style {
    Strong,
    Emph,
    Mono,
    Sans,
    SmallCaps,
    Underline,
    Strike,
    Super,
    Sub,
    Highlight,
    Color(String),
    /// The size of text that stands alone.
    Size(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefKind {
    /// `\ref`: the number alone.
    Number,
    Equation,
    /// `\cref`, `\autoref`: the name and the number.
    Named,
    Page,
    Name,
}

#[derive(Debug, Clone)]
pub enum Inl {
    Text(String),
    /// A space; true where the source had a line end.
    Space(bool),
    Nbsp,
    Math(String),
    Display(Vec<Eq>),
    Styled(Style, Vec<Inl>),
    Ref {
        labels: Vec<String>,
        kind: RefKind,
        pos: Pos,
    },
    Cite {
        keys: Vec<String>,
        /// From names.txt: "prose" makes the author's name part of the sentence. Empty for `\cite`.
        form: &'static str,
        /// What goes before and after the number.
        notes: Box<[Vec<Inl>; 2]>,
        pos: Pos,
    },
    Link {
        url: String,
        body: Vec<Inl>,
    },
    /// A link to a label of this document.
    Jump {
        label: String,
        body: Vec<Inl>,
    },
    Note(Vec<Blk>),
    /// A `\footnotemark`: the number of its note in `Document::marks`.
    Mark(usize),
    Code(String),
    Image(Box<Image>),
    Break,
    Fill,
    Gap(String),
    /// Where the labels of a target that is nothing in itself go.
    Anchor(usize),
    /// LaTeX that stays as it is.
    Unconverted(String),
    /// Blocks where only running text was expected.
    Blocks(Vec<Blk>),
}

#[derive(Debug, Clone)]
pub struct Image {
    pub path: String,
    pub width: Option<String>,
    pub height: Option<String>,
    /// The page of a PDF, and how many it has.
    pub page: usize,
    pub pages: Option<usize>,
    /// Degrees, clockwise.
    pub turn: i32,
    /// None when the file can be shown; otherwise why not.
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloatKind {
    Figure,
    Table,
    Algorithm,
    Listing,
}

#[derive(Debug, Clone)]
pub struct Item {
    pub label: Option<Vec<Inl>>,
    pub body: Vec<Blk>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ListKind {
    Bullets,
    /// Typst's numbering pattern, when it isn't "1.", and the first number.
    Numbers(Option<String>, usize),
    Terms,
}

#[derive(Debug, Clone)]
pub enum Blk {
    Par(Vec<Inl>),
    Head {
        level: usize,
        title: Vec<Inl>,
        target: usize,
    },
    List {
        kind: ListKind,
        items: Vec<Item>,
    },
    Float {
        kind: FloatKind,
        body: Vec<Blk>,
        caption: Option<Vec<Inl>>,
        target: usize,
        wide: bool,
        /* `[H]` */ here: bool,
    },
    /// A caption inside a float that holds several figures.
    Caption {
        text: Vec<Inl>,
        target: usize,
    },
    Part {
        body: Vec<Blk>,
        caption: Option<Vec<Inl>>,
        target: usize,
        width: Option<String>,
    },
    Mini {
        body: Vec<Blk>,
        width: Option<String>,
    },
    Table(Table),
    Verbatim {
        lang: String,
        text: String,
    },
    Quote(Vec<Blk>),
    Theorem {
        env: String,
        title: Option<Vec<Inl>>,
        body: Vec<Blk>,
        target: usize,
    },
    Proof {
        title: Option<Vec<Inl>>,
        body: Vec<Blk>,
    },
    Aligned(&'static str, Vec<Blk>),
    Boxed {
        title: Option<Vec<Inl>>,
        body: Vec<Blk>,
    },
    /// Starts an algorithm's line, this deep.
    Line(usize),
    Steps(Vec<Blk>),
    Bibliography,
    References(Vec<Reference>),
    Appendix,
    Outline,
    /// The end of the page (true) or of the column.
    PageEnd(bool),
    /// What a file holds that the document reads.
    File(u16, Vec<Blk>),
}

#[derive(Debug, Clone)]
pub struct Reference {
    pub key: String,
    pub author: Vec<Inl>,
    pub year: Vec<Inl>,
    pub body: Vec<Inl>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TargetKind {
    Section {
        numbered: bool,
        title: String,
    },
    Equation,
    Float(FloatKind),
    Part,
    Theorem(String),
    /// Something Typst can't refer to: what the reference reads.
    Text(String),
    Nothing,
}

#[derive(Debug, Clone)]
pub struct Target {
    pub kind: TargetKind,
    pub labels: Vec<String>,
}

pub struct Document {
    pub blocks: Vec<Blk>,
    pub front: Front,
    pub targets: Vec<Target>,
    pub label_of: HashMap<String, usize>,
    pub held: Vec<Vec<Inl>>,
    pub operators: BTreeMap<String, String>,
    pub theorems: HashMap<String, TheoremName>,
    pub report: crate::Report,
    /// The files of the pictures in the document.
    pub pictures: Vec<u16>,
    pub bib: Rc<[crate::bib::Entry]>,
    /// The entries that only this file cites, when no document reads it.
    pub more_bib: Vec<crate::bib::Entry>,
    /// What `\footnotetext` says for each `\footnotemark`, and how many marks it has.
    pub marks: Vec<(Vec<Blk>, usize)>,
    pub listed: Vec<(String, bool)>,
    pub main: u16,
    /// Files with text that are read where they can't be files of their own.
    pub inside: Vec<u16>,
    pub cite_all: bool,
    pub class: Class,
    /// Counters that restart with each section.
    pub within: HashSet<&'static str>,
}

#[derive(Debug, Clone, Default)]
pub struct TheoremName {
    pub name: String,
    /// The environment whose counter it uses.
    pub counter: String,
    pub numbered: bool,
    pub upright: bool,
    pub within: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Class {
    pub two_columns: bool,
    pub size: Option<f64>,
    pub page: Page,
    pub chapters: bool,
    pub author_year: bool,
    pub section_numbering: Option<&'static str>,
}

impl Class {
    /// The width of the text in em, about: of a column, or of the page for what is `wide`.
    pub fn column(&self, wide: bool) -> f64 {
        72.0 * self.page.column(self.two_columns && !wide) / self.size.unwrap_or(10.0)
    }
}

/// Leaves a size only to lines that have one from end to end.
pub fn sized(v: Vec<Inl>) -> Vec<Inl> {
    fn has(i: &Inl) -> bool {
        match i {
            Inl::Space(_) | Inl::Note(_) | Inl::Mark(_) | Inl::Styled(Style::Size(_), _) => true,
            Inl::Styled(_, v) => v.iter().all(has),
            _ => false,
        }
    }
    if v.iter().all(has) {
        return v;
    }
    let mut out = Vec::new();
    for (n, line) in v.split(|i| matches!(i, Inl::Break)).enumerate() {
        out.extend((n > 0).then_some(Inl::Break));
        out.extend(if line.iter().all(has) { line.to_vec() } else { no_size(line.to_vec()) });
    }
    out
}

pub fn no_size(v: Vec<Inl>) -> Vec<Inl> {
    let plain = |i| match i {
        Inl::Styled(Style::Size(_), v) => no_size(v),
        Inl::Styled(s, v) => vec![Inl::Styled(s, no_size(v))],
        i => vec![i],
    };
    v.into_iter().flat_map(plain).collect()
}

/// Takes spaces and line breaks off both ends.
pub fn tidy(mut v: Vec<Inl>) -> Vec<Inl> {
    while v.last().is_some_and(|i| {
        matches!(i, Inl::Space(_) | Inl::Break | Inl::Nbsp | Inl::Gap(_)) || matches!(i, Inl::Text(s) if s.is_empty())
    }) {
        v.pop();
    }
    let n = v.iter().take_while(|i| matches!(i, Inl::Space(_) | Inl::Break) || matches!(i, Inl::Text(s) if s.is_empty())).count();
    v.drain(..n);
    v
}

/// Blocks as one line of text: paragraphs are joined by line breaks, other blocks by their text.
pub fn flatten(blocks: Vec<Blk>) -> Vec<Inl> {
    let mut out: Vec<Inl> = Vec::new();
    let mut rest: Vec<Blk> = Vec::new();
    for b in blocks {
        match b {
            Blk::Par(v) => {
                if !out.is_empty() {
                    out.push(Inl::Break);
                }
                out.extend(v);
            }
            Blk::Aligned(_, v) | Blk::Quote(v) | Blk::Mini { body: v, .. } => {
                let v = flatten(v);
                if !out.is_empty() && !v.is_empty() {
                    out.push(Inl::Break);
                }
                out.extend(v);
            }
            Blk::Caption { text, .. } => out.extend(text),
            Blk::PageEnd(_) => {}
            b => rest.push(b),
        }
    }
    if !rest.is_empty() {
        out.push(Inl::Blocks(rest));
    }
    out
}

/// A formula with nothing but space in it.
pub fn only_space(m: &str) -> bool {
    m.split_whitespace().all(|w| matches!(w, "quad" | "wide" | "thin" | "med" | "thick"))
}

pub fn plain_text(v: &[Inl]) -> String {
    let mut s = String::new();
    for i in v {
        match i {
            Inl::Text(t) | Inl::Code(t) => s.push_str(t),
            Inl::Space(_) | Inl::Nbsp | Inl::Break | Inl::Fill | Inl::Gap(_) => {
                if !s.ends_with(' ') {
                    s.push(' ');
                }
            }
            Inl::Math(m) if only_space(m) => s.push(' '),
            // Held content is a mark and a number.
            Inl::Math(m) => {
                let parts = m.split('\u{e000}').enumerate();
                let shown = parts.map(|(i, p)| if i == 0 { p } else { p.split_once('\u{e001}').map_or("", |p| p.1) });
                s.push_str(&shown.collect::<String>().replace(['"', '\\'], ""));
            }
            Inl::Styled(_, v) | Inl::Jump { body: v, .. } => s.push_str(&plain_text(v)),
            Inl::Link { url, body } => s.push_str(&if body.is_empty() { url.clone() } else { plain_text(body) }),
            _ => {}
        }
    }
    s.trim().to_owned()
}

pub fn count_captions(b: &[Blk]) -> usize {
    b.iter()
        .map(|b| match b {
            Blk::Caption { .. } => 1,
            Blk::Mini { body, .. } | Blk::Aligned(_, body) => count_captions(body),
            _ => 0,
        })
        .sum()
}

pub fn take_caption_target(b: &mut Vec<Blk>) -> Option<(Vec<Inl>, usize)> {
    for i in 0..b.len() {
        match &mut b[i] {
            Blk::Caption { .. } => {
                if let Blk::Caption { text, target } = b.remove(i) {
                    return Some((text, target));
                }
            }
            Blk::Mini { body, .. } | Blk::Aligned(_, body) => {
                if let Some(c) = take_caption_target(body) {
                    if body.is_empty() {
                        b.remove(i);
                    }
                    return Some(c);
                }
            }
            _ => {}
        }
    }
    None
}

pub fn take_caption(b: &mut Vec<Blk>) -> Option<Vec<Inl>> {
    take_caption_target(b).map(|c| c.0)
}
