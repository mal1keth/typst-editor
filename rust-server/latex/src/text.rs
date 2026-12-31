//! The document outside formulas: LaTeX commands and environments to a small document tree.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;
use std::time::Instant;

use crate::expand::{key_values, Expander};
use crate::front::Front;
use crate::math::Eq;
use crate::names;
use crate::project::Project;
use crate::symbols::{symbol, Kind};
use crate::table::{Cell, Table};
use crate::token::{plain, source, Cat, Pos, Tok, Token};
use crate::{Error, Limits};

mod algorithm;
mod command;
mod environment;
mod known;
mod list;
mod tree;

use known::listing_math;
pub use known::{accent, color, length, length_of, number_text};
pub use tree::*;

/// Where a run of text ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    Brace,
    Env,
    Stop,
    Item,
    Cell,
    File,
    Dollar,
    /// `\right`
    Right,
}

#[derive(Debug, Clone, Default)]
struct Algo {
    indent: usize,
    /// How many lines there are so far.
    lines: usize,
    /// In an argument, where a comment ends no line.
    inside: bool,
    /// algorithm2e, whose blocks are arguments.
    e2: bool,
}

#[derive(Clone)]
pub struct Parser<'a> {
    pub x: Expander<'a>,
    pub limits: Limits,
    pub depth: u32,
    pub display: bool,
    /// How many `array`s the formula is in here.
    pub arrays: u32,
    pub held: Vec<Vec<Inl>>,
    pub operators: BTreeMap<String, String>,
    pub targets: Vec<Target>,
    pub label_of: HashMap<String, usize>,
    /// The first target of the text being read; a label of an earlier one can be used again.
    first_target: usize,
    /// What `\label` names now.
    pub cur: Option<usize>,
    pub front: Front,
    pub qed_here: bool,
    pub size: Option<&'static str>,
    /// What `\footnotetext` says for each `\footnotemark` read, and how many marks it has.
    marks: Vec<(Vec<Blk>, usize)>,
    /// Those that have no text yet, by their number as written.
    open_marks: HashMap<String, Vec<usize>>,
    /// The group just read ended with a paragraph's end, or with a line break.
    par_ended: bool,
    line_ended: bool,
    pub cell_end: Option<String>,
    pub multicolumn: Option<Cell>,
    /// How many rows, and whether they go up from here.
    pub multirow: Option<(usize, bool)>,
    /// What the column adds after a cell.
    pub cell_after: Option<Vec<Token>>,
    pub cell_fill: Option<String>,
    /// Theorems of thm-restate, by the command that repeats them, and how many tokens each took.
    again: HashMap<String, (Vec<Blk>, u64)>,
    /// The marks of `escapeinside` in listings.
    escape: Option<(String, String)>,
    /// Short form, long form, and whether it was used yet.
    acronyms: HashMap<String, (Vec<Token>, Vec<Token>, bool)>,
    /// `mathescape` of listings.
    math_escape: bool,
    /// Citation keys used.
    cited: HashSet<String>,
    /// The floats around this place, and whether each has its caption.
    captions: Vec<(usize, bool)>,
    in_float: bool,
    in_heading: Option<usize>,
    sub_equation: Option<usize>,
    algo: Option<Algo>,
    /// The numbered lists around the text: the number of the item, and its label.
    lists: Vec<(usize, String)>,
    /// From `\setcounter` inside a list.
    enum_start: Option<usize>,
    enum_last: usize,
    /// Why an image can't be shown and how many pages it has, by file.
    images: HashMap<u16, (Option<String>, Option<usize>)>,
    /// After `\\begin{document}`; a subfile has another one.
    begun: bool,
    /// The files read before that, and later those that print nothing.
    silent: HashSet<u16>,
    /// What is read now is the text of the page, where a file can stay a file.
    page: bool,
    /// The file whose abstract is the paper's.
    summary_from: Option<u16>,
    bib_files: Vec<String>,
    /// Entries written in the document itself.
    pub bib_own: Vec<crate::bib::Entry>,
    /// The entries of lists of references: key, and whether the author is known.
    listed: Vec<(String, bool)>,
    /// The document's bibliography, once it is read.
    bib: Option<Rc<[crate::bib::Entry]>>,
    bib_style: String,
    cite_all: bool,
    class: Class,
    saw_bibliography: bool,
}

/// How many files that started are looked through for the one that ends.
const MOST_OPEN: usize = 100;

/// Text being put together: finished blocks and the open paragraph.
#[derive(Default)]
pub struct Flow {
    pub blocks: Vec<Blk>,
    pub line: Vec<Inl>,
    /// The font in force, and where in `line` it starts.
    set: Vec<Style>,
    from: usize,
    /// The fonts to go back to at each `\endgroup`.
    groups: Vec<Vec<Style>>,
    /// Set by `\centering`, for the rest of the group.
    centered: bool,
    stepped: bool,
    /// `\newpage` and the like, if the paragraph ends here: how much of `line` comes before, and whether
    /// it ends the page or only the column.
    page_end: Option<(usize, bool)>,
    /// Where files start (true) and end: how much of `line` comes before, then how many of `blocks`.
    in_line: Vec<(usize, u16, bool)>,
    files: Vec<(usize, u16, bool)>,
}

impl Flow {
    fn change(&mut self, f: impl FnOnce(&mut Vec<Style>)) {
        self.settle();
        f(&mut self.set);
    }

    /// Wraps what the font in force applies to.
    fn settle(&mut self) {
        if !self.set.is_empty() && self.from < self.line.len() {
            let v = self.line.split_off(self.from);
            let v = styled(&self.set, v);
            self.line.extend(v);
        }
        self.from = self.line.len();
    }

    pub fn par(&mut self) {
        self.settle();
        let line = std::mem::take(&mut self.line);
        self.from = 0;
        // A file that starts or ends within the paragraph stays part of the text around it.
        let blank = |i: &Inl| matches!(i, Inl::Space(_) | Inl::Break);
        let last = line.iter().rposition(|i| !blank(i)).map_or(0, |i| i + 1);
        let first = line.iter().position(|i| !blank(i)).unwrap_or(0);
        let (before, after): (Vec<_>, Vec<_>) =
            self.in_line.drain(..).filter(|m| m.0 <= first || m.0 >= last).partition(|m| m.0 <= first);
        self.files.extend(before.into_iter().map(|m| (self.blocks.len(), m.1, m.2)));
        let page_end = self.page_end.take().filter(|(from, _)| line.iter().skip(*from).all(blank));
        let v = sized(tidy(line));
        if !v.is_empty() {
            self.blocks.push(Blk::Par(v));
        }
        match (page_end, self.blocks.last_mut()) {
            (Some((_, page)), Some(Blk::PageEnd(p))) => *p |= page,
            (Some((_, page)), _) => self.blocks.push(Blk::PageEnd(page)),
            _ => {}
        }
        self.files.extend(after.into_iter().map(|m| (self.blocks.len(), m.1, m.2)));
    }

    fn block(&mut self, b: Blk) {
        self.par();
        self.blocks.push(b);
    }

    fn text(&mut self, c: char) {
        ligature(self.open_text(), c);
    }

    /// The text at the end. Only text of the same font run is joined, so `settle` can cut between.
    fn open_text(&mut self) -> &mut String {
        if self.line.len() == self.from || !matches!(self.line.last(), Some(Inl::Text(_))) {
            self.line.push(Inl::Text(String::new()));
        }
        match self.line.last_mut() {
            Some(Inl::Text(s)) => s,
            _ => unreachable!("just made sure"),
        }
    }

    pub fn word(&mut self, w: &str) {
        self.open_text().push_str(w);
    }

    fn math(&mut self, m: String) {
        if !m.is_empty() {
            self.line.push(Inl::Math(m));
        }
    }

    fn link(&mut self, url: String, body: Vec<Inl>) {
        if url.is_empty() {
            self.line.extend(body);
        } else {
            self.line.push(Inl::Link { url, body });
        }
    }

    pub fn space(&mut self, newline: bool) {
        match self.line.last_mut() {
            None => {}
            Some(Inl::Space(n)) => *n |= newline,
            Some(Inl::Break) => {}
            _ => self.line.push(Inl::Space(newline)),
        }
    }

    /// Adds blocks from a group: one paragraph stays part of this one.
    pub fn add(&mut self, blocks: Vec<Blk>) {
        let n = blocks.len();
        for (i, b) in blocks.into_iter().enumerate() {
            match b {
                Blk::Par(v) => {
                    if i > 0 {
                        self.par();
                    }
                    self.line.extend(v);
                    if i + 1 < n {
                        self.par();
                    }
                }
                b => {
                    let mut b = vec![b];
                    if !self.set.is_empty() {
                        restyle(&self.set, &mut b);
                    }
                    self.par();
                    self.blocks.extend(b);
                }
            }
        }
    }

    fn done(self) -> Vec<Blk> {
        self.with_files(|_, body| body)
    }

    /// The blocks, with what `wrap` makes of those that are a whole file.
    fn with_files(mut self, mut wrap: impl FnMut(u16, Vec<Blk>) -> Vec<Blk>) -> Vec<Blk> {
        self.par();
        let text = |b: &Blk| matches!(b, Blk::Par(v) if !v.iter().all(|i| matches!(i, Inl::Image(_) | Inl::Space(_))));
        let centered = self.centered && self.blocks.iter().any(text);
        if !self.files.is_empty() {
            let mut out: Vec<Blk> = Vec::new();
            let mut open: Vec<(u16, usize)> = Vec::new();
            let mut files = std::mem::take(&mut self.files).into_iter().peekable();
            for (i, b) in std::mem::take(&mut self.blocks).into_iter().map(Some).chain([None]).enumerate() {
                while let Some((_, id, start)) = files.next_if(|f| f.0 <= i) {
                    if start {
                        open.push((id, out.len()));
                    } else if let Some(n) = (open.len().saturating_sub(MOST_OPEN)..open.len()).rfind(|n| open[*n].0 == id) {
                        // Files that didn't end before this one weren't whole.
                        let body = out.split_off(open[n].1);
                        open.truncate(n);
                        out.extend(wrap(id, body));
                    }
                }
                out.extend(b);
            }
            self.blocks = out;
        }
        if centered {
            return vec![Blk::Aligned("center", self.blocks)];
        }
        self.blocks
    }
}

/// TeX's input ligatures: dashes and quotes.
fn ligature(s: &mut String, c: char) {
    let last = s.chars().next_back();
    let joined = match (last, c) {
        (Some('-'), '-') => '–',
        (Some('–'), '-') => '—',
        (Some('‘'), '`') => '“',
        (Some('’'), '\'') => '”',
        (Some('?'), '`') => '¿',
        (Some('!'), '`') => '¡',
        (_, '`') => {
            s.push('‘');
            return;
        }
        (_, '\'') => {
            s.push('’');
            return;
        }
        (_, '"') => {
            s.push('”');
            return;
        }
        _ => {
            s.push(c);
            return;
        }
    };
    s.pop();
    s.push(joined);
}

fn styled(set: &[Style], mut v: Vec<Inl>) -> Vec<Inl> {
    if v.iter().all(|i| matches!(i, Inl::Space(_) | Inl::Break | Inl::Nbsp | Inl::Fill | Inl::Gap(_))) {
        return v;
    }
    for s in set.iter().rev() {
        let Style::Size(_) = s else {
            v = vec![Inl::Styled(s.clone(), v)];
            continue;
        };
        // What has a size of its own keeps it.
        let has = |i: &Inl| matches!(i, Inl::Styled(Style::Size(_), _));
        let parts = v.chunk_by(|a, b| has(a) == has(b));
        let wrapped = parts.flat_map(|p| {
            let blank = |i: &Inl| matches!(i, Inl::Space(_) | Inl::Break);
            let Some(from) = p.iter().position(|i| !blank(i)).filter(|_| !has(&p[0])) else { return p.to_vec() };
            let to = p.iter().rposition(|i| !blank(i)).map_or(from, |i| i + 1);
            [&p[..from], &[Inl::Styled(s.clone(), p[from..to].to_vec())], &p[to..]].concat()
        });
        v = wrapped.collect();
    }
    v
}

fn restyle(set: &[Style], blocks: &mut [Blk]) {
    for b in blocks {
        match b {
            Blk::Par(v) => {
                let old = std::mem::take(v);
                *v = styled(set, old);
            }
            Blk::List { items, .. } => {
                let set: Vec<Style> = set.iter().filter(|s| !matches!(s, Style::Size(_))).cloned().collect();
                items.iter_mut().for_each(|i| restyle(&set, &mut i.body));
            }
            Blk::Quote(v) | Blk::Aligned(_, v) | Blk::File(_, v) => restyle(set, v),
            _ => {}
        }
    }
}

/// `\appendix` letters what follows it, but in Typst only to the end of its file. So it goes before
/// the file that it starts, and a file with it further on stays in the text unless it is the last.
fn appendix_first(v: Vec<Blk>, last: bool) -> Vec<Blk> {
    let n = v.len();
    let mut out = Vec::new();
    for (i, b) in v.into_iter().enumerate() {
        let Blk::File(id, body) = b else {
            out.push(b);
            continue;
        };
        let last = last && i + 1 == n;
        let mut body = appendix_first(body, last);
        if matches!(body.first(), Some(Blk::Appendix)) {
            out.push(body.remove(0));
        }
        if last || !body.iter().any(|b| matches!(b, Blk::Appendix)) {
            out.push(Blk::File(id, body));
        } else {
            out.extend(body);
        }
    }
    out
}

/// Takes `list` to where the document has its bibliography.
fn put_references(blocks: &mut Vec<Blk>, list: &mut Option<Vec<Blk>>) {
    for i in 0..blocks.len() {
        match &mut blocks[i] {
            Blk::Bibliography => drop(blocks.splice(i..=i, list.take().unwrap_or_default())),
            Blk::File(_, body) => put_references(body, list),
            _ => {}
        }
        if list.is_none() {
            return;
        }
    }
}

/// What has been read, and the parser as that ends.
pub type Parsed<'a> = (Parser<'a>, Result<Document, Error>);

/// Reads the document `main`.
pub fn parse(project: &Project, main: u16, limits: Limits, start: Instant) -> Parsed<'_> {
    let mut p = Parser {
        x: Expander::new(project, limits, start),
        limits,
        depth: 0,
        display: false,
        arrays: 0,
        held: Vec::new(),
        operators: BTreeMap::new(),
        targets: Vec::new(),
        label_of: HashMap::new(),
        first_target: 0,
        cur: None,
        front: Front::default(),
        qed_here: false,
        size: None,
        marks: Vec::new(),
        open_marks: HashMap::new(),
        par_ended: false,
        line_ended: false,
        cell_end: None,
        multicolumn: None,
        multirow: None,
        cell_after: None,
        cell_fill: None,
        again: HashMap::new(),
        escape: None,
        acronyms: HashMap::new(),
        math_escape: false,
        cited: HashSet::new(),
        captions: Vec::new(),
        in_float: false,
        in_heading: None,
        sub_equation: None,
        algo: None,
        lists: Vec::new(),
        enum_start: None,
        enum_last: 0,
        images: HashMap::new(),
        begun: false,
        silent: HashSet::new(),
        page: false,
        summary_from: None,
        bib_files: Vec::new(),
        bib_own: Vec::new(),
        listed: Vec::new(),
        bib: None,
        bib_style: String::new(),
        cite_all: false,
        class: Class::default(),
        saw_bibliography: false,
    };
    let doc = p.whole(main);
    (p, doc)
}

impl<'a> Parser<'a> {
    /// The file `id` that no document reads, as if it stood at the end of this one.
    pub fn unread(&self, id: u16, limits: Limits) -> Parsed<'a> {
        let mut p = self.clone();
        (p.limits, p.x.limits, p.x.r.read, p.x.expansions) = (limits, limits, 0, 0);
        p.first_target = p.targets.len();
        p.cur = None;
        p.x.r.opened.clear();
        p.silent = HashSet::from([id]);
        let mut doc = match p.whole(id) {
            Ok(doc) => doc,
            e => return (p, e),
        };
        // There is no front for these here.
        let front = std::mem::take(&mut doc.front);
        let mut top = vec![vec![Inl::Styled(Style::Strong, front.title)]];
        top.extend(front.authors.into_iter().map(|a| [a.name, vec![Inl::Space(false), Inl::Text(a.email)]].concat()));
        top.extend(front.places.into_iter().map(|p| p.1).chain([front.date]));
        let top = top.into_iter().map(Blk::Par).chain(front.summary).chain([Blk::Par(front.keywords)]);
        doc.blocks.splice(0..0, top.filter(|b| !matches!(b, Blk::Par(v) if plain_text(v).trim().is_empty())));
        (p, Ok(doc))
    }

    fn whole(&mut self, main: u16) -> Result<Document, Error> {
        self.x.r.push_file(main, self.x.project.text(main));
        let blocks = self.flow(End::File);
        let doc = self.finish(blocks, main);
        self.x.over.map_or(Ok(doc), |why| Err(Error::Limit(why)))
    }

    fn finish(&mut self, blocks: Vec<Blk>, main: u16) -> Document {
        let blocks = environment::loose_captions(blocks, &self.targets);
        let mut blocks = appendix_first(blocks, true);
        // The references of a paper that came with only its .bbl.
        let has_bib = !self.bib_files.is_empty() && self.bib_files.iter().all(|f| self.x.project.find(f, &["bib"]).is_some());
        if self.bib.is_none() && !has_bib && self.listed.is_empty() && self.bib_own.is_empty() {
            let stem = self.x.project.path(main).rsplit_once('.').map(|(s, _)| s.to_owned()).unwrap_or_default();
            let bbl = self.x.project.find(&stem, &["bbl"]).or_else(|| {
                // The only one. With several documents it may be another's, but versions of a paper share it.
                let p = self.x.project;
                let ours = self.saw_bibliography || !self.bib_files.is_empty() || p.documents.len() == 1;
                let mut all = p.all_with_ext("bbl").filter(|_| ours);
                let first = all.next();
                first.filter(|_| all.next().is_none())
            });
            if let Some(id) = bbl {
                let text = self.x.project.text(id);
                if text.contains("\\entry{") {
                    self.bib_files.push(self.x.project.path(id).to_owned());
                } else {
                    self.x.r.push_file(id, text);
                    let list = self.flow(End::File);
                    if !self.listed.is_empty() {
                        let mut list = Some(list);
                        put_references(&mut blocks, &mut list);
                        blocks.extend(list.into_iter().flatten());
                    }
                }
            }
        }
        let style = !self.listed.is_empty() || self.bib_style.contains("nat") && !self.bib_style.contains("unsrt");
        self.class.author_year |= style && self.x.packages.contains("natbib") && !self.x.packages.contains("numbers");
        let mut within = HashSet::new();
        for (k, c) in [("equation", "equation"), ("figure", "figure"), ("table", "table")] {
            if self.x.counters_within.get(k).is_some_and(|w| w == "section" || w == "chapter") {
                within.insert(c);
            }
        }
        if let Some(b) = self.x.body_of("theequation") {
            if source(b).contains("\\thesection") {
                within.insert("equation");
            }
        }
        if self.class.chapters {
            within.extend(["equation", "figure", "table"]);
        }
        let names: Vec<String> = self.x.theorems.keys().cloned().collect();
        let mut theorems = HashMap::new();
        for n in names {
            let t = self.x.theorems[&n].clone();
            let title = self.inlines_from(&t.title);
            // Follow shared counters to the one that owns the numbers.
            let mut counter = n.clone();
            let mut inside = t.within.clone();
            for _ in 0..10 {
                match self.x.theorems.get(&counter).and_then(|t| t.shares.clone()) {
                    Some(s) if s != counter => {
                        if let Some(o) = self.x.theorems.get(&s) {
                            inside = inside.or_else(|| o.within.clone());
                        }
                        counter = s;
                    }
                    _ => break,
                }
            }
            inside = inside.or_else(|| self.x.counters_within.get(&counter).cloned());
            let within = inside.is_some_and(|w| matches!(w.as_str(), "section" | "chapter" | "subsection"))
                || counter == "section"
                || counter == "subsection";
            theorems.insert(
                n,
                TheoremName {
                    name: plain_text(&title),
                    counter,
                    numbered: t.numbered,
                    upright: matches!(t.style.as_str(), "definition" | "remark"),
                    within,
                },
            );
        }
        if self.class.section_numbering.is_none() {
            if let Some(b) = self.x.body_of("thesection") {
                let s = source(b);
                self.class.section_numbering = Some(if s.contains("Roman") {
                    "I.A.1"
                } else if s.contains("Alph") {
                    "A.1"
                } else {
                    "1.1"
                });
            }
        }
        let mut files = self.bib_files.clone();
        let mut cited = std::mem::take(&mut self.cited);
        let mut more_bib = Vec::new();
        let bib = match self.bib.take() {
            Some(bib) => {
                if !bib.is_empty() {
                    bib.iter().for_each(|e| _ = cited.remove(&e.key));
                    files.retain(|f| self.x.project.find(f, &["bib", "bbl"]).is_some());
                    if !cited.is_empty() {
                        more_bib = self.bibliography(&files, &cited, false);
                    }
                }
                bib
            }
            None if !self.listed.is_empty() => Rc::default(),
            None => self.bibliography(&files, &cited, self.cite_all).into(),
        };
        self.bib = Some(bib.clone());
        let front = std::mem::take(&mut self.front);
        self.front.image_dirs = front.image_dirs.clone();
        let mut pictures: Vec<u16> = std::mem::take(&mut self.images).into_keys().collect();
        pictures.sort_unstable();
        let opened = self.x.r.opened.iter().copied();
        let mut inside: Vec<u16> = opened.filter(|id| !self.silent.contains(id) && self.x.project.typ(*id).is_some()).collect();
        inside.sort_unstable();
        Document {
            pictures,
            blocks,
            front,
            targets: self.targets.clone(),
            label_of: self.label_of.clone(),
            held: self.held.clone(),
            operators: self.operators.clone(),
            theorems,
            report: std::mem::take(&mut self.x.report),
            bib,
            more_bib,
            marks: self.marks.clone(),
            listed: self.listed.clone(),
            main,
            inside,
            cite_all: self.cite_all,
            class: Class { page: self.x.page.clone(), ..self.class.clone() },
            within,
        }
    }

    pub fn new_target(&mut self, kind: TargetKind) -> usize {
        self.targets.push(Target { kind, labels: Vec::new() });
        self.targets.len() - 1
    }

    /// `\label{name}`: names what was numbered last.
    pub fn label(&mut self, name: &str, pos: Pos) {
        let name = name.trim();
        if name.is_empty() {
            return;
        }
        let t = match self.cur {
            Some(t) => t,
            None => {
                let t = self.new_target(TargetKind::Nothing);
                self.cur = Some(t);
                t
            }
        };
        self.label_for(name, t, pos);
    }

    fn label_for(&mut self, name: &str, t: usize, pos: Pos) {
        if self.label_of.get(name).is_some_and(|t| *t >= self.first_target) {
            self.x.report.add("label", format!("The label `{name}` is used twice; references go to the first"), pos);
            return;
        }
        self.label_of.insert(name.to_owned(), t);
        self.targets[t].labels.push(name.to_owned());
    }

    pub fn unconverted(&mut self, what: &str, src: String, pos: Pos) -> Inl {
        let kind = if what.starts_with('\\') { "command" } else { "environment" };
        self.x.report.add("unconverted", format!("The {kind} `{what}`"), pos);
        Inl::Unconverted(src)
    }

    /// Tokens as running text.
    pub fn inlines_from(&mut self, tokens: &[Token]) -> Vec<Inl> {
        no_size(flatten(self.blocks_from(tokens)))
    }

    pub fn blocks_from(&mut self, tokens: &[Token]) -> Vec<Blk> {
        self.x.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.x.r.push_all(tokens);
        self.x.open_group();
        let v = self.flow(End::Stop);
        self.x.close_group();
        v
    }

    pub fn inline_arg(&mut self) -> Vec<Inl> {
        let a = self.x.arg();
        if let [t] = &a[..] {
            if t.cat() == Some(Cat::Math) {
                // `\UNTIL $x$` without braces: the formula goes on after the command.
                self.x.r.push(t.clone());
                return Vec::new();
            }
        }
        self.inlines_from(&a)
    }

    /// Reads the one command waiting (for a text command used in a formula).
    pub fn one_command(&mut self) -> Vec<Inl> {
        let mut f = Flow::default();
        if let Some(t) = self.x.next() {
            self.step(&t, &mut f, End::Stop);
        }
        flatten(f.done())
    }

    /// Text up to `end`.
    pub fn flow(&mut self, end: End) -> Vec<Blk> {
        let around = std::mem::replace(&mut self.page, end == End::File);
        let v = self.flow_here(end);
        self.page = around;
        v
    }

    /// The same for an environment that is part of the page when the text around it is.
    fn flow_here(&mut self, end: End) -> Vec<Blk> {
        self.depth += 1;
        let mut f = Flow::default();
        if self.depth > self.limits.depth && end != End::File {
            f.line.extend(self.too_deep(end));
            self.depth -= 1;
            return f.done();
        }
        while let Some(t) = self.next_here() {
            if end == End::Cell && self.close_cell(&t) {
                continue;
            }
            match &t.tok {
                Tok::Ch(_, Cat::Close) => {
                    if end == End::Brace {
                        break;
                    }
                    if end == End::Cell {
                        self.x.r.push(t);
                        break;
                    }
                    continue;
                }
                Tok::Ch(_, Cat::Align) if end == End::Cell => {
                    self.cell_end = Some("&".into());
                    break;
                }
                Tok::Cs(n) if end == End::Cell && matches!(&**n, "\\" | "tabularnewline" | "cr") => {
                    self.x.star();
                    self.x.opt();
                    self.cell_end = Some("\\".into());
                    break;
                }
                Tok::Cs(n) if end == End::Item && matches!(&**n, "item" | "bibitem" | "harvarditem") => {
                    self.x.r.push(t);
                    break;
                }
                Tok::End(n) => match end {
                    End::Env | End::Cell => break,
                    End::Item | End::Brace => {
                        self.x.r.push(t);
                        break;
                    }
                    End::File if &**n == "document" => {
                        self.x.r.clear();
                        break;
                    }
                    _ => continue,
                },
                Tok::Stop => {
                    if end != End::Stop {
                        self.x.r.push(t);
                    }
                    break;
                }
                Tok::File(start) => {
                    f.settle();
                    if !start && f.in_line.last() == Some(&(f.line.len(), t.pos.file, true)) {
                        self.silent.insert(t.pos.file);
                    }
                    f.in_line.push((f.line.len(), t.pos.file, *start));
                    continue;
                }
                _ => {}
            }
            self.step(&t, &mut f, end);
        }
        self.depth -= 1;
        self.line_ended = matches!(f.line.iter().rfind(|i| !matches!(i, Inl::Space(_))), Some(Inl::Break));
        self.par_ended = f.line.is_empty() && matches!(f.blocks.last(), Some(Blk::Par(_)));
        f.with_files(|id, body| {
            if !body.is_empty() {
                return vec![Blk::File(id, body)];
            }
            self.silent.insert(id);
            // `\input{abstract}`: its text has gone to the front of the paper.
            if self.summary_from.take_if(|from| *from == id).is_some() {
                self.front.summary = vec![Blk::File(id, std::mem::take(&mut self.front.summary))];
            }
            body
        })
    }

    fn next_here(&mut self) -> Option<Token> {
        self.x.marks = self.page;
        let t = self.x.next();
        self.x.marks = false;
        t
    }

    /// Puts what the column adds before `t` when that ends a cell.
    pub fn close_cell(&mut self, t: &Token) -> bool {
        let ends = matches!(&t.tok, Tok::Ch(_, Cat::Align) | Tok::End(_))
            || matches!(&t.tok, Tok::Cs(n) if matches!(&**n, "\\" | "tabularnewline" | "cr"));
        let Some(after) = self.cell_after.take_if(|_| ends) else { return false };
        self.x.r.push(t.clone());
        self.x.r.push_all(&after);
        true
    }

    /// Nested too deeply: the rest of the group as it is written, read without going deeper.
    pub fn too_deep(&mut self, end: End) -> Option<Inl> {
        let mut v = Vec::new();
        let mut depth = 0u32;
        while let Some(t) = self.x.raw() {
            let (opens, closes) = match &t.tok {
                Tok::Ch(_, Cat::Open) => (true, false),
                Tok::Ch(_, Cat::Close) => (false, true),
                Tok::Cs(n) => (matches!(&**n, "begin" | "left"), matches!(&**n, "end" | "right" | "]" | ")")),
                _ => (false, false),
            };
            let name = if let Tok::Cs(n) = &t.tok { &**n } else { "" };
            let done = depth == 0
                && match end {
                    End::Brace => t.cat() == Some(Cat::Close),
                    End::Dollar => t.cat() == Some(Cat::Math) || matches!(name, "]" | ")"),
                    End::Right => name == "right",
                    End::Env | End::Cell | End::Item => name == "end",
                    End::Stop | End::File => false,
                };
            if done || t.tok == Tok::Stop {
                if end == End::Item || t.tok == Tok::Stop && end != End::Stop {
                    self.x.r.push(t);
                } else if name == "end" {
                    self.x.arg();
                }
                break;
            }
            depth = (depth + u32::from(opens)).saturating_sub(u32::from(closes));
            v.push(t);
        }
        let pos = v.first()?.pos;
        self.x.report.add("unconverted", "Something is nested too deeply to convert".into(), pos);
        Some(Inl::Unconverted(source(&v)))
    }

    fn step(&mut self, t: &Token, f: &mut Flow, end: End) {
        match &t.tok {
            Tok::Ch(c, k) => match k {
                Cat::Letter | Cat::Other => f.text(*c),
                Cat::Space => f.space(*c == '\n'),
                Cat::Tie => f.line.push(Inl::Nbsp),
                Cat::Sub | Cat::Sup => f.word(&c.to_string()),
                Cat::Open => {
                    self.x.open_group();
                    let size = self.size;
                    let v = self.flow(End::Brace);
                    self.size = size;
                    self.x.close_group();
                    // `{}` keeps `-{}-` apart and ends a command.
                    if v.is_empty() {
                        f.settle();
                    }
                    f.add(v);
                    if self.par_ended {
                        f.par();
                    } else if self.line_ended {
                        f.line.push(Inl::Break);
                    }
                }
                Cat::Math => {
                    let second = self.x.r.raw();
                    match second {
                        Some(s) if s.cat() == Some(Cat::Math) => self.display_env("$$", f),
                        s => {
                            if let Some(s) = s {
                                self.x.r.push(s);
                            }
                            let m = self.inline_math();
                            f.math(m);
                        }
                    }
                }
                Cat::Close | Cat::Align | Cat::Param => {}
            },
            Tok::Cs(n) => {
                let n = n.clone();
                self.command(&n, t.pos, f, end);
            }
            Tok::Begin(n) => {
                let n = n.clone();
                self.environment(&n, t.pos, f);
            }
            Tok::End(_) | Tok::Stop | Tok::File(_) => {}
        }
    }
}
