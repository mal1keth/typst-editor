//! The document tree as Typst. All escaping happens here, because it depends on what stands next
//! to the text.

mod float;
mod inline;
mod output;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;
use std::time::Instant;

use crate::math::reserved;
use crate::text::{plain_text, Blk, Document, Inl, Item, ListKind, Reference, Style, TargetKind};
use crate::token::Pos;
use crate::Limits;

pub use output::Output;

/// Where text is being written.
#[derive(Clone, Copy, Default)]
struct At {
    /// Inside `_..._` or `*...*`, which can't hold themselves.
    emph: bool,
    strong: bool,
    /// In a term, which ends at `:`.
    term: bool,
    /// Directly in the page's flow, where a figure may float over both columns.
    top: bool,
    /// Lists around this text.
    lists: usize,
    /// One of them set its own numbering, which goes for the lists in it too.
    set: bool,
    /// The mark that closes the text around this one.
    close: Option<char>,
}

/// A file of this many bytes is one whose place the reader will ask about.
const LONG: usize = 2000;

const TOO_LARGE: &str = "The converted document is too large";

/// What one pass over the document finds out.
#[derive(Default)]
struct Pass {
    /// Targets written and referred to.
    written: HashSet<usize>,
    referenced: HashSet<usize>,
    /// Keys of the entries written in lists of references.
    entries: HashSet<String>,
    bibliography: bool,
    /// Sections after `\\appendix`.
    in_appendix: HashSet<usize>,
    appendix: bool,
    /// Parts of the template that the text needs.
    uses: HashSet<&'static str>,
    /// The operators and theorem functions in the file being written, and in the whole document.
    names: HashSet<String>,
    all_names: HashSet<String>,
    notes: Vec<(&'static str, String, Pos)>,
    /// The `\footnotemark`s whose note is written.
    noted: HashSet<usize>,
    /// The text being written is a heading or a caption, which an outline repeats: no label in it.
    repeated: bool,
    /// Figures over both columns that wait for the end of the list or box they are in.
    wide: Vec<String>,
    /// Equations that got a label here, by the file they are in.
    unnamed: (String, usize),
    /// The files that another document has with another text.
    copies: Vec<String>,
    /// The LaTeX files that have a file here.
    apart: HashSet<u16>,
    /// Figure kinds of the theorems, and whether they restart with each section.
    kinds: BTreeMap<String, bool>,
    /// How often each theorem counter is used.
    counters: BTreeMap<String, usize>,
    /// The definitions of the theorem functions.
    theorems: BTreeMap<String, String>,
    /// The function for each theorem environment, and the names taken.
    functions: HashMap<String, String>,
    function_names: HashMap<String, usize>,
    /// The text of each file that the document includes, by path.
    files: BTreeMap<String, String>,
}

struct Operator {
    name: String,
    def: String,
    /// The template has another by this name, or by the name of one that it uses.
    local: bool,
}

struct Writer<'a> {
    /// What is there already.
    out: &'a Output<'a>,
    doc: &'a Document,
    /// The paths of the document's own file and of its bibliography.
    main: String,
    bib: String,
    /// Typst names for the labels of each target, and for the citation keys that have an entry.
    names: HashMap<usize, String>,
    keys: HashMap<String, String>,
    /// All of these names.
    taken: HashMap<String, usize>,
    /// The references are written out in the text, not in `references.bib`.
    own_list: bool,
    author_year: bool,
    /// The whole document is written twice: which labels are there and which are used is known only then.
    first: Rc<Pass>,
    now: Pass,
    /// The document's operators, each after those that it uses.
    operators: Vec<Operator>,
    /// The theorem counter used most.
    main_counter: Option<String>,
    /// How many columns share the line where the writer is.
    share: usize,
    start: Instant,
    limits: Limits,
    size: usize,
    over: Option<&'static str>,
}

/// `s` as a Typst label: letters, digits, `-`, `_`, `.` and `:`.
fn label_name(s: &str) -> String {
    let t: String =
        s.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':') { c } else { '-' }).collect();
    let t = t.trim_matches(['-', '.', ':']);
    if t.is_empty() {
        "x".into()
    } else {
        t.to_owned()
    }
}

/// `name`, or `name-2` and so on. `taken` has the last number of each name.
fn unique(name: String, taken: &mut HashMap<String, usize>) -> String {
    let Some(mut i) = taken.get(&name).copied() else {
        taken.insert(name.clone(), 1);
        return name;
    };
    loop {
        i += 1;
        let n = format!("{name}-{i}");
        if !taken.contains_key(&n) {
            taken.insert(name, i);
            taken.insert(n.clone(), 1);
            return n;
        }
    }
}

/// A path from the top of the project, in marks until it is known which file it stands in (`placed`).
fn path(p: &str) -> String {
    string(&format!("\u{e010}{p}\u{e011}"))
}

/// `text` with its paths as they are written in the file at `file`.
fn placed(text: &str, file: &str) -> String {
    let file = string(file);
    let dir: Vec<&str> = file[1..].split('/').collect();
    let mut parts = text.split('\u{e010}');
    let mut out = parts.next().unwrap_or_default().to_owned();
    for p in parts {
        let (to, rest) = p.split_once('\u{e011}').unwrap_or((p, ""));
        let to: Vec<&str> = to.split('/').collect();
        let same = dir[..dir.len() - 1].iter().zip(&to[..to.len() - 1]).take_while(|(a, b)| a == b).count();
        out.push_str(&"../".repeat(dir.len() - 1 - same));
        // `@` starts the name of a package.
        if out.ends_with('"') && to[same].starts_with('@') {
            out.push_str("./");
        }
        out.push_str(&to[same..].join("/"));
        out.push_str(rest);
    }
    out
}

/// The kind of list that `v` starts or ends with.
fn list_at(v: Option<&Blk>, end: bool) -> Option<std::mem::Discriminant<ListKind>> {
    match v? {
        Blk::List { kind, .. } => Some(std::mem::discriminant(kind)),
        Blk::File(_, v) => list_at(if end { v.last() } else { v.first() }, end),
        _ => None,
    }
}

pub fn string(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n").replace('\t', "\\t"))
}

fn indent(s: &str, n: usize) -> String {
    let pad = " ".repeat(n);
    let mut out = String::with_capacity(s.len());
    for (i, l) in s.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        if !l.is_empty() {
            out.push_str(&pad);
            out.push_str(l);
        }
    }
    out
}

/// `s` in square brackets, on lines of its own when it has several.
fn brackets(s: &str) -> String {
    if s.contains('\n') {
        format!("[\n{}\n]", indent(s, 2))
    } else {
        format!("[{s}]")
    }
}

/// A raw block with as many backticks as `text` needs.
fn fenced(lang: &str, text: &str) -> String {
    // Anything else could end the block.
    let lang = if lang.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '.')) { lang } else { "" };
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let f = "`".repeat(3.max(longest + 1));
    format!("{f}{lang}\n{text}\n{f}")
}

/// A paragraph of text, which stays left-aligned in a centered box.
fn prose(b: &Blk) -> bool {
    matches!(b, Blk::Par(v) if plain_text(v).chars().count() > 80 || v.iter().any(|i| matches!(i, Inl::Break)) && !v.iter().any(|i| matches!(i, Inl::Image(_))))
        || matches!(b, Blk::List { .. })
}

/// The theorem-like blocks of a kind.
fn kind_selector(kind: &str) -> String {
    format!("figure.where(kind: {})", string(kind))
}

fn theorem_function(env: &str) -> String {
    let s: String =
        env.trim_end_matches('*').chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    let s = s.trim_matches('-').to_owned();
    let s = if env.ends_with('*') { format!("{s}-unnumbered") } else { s };
    let first = s.chars().next().is_some_and(|c| c.is_ascii_alphabetic());
    if !first || reserved(&s) || s.is_empty() {
        format!("{}-block", if first { s } else { format!("theorem-{s}").trim_end_matches('-').to_owned() })
    } else {
        s
    }
}

/// What a file that no document reads takes over from the document it is converted with.
pub struct Scope {
    /// Where the document is.
    pub path: String,
    first: Rc<Pass>,
    main_counter: Option<String>,
    bib: String,
}

/// What `paper` is told of a document's numbers.
#[derive(Clone, PartialEq)]
struct Settings {
    headings: &'static str,
    /// The counters that restart with each section, as a Typst array.
    restart: String,
}

/// The words in Typst source that can be names; `rank-1` is itself and also `rank` less one.
pub(crate) fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !(c.is_alphanumeric() || c == '-')).flat_map(|w| [w, w.split('-').next().unwrap_or(w)])
}

/// The names of `all`, each after those that its definition uses.
fn in_order(all: &BTreeMap<String, String>) -> Vec<&String> {
    fn add<'d>(name: &str, all: &'d BTreeMap<String, String>, seen: &mut HashSet<&'d str>, out: &mut Vec<&'d String>) {
        let Some((name, def)) = all.get_key_value(name).filter(|d| seen.insert(d.0)) else { return };
        names_in(def).for_each(|n| add(n, all, seen, out));
        out.push(name);
    }
    let (mut seen, mut out) = (HashSet::new(), Vec::new());
    all.keys().for_each(|name| add(name, all, &mut seen, &mut out));
    out
}

/// The names that a definition uses.
fn names_in(def: &str) -> impl Iterator<Item = &str> {
    def.split('"').step_by(2).flat_map(words)
}

impl<'a> Writer<'a> {
    fn new(out: &'a Output<'a>, doc: &'a Document, limits: Limits, start: Instant) -> Writer<'a> {
        // Citation keys and labels as Typst labels.
        let mut taken = HashMap::new();
        let mut keys: HashMap<String, String> = HashMap::new();
        for k in doc.bib.iter().map(|e| &e.key).chain(doc.listed.iter().map(|(key, _)| key)) {
            if !keys.contains_key(k) {
                keys.insert(k.clone(), unique(label_name(k), &mut taken));
            }
        }
        // A label that a file has of its own isn't the one of the document around it.
        let labels = doc.targets.iter().enumerate().filter_map(|(i, t)| Some((i, t.labels.first()?)));
        let labels = labels.filter(|(i, l)| doc.label_of.get(*l).is_none_or(|t| t == i));
        let names = labels.map(|(i, l)| (i, unique(label_name(l), &mut taken))).collect();
        let with_author = doc.listed.iter().filter(|(_, author)| *author).count();
        Writer {
            out,
            doc,
            main: out.path_of(doc.main),
            bib: String::new(),
            names,
            keys,
            taken,
            own_list: !doc.listed.is_empty(),
            author_year: doc.class.author_year && (doc.listed.is_empty() || with_author * 2 > doc.listed.len()),
            first: Rc::default(),
            now: Pass::default(),
            operators: Vec::new(),
            main_counter: None,
            share: 1,
            start,
            limits,
            size: 0,
            over: None,
        }
    }

    /// Writes the document, or with a `scope` the file that no document reads. The others are in
    /// `now.files`.
    fn run(&mut self, scope: Option<&Scope>) -> (String, Settings) {
        let doc = self.doc;
        let at = At { top: true, ..At::default() };
        self.write_front();
        self.blocks(&doc.blocks, at);
        let counted = self.now.counters.iter();
        self.main_counter = counted.max_by_key(|(c, n)| (matches!(c.as_str(), "theorem" | "thm"), **n)).map(|(c, _)| c.clone());
        let mut first = std::mem::take(&mut self.now);
        if let Some(scope) = scope {
            first.written.extend(&scope.first.written);
            first.in_appendix.extend(&scope.first.in_appendix);
            first.entries.extend(scope.first.entries.iter().cloned());
            self.main_counter = scope.main_counter.clone().or(self.main_counter.take());
        }
        if self.own_list {
            // A list can be in a part that isn't written.
            self.keys.retain(|k, _| first.entries.contains(k));
        }
        self.first = Rc::new(first);
        self.now = Pass::default();
        self.size = 0;
        self.write_operators();
        let mut front = self.write_front();
        let mut body = self.blocks(&doc.blocks, at);
        let settings = self.settings();
        if body.len() + self.now.files.values().map(String::len).sum::<usize>() > self.limits.output_bytes {
            self.over = Some(TOO_LARGE);
        }
        if scope.is_none() {
            if !doc.bib.is_empty() && !self.now.bibliography {
                body.push_str("\n\n");
                body.push_str(&self.block(&Blk::Bibliography, at));
            }
            // The first document's are the defaults.
            let main = self.out.settings.as_ref().unwrap_or(&settings);
            if main.headings != settings.headings && self.now.uses.contains("headings") {
                front.push(format!("section-numbering: \"{}\"", settings.headings));
            }
            if main.restart != settings.restart {
                front.push(format!("restart: {}", settings.restart));
            }
            let front = if front.is_empty() { String::new() } else { format!(".with(\n{},\n)", indent(&front.join(",\n"), 2)) };
            body = format!("#show: paper{front}\n\n{body}");
        }
        if scope.is_some() && body.trim().is_empty() {
            self.over = Some("Nothing in them is text");
        }
        let names = std::mem::take(&mut self.now.names);
        let text = self.file(&self.main, &body, &names);
        self.now.all_names.extend(names);
        (text, settings)
    }

    fn write_operators(&mut self) {
        let (doc, there) = (self.doc, &self.out.definitions);
        let all: BTreeMap<String, String> = doc.operators.iter().map(|(name, def)| (name.clone(), self.fill(def))).collect();
        let mut local: HashSet<&str> = HashSet::new();
        for name in in_order(&all) {
            let def = &all[name];
            let differs = there.get(name).is_some_and(|d| d != def);
            if differs || names_in(def).any(|n| n != name && local.contains(n)) {
                local.insert(name);
            }
            self.operators.push(Operator { name: name.clone(), def: def.clone(), local: local.contains(&name[..]) });
        }
        self.now.function_names = all.into_keys().map(|name| (name, 1)).collect();
    }

    /// The operators among `names`, and those that these use.
    fn needed<'s>(&'s self, names: &'s HashSet<String>) -> Vec<&'s Operator> {
        let mut used: HashSet<&str> = names.iter().map(|n| &n[..]).collect();
        let mut out: Vec<&Operator> = Vec::new();
        for o in self.operators.iter().rev() {
            if used.contains(&o.name[..]) {
                used.extend(names_in(&o.def));
                out.push(o);
            }
        }
        out.reverse();
        out
    }

    /// Asks the template for the parts that the document's numbers need.
    fn settings(&mut self) -> Settings {
        let (doc, uses) = (self.doc, &mut self.now.uses);
        let mut restart: Vec<String> = Vec::new();
        let equations = doc.within.contains("equation") && uses.contains("equations");
        if equations {
            restart.push("math.equation".into());
        }
        if doc.within.contains("figure") || doc.within.contains("table") {
            restart.extend(["figure.where(kind: image)".into(), "figure.where(kind: table)".into()]);
            uses.insert("within-figures");
        }
        restart.extend(self.now.kinds.iter().filter(|k| *k.1).map(|k| kind_selector(k.0)));
        if !restart.is_empty() {
            uses.extend(["within", "headings"]);
            if uses.contains("refs") && restart.len() > usize::from(equations) {
                uses.insert("refs-within");
            }
        }
        let comma = if restart.len() == 1 { "," } else { "" };
        Settings { headings: doc.class.section_numbering.unwrap_or("1.1"), restart: format!("({}{comma})", restart.join(", ")) }
    }

    fn check(&mut self, n: usize) -> bool {
        self.size += n;
        if self.size > self.limits.output_bytes * 4 {
            self.over = Some(TOO_LARGE);
        } else if self.start.elapsed() > self.limits.time {
            self.over = Some(crate::TOO_LONG);
        }
        self.over.is_none()
    }

    /// ` <name>` the first time a target is written, when it has a label.
    fn label(&mut self, target: usize) -> String {
        match self.names.get(&target) {
            Some(n) if self.now.written.insert(target) => format!(" <{n}>"),
            _ => String::new(),
        }
    }

    /// The figure kind of theorems counted by `counter`: plain "theorem" for the most used one.
    fn theorem_kind(&self, counter: &str) -> String {
        match &self.main_counter {
            Some(m) if m != counter && !counter.is_empty() => format!("theorem-{}", label_name(counter)),
            _ => "theorem".into(),
        }
    }

    fn blocks(&mut self, v: &[Blk], at: At) -> String {
        let mut out: Vec<String> = Vec::new();
        let mut last = None;
        let mut after_wide = false;
        for b in v {
            if !self.check(1) {
                break;
            }
            // Right after a figure over both columns, Typst puts another below it in the second column,
            // whether it fits there or not. So that one doesn't float.
            let float = if let Blk::Float { wide, .. } = b { Some(*wide && self.doc.class.two_columns) } else { None };
            let mut s = self.block(b, At { top: at.top && !(after_wide && float == Some(false)), ..at });
            let between = float.is_some() || matches!(b, Blk::PageEnd(_)) || s.trim().is_empty();
            after_wide = float == Some(true) || after_wide && between;
            self.check(s.len());
            if !s.trim().is_empty() {
                // Two lists in a row would become one.
                let list = list_at(Some(b), false);
                if list.is_some() && list == last && !s.starts_with("#[") {
                    s = format!("#[\n{}\n]", indent(&s, 2));
                }
                last = list_at(Some(b), true);
                out.push(s);
            }
            if at.top {
                out.append(&mut self.now.wide);
            }
        }
        out.join("\n\n")
    }

    /// `v` as an argument in brackets.
    fn content(&mut self, v: &[Blk], at: At) -> String {
        brackets(&self.blocks(v, At { top: false, ..at }))
    }

    /// `(title: [...])`, or nothing.
    fn title(&mut self, t: Option<&Vec<Inl>>) -> String {
        t.map(|t| format!("(title: [{}])", self.inlines(t, At::default()))).unwrap_or_default()
    }

    /// A line of text for a heading or a field of the title.
    fn line(&mut self, v: &[Inl]) -> String {
        self.inlines(v, At::default()).replace(" \\\n", " ").replace('\n', " ").trim().to_owned()
    }

    fn block(&mut self, b: &Blk, at: At) -> String {
        let doc = self.doc;
        match b {
            // `\footnotetext` for marks set elsewhere: a mark here would stand alone.
            Blk::Par(v) if at.top && !v.is_empty() && v.iter().all(|i| matches!(i, Inl::Note(_) | Inl::Space(_))) => {
                let notes = self.inlines(v, At { top: false, ..at });
                format!("#place(hide[{}])", notes.trim())
            }
            Blk::Par(v) => self.inlines(v, At { top: false, ..at }).trim_matches([' ', '\n']).to_owned(),
            Blk::Head { level, title, target } => {
                // Headings are bold already.
                let title = match &title[..] {
                    [Inl::Styled(Style::Strong, v)] => v,
                    _ => title,
                };
                self.now.repeated = true;
                let t = self.line(title);
                self.now.repeated = false;
                let l = self.label(*target);
                if self.now.appendix {
                    self.now.in_appendix.insert(*target);
                }
                self.now.uses.insert("headings");
                if matches!(doc.targets[*target].kind, TargetKind::Section { numbered: true, .. }) && *level <= 3 {
                    format!("{} {t}{l}", "=".repeat(*level))
                } else {
                    let level = if *level > 1 { format!("level: {level}, ") } else { String::new() };
                    format!("#heading({level}numbering: none)[{t}]{l}")
                }
            }
            Blk::List { kind, items } => self.list(kind, items, at),
            Blk::Float { kind, body, caption, target, wide, here } => {
                let wide = *wide && doc.class.two_columns;
                // One with a number stays behind those that wait already.
                let waits = !at.top && (wide || caption.is_some() && !self.now.wide.is_empty());
                let s = self.float(*kind, body, caption.as_deref(), *target, wide, (at.top || waits) && !here);
                if waits {
                    self.now.wide.push(s);
                    return String::new();
                }
                s
            }
            Blk::Caption { text, .. } => {
                self.now.notes.push(("changed", format!("A caption lost its number: {}", plain_text(text)), Pos::NONE));
                format!("#align(center)[{}]", self.inlines(text, At::default()))
            }
            Blk::Part { .. } | Blk::Mini { .. } => {
                let s = self.arrange(std::slice::from_ref(b));
                match s.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
                    Some(s) => s.trim_matches('\n').to_owned(),
                    None => format!("#{s}"),
                }
            }
            Blk::Table(t) => format!("#align(center, {})", self.table(t)),
            Blk::Verbatim { lang, text } => fenced(lang, text),
            Blk::Quote(v) => format!("#quote(block: true){}", self.content(v, at)),
            Blk::Theorem { env, title, body, target } => {
                let th = doc.theorems.get(env).cloned().unwrap_or_default();
                let kind = self.theorem_kind(&th.counter);
                let mut o = vec![string(&th.name)];
                if kind != "theorem" && th.numbered {
                    o.push(format!("kind: {}", string(&kind)));
                }
                if th.numbered || self.now.kinds.is_empty() {
                    *self.now.kinds.entry(kind).or_default() |= th.within && th.numbered;
                    *self.now.counters.entry(th.counter.clone()).or_default() += 1;
                }
                if !th.numbered {
                    o.push("numbering: none".into());
                } else if th.within {
                    o.push("numbering: in-section".into());
                }
                if th.upright {
                    o.push("upright: true".into());
                }
                let def = format!("theorem-like({})", o.join(", "));
                let name = if let Some(n) = self.now.functions.get(env) {
                    n.clone()
                } else {
                    let mut name = theorem_function(env);
                    // `Theorem` and `theorem` would have the same name.
                    if self.now.theorems.get(&name) != Some(&def) {
                        name = unique(name, &mut self.now.function_names);
                    }
                    self.now.functions.insert(env.clone(), name.clone());
                    name
                };
                self.now.theorems.insert(name.clone(), def);
                self.now.names.insert(name.clone());
                self.now.uses.insert("theorems");
                let title = self.title(title.as_ref());
                format!("#{name}{title}{}{}", self.content(body, at), self.label(*target))
            }
            Blk::Proof { title, body } => {
                self.now.uses.insert("proof");
                format!("#proof{}{}", self.title(title.as_ref()), brackets(&self.blocks(body, at)))
            }
            Blk::Aligned(how, v) => {
                // A formula or a figure is centered already.
                let own = v.iter().all(|b| matches!(b, Blk::Table(_) | Blk::Float { .. } | Blk::PageEnd(_)))
                    || v.iter()
                        .all(|b| matches!(b, Blk::Par(v) if v.iter().all(|i| matches!(i, Inl::Display(_) | Inl::Space(_)))));
                if own && *how == "center" {
                    return self.blocks(v, at);
                }
                format!("#align({how}){}", self.content(v, at))
            }
            Blk::Boxed { title, body } => {
                let t = title.as_ref().map(|t| self.inlines(t, At { strong: true, ..At::default() }));
                let t = t.map(|t| format!("*{t}*\n\n")).unwrap_or_default();
                let b = self.blocks(body, At { top: false, ..at });
                let b = indent(&format!("{t}{b}"), 2);
                // Boxes hold protocols, whose long formulas would leave wide gaps between the words.
                format!(
                    "#block(width: 100%, stroke: 0.5pt, inset: 8pt)[\n  #set align(start)\n  #set par(justify: false)\n{b}\n]"
                )
            }
            Blk::Steps(v) => format!("#{}", self.steps(v)),
            Blk::Bibliography if !doc.bib.is_empty() && !std::mem::replace(&mut self.now.bibliography, true) => {
                let style = if self.author_year { "apa" } else { "ieee" };
                let full = if doc.cite_all { ", full: true" } else { "" };
                let file = path(&self.bib);
                format!("#bibliography({file}, title: [References], style: \"{style}\"{full})")
            }
            Blk::Bibliography | Blk::Line(_) => String::new(),
            Blk::References(v) => self.references(v),
            Blk::Appendix => {
                self.now.appendix = true;
                self.now.uses.extend(["headings", "appendix"]);
                "#show: appendix".into()
            }
            Blk::Outline => "#outline()".into(),
            // Typst has none in boxes and floats.
            Blk::PageEnd(_) if !at.top => String::new(),
            Blk::PageEnd(page) => {
                format!("#{}(weak: true)", if *page || !doc.class.two_columns { "pagebreak" } else { "colbreak" })
            }
            Blk::File(id, body) => self.include(*id, body, at),
        }
    }

    /// The text of the file at `path`, which uses `names`.
    fn file(&self, path: &str, body: &str, names: &HashSet<String>) -> String {
        // What the template has for another document by the same name.
        let differs = |t: &(&String, &String)| self.out.definitions.get(t.0).is_some_and(|d| d != t.1);
        let theorems = self.now.theorems.iter().filter(|t| names.contains(t.0)).filter(differs);
        let operators = self.needed(names).into_iter().filter(|o| o.local).map(|o| (&o.name, &o.def));
        let own: String = operators.chain(theorems).map(|(name, def)| format!("#let {name} = {def}\n")).collect();
        placed(&format!("#import {}: *\n{own}\n{body}\n", self::path(&self.out.template)), path)
    }

    /// A file of the document. Where it doesn't read as it did the first time, its text stays in place.
    fn include(&mut self, id: u16, body: &[Blk], at: At) -> String {
        let project = self.out.project;
        let stem = |path: &str| {
            let name = path.rsplit('/').next().unwrap_or(path);
            name.trim_end_matches(".typ").to_owned()
        };
        let path = project.typ(id);
        // Numbered for each file, so that a file reads the same wherever it is used.
        let labels = format!("{}-", label_name(&stem(path.as_deref().unwrap_or_default())));
        let around = std::mem::replace(&mut self.now.unnamed, (labels, 0));
        let names = std::mem::take(&mut self.now.names);
        let body = self.blocks(body, at);
        self.now.unnamed = around;
        let names = std::mem::replace(&mut self.now.names, names);
        self.now.all_names.extend(names.iter().cloned());
        let Some(mut path) = path.filter(|_| !body.trim().is_empty()) else { return body };
        let text = self.file(&path, &body, &names);
        if self.out.files.get(&path).is_some_and(|t| *t != text.as_bytes()) {
            // Another document reads it with another result.
            path = self.out.free(&format!("{}-{}", path.trim_end_matches(".typ"), stem(&self.main)), &text);
            if !self.now.copies.contains(&path) {
                self.now.copies.push(path.clone());
            }
        }
        if path == self.main || self.now.files.get(&path).is_some_and(|t| *t != text) {
            if text.len() > LONG {
                let what =
                    "is read more than once and differs each time; one text is in its file, the others where they are read";
                self.now.notes.push(("inside", format!("`{}` {what}", project.path(id)), Pos::NONE));
            }
            self.now.names.extend(names);
            return body;
        }
        self.now.apart.insert(id);
        self.now.files.insert(path.clone(), text);
        format!("#include {}", self::path(&path))
    }

    fn references(&mut self, v: &[Reference]) -> String {
        self.now.uses.extend(["refs", "references"]);
        let mut out = vec!["#heading(numbering: none)[References]".to_owned()];
        for r in v {
            let mut s = "#reference".to_owned();
            if self.author_year && !r.author.is_empty() {
                let (author, year) = (self.inlines(&r.author, At::default()), self.inlines(&r.year, At::default()));
                s.push_str(&format!("(author: [{author}], year: [{year}])"));
            }
            s.push_str(&format!("[{}]", self.inlines(&r.body, At::default()).trim()));
            if self.now.entries.insert(r.key.clone()) {
                s.extend(self.keys.get(&r.key).map(|name| format!(" <{name}>")));
            }
            out.push(s);
        }
        out.join("\n\n")
    }

    fn list(&mut self, kind: &ListKind, items: &[Item], at: At) -> String {
        let mut o = Vec::new();
        if let ListKind::Numbers(p, start) = kind {
            let p = p.as_deref().unwrap_or("1.");
            if at.set || p != ["1.", "(a)", "i.", "A."][at.lists.min(3)] {
                o.push(format!("numbering: {}, full: false", string(p)));
            }
            if at.set || *start != 1 {
                o.push(format!("start: {start}"));
            }
        }
        let deeper = At {
            lists: at.lists + usize::from(matches!(kind, ListKind::Numbers(..))),
            set: at.set || !o.is_empty(),
            top: false,
            term: false,
            ..at
        };
        let mut out: Vec<String> = Vec::new();
        for i in items {
            let mark = match kind {
                ListKind::Numbers(..) => "+".to_owned(),
                ListKind::Bullets => "-".into(),
                ListKind::Terms => {
                    let l = match i.label.as_deref().unwrap_or_default() {
                        // Terms are bold already.
                        [Inl::Styled(Style::Strong, v)] => v,
                        l => l,
                    };
                    let l = self.inlines(l, At { term: true, strong: true, ..At::default() }).replace('\n', " ");
                    let l = l.trim().trim_end_matches("\\:").trim_end();
                    format!("/ {}:", if l.is_empty() { "•" } else { l })
                }
            };
            let body = self.blocks(&i.body, deeper);
            let body = if body.trim().is_empty() { "#none" } else { &body };
            out.push(format!("{mark} {}", indent(body, 2).trim_start()));
        }
        let loose = items.iter().any(|i| i.body.iter().filter(|b| matches!(b, Blk::Par(_))).count() > 1);
        let s = out.join(if loose { "\n\n" } else { "\n" });
        if o.is_empty() {
            return s;
        }
        format!("#[\n  #set enum({})\n{}\n]", o.join(", "), indent(&s, 2))
    }

    fn steps(&mut self, v: &[Blk]) -> String {
        self.now.uses.insert("steps");
        // What stands before the first line, then the lines with their depths.
        let mut parts: Vec<(usize, Vec<String>)> = vec![(0, Vec::new())];
        for b in v {
            if let Blk::Line(n) = b {
                parts.push((*n, Vec::new()));
            } else {
                let s = self.block(b, At { lists: 1, ..At::default() });
                parts.last_mut().expect("never empty").1.extend((!s.is_empty()).then_some(s));
            }
        }
        let lead = parts.remove(0).1.join("\n\n");
        parts.retain(|p| !p.1.is_empty());
        let mut most = 0;
        let mut lines = Vec::new();
        for (n, s) in parts {
            // A list can only go one level deeper at a time.
            let n = n.min(most);
            most = n + 1;
            lines.push(format!("{}+ {}", "  ".repeat(n), indent(&s.join(" \\\n"), 2 * n + 2).trim_start()));
        }
        let all = [lead, lines.join("\n")];
        let all: Vec<&str> = all.iter().map(|s| &s[..]).filter(|s| !s.is_empty()).collect();
        format!("steps[\n{}\n]", indent(&all.join("\n\n"), 2))
    }

    /// The arguments of `paper`.
    fn write_front(&mut self) -> Vec<String> {
        let doc = self.doc;
        let f = &doc.front;
        let mut a: Vec<String> = Vec::new();
        if !f.title.is_empty() {
            a.push(format!("title: [{}]", self.inlines(&f.title, At::default()).replace('\n', " ").trim()));
        }
        // With one address, or when everybody has all of them, marks say nothing.
        let places: HashSet<&str> = f.places.iter().map(|p| &p.0[..]).collect();
        let everywhere =
            |marks: &[String]| marks.iter().filter(|m| places.contains(&m[..])).collect::<HashSet<_>>().len() == places.len();
        let one_place = f.places.len() == 1 || f.authors.iter().all(|a| everywhere(&a.marks));
        if !f.authors.is_empty() {
            let mut list = Vec::new();
            for x in &f.authors {
                // A mark after the name that an affiliation has: `\\inst{1}`, `$^{1}$`.
                let (mut name, mut more) = (&x.name[..], Vec::new());
                if let Some((Inl::Styled(Style::Super, m), rest)) = name.split_last() {
                    let m: Vec<String> = plain_text(m).split([',', ' ']).filter(|m| !m.is_empty()).map(str::to_owned).collect();
                    if !m.is_empty() && m.iter().all(|m| places.contains(&m[..])) {
                        (name, more) = (rest, m);
                    }
                }
                let name = self.inlines(name, At::default()).replace('\n', " ");
                let mut p = vec![format!("name: [{}]", name.trim())];
                let marks: Vec<String> = x.marks.iter().chain(&more).filter(|m| places.contains(&m[..])).cloned().collect();
                if !marks.is_empty() && !one_place {
                    p.push(format!("marks: {}", string(&marks.join(","))));
                }
                if !x.email.is_empty() {
                    p.push(format!("email: {}", string(&x.email)));
                }
                list.push(format!("  ({}),", p.join(", ")));
            }
            a.push(format!("authors: (\n{}\n)", list.join("\n")));
        }
        if !f.places.is_empty() {
            let mut list = Vec::new();
            for (m, v) in &f.places {
                let t = self.inlines(v, At::default()).replace('\n', " ");
                let m = if m.is_empty() || one_place { String::new() } else { format!("mark: {}, ", string(m)) };
                list.push(format!("  ({m}text: [{}]),", t.trim()));
            }
            a.push(format!("affiliations: (\n{}\n)", list.join("\n")));
        }
        if !f.date.is_empty() {
            a.push(format!("date: [{}]", self.inlines(&f.date, At::default()).trim()));
        }
        if !f.summary.is_empty() {
            let s = self.blocks(&f.summary, At::default());
            a.push(format!("abstract: [\n{}\n]", indent(&s, 2)));
        }
        if !f.keywords.is_empty() {
            a.push(format!("keywords: [{}]", self.inlines(&f.keywords, At::default()).trim()));
        }
        let page = &doc.class.page;
        if page.paper() != "us-letter" {
            a.push(format!("paper: {}", string(page.paper())));
        }
        let margins = page.margins();
        // The template has the same for one column.
        if doc.class.two_columns || margins != [None, None] {
            let (left, right) = margins[0].unwrap_or(if doc.class.two_columns { (0.75, 0.75) } else { (1.1, 1.1) });
            let (top, bottom) = margins[1].unwrap_or((1.0, 1.0));
            a.push(format!("margin: (left: {left}in, right: {right}in, top: {top}in, bottom: {bottom}in)"));
        }
        if doc.class.two_columns {
            a.push("columns: 2".into());
            if let Some(gap) = page.gap() {
                a.push(format!("column-gap: {gap}in"));
            }
            // More names than one page has room for can't stand above the columns.
            if a.iter().map(String::len).sum::<usize>() > 6000 {
                a.push("title-page: true".into());
            }
        }
        if let Some(s) = doc.class.size.filter(|s| *s != 10.0) {
            a.push(format!("size: {s}pt"));
        }
        a
    }
}
