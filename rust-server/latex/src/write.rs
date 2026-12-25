//! The document tree as Typst. All escaping happens here, because it depends on what stands next
//! to the text.

mod float;
mod inline;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;
use std::time::Instant;

use crate::names;
use crate::project::Project;
use crate::template::{build, Fill};
use crate::text::{plain_text, Blk, Document, Inl, Item, ListKind, Reference, Style, TargetKind};
use crate::token::Pos;
use crate::{Converted, Error, Limits, Note};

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

const TOO_LARGE: &str = "The converted document is too large";

/// What one pass over the document finds out.
#[derive(Default)]
struct Pass {
    /// Targets written and referred to.
    written: HashSet<usize>,
    referenced: HashSet<usize>,
    /// Keys of the entries written in lists of references.
    entries: HashSet<String>,
    /// Sections after `\\appendix`.
    in_appendix: HashSet<usize>,
    appendix: bool,
    /// Parts of the template that the text itself doesn't show a need for.
    uses: HashSet<&'static str>,
    notes: Vec<(&'static str, String, Pos)>,
    unnamed: usize,
    /// Figure kinds of the theorems, and whether they restart with each section.
    kinds: BTreeMap<String, bool>,
    /// How often each theorem counter is used.
    counters: BTreeMap<String, usize>,
    /// The definitions of the theorem functions.
    theorems: BTreeMap<String, String>,
    /// The function for each theorem environment, and the names taken.
    functions: HashMap<String, String>,
    function_names: HashMap<String, usize>,
}

struct Writer<'a> {
    doc: &'a Document,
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

fn theorem_function(env: &str) -> String {
    let s: String =
        env.trim_end_matches('*').chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect();
    let s = s.trim_matches('-').to_owned();
    let s = if env.ends_with('*') { format!("{s}-unnumbered") } else { s };
    let first = s.chars().next().is_some_and(|c| c.is_ascii_alphabetic());
    let clash = names::is("typst", &s);
    if !first || clash || s.is_empty() {
        format!("{}-block", if first { s } else { format!("theorem-{s}").trim_end_matches('-').to_owned() })
    } else {
        s
    }
}

/// `b` and the blocks in the wrappers a bibliography may stand in.
fn unwrapped<'b>(b: &'b [Blk], out: &mut Vec<&'b Blk>) {
    for b in b {
        match b {
            Blk::Aligned(_, v) | Blk::Quote(v) | Blk::Mini { body: v, .. } => unwrapped(v, out),
            b => out.push(b),
        }
    }
}

/// The whole project: `main.typ`, `template.typ`, the bibliography, the images and the report.
pub fn project(project: &Project, doc: Document, limits: Limits, start: Instant) -> Result<Converted, Error> {
    let mut blocks = Vec::new();
    unwrapped(&doc.blocks, &mut blocks);
    let lists = blocks.iter().filter_map(|b| if let Blk::References(v) = b { Some(v) } else { None });
    let list: Vec<&Reference> = lists.flatten().collect();
    // Citation keys and labels as Typst labels.
    let mut taken = HashMap::new();
    let mut keys: HashMap<String, String> = HashMap::new();
    for k in doc.bib.iter().map(|e| &e.key).chain(list.iter().map(|r| &r.key)) {
        if !keys.contains_key(k) {
            keys.insert(k.clone(), unique(label_name(k), &mut taken));
        }
    }
    let labels = doc.targets.iter().enumerate().filter_map(|(i, t)| Some((i, t.labels.first()?)));
    let names = labels.map(|(i, l)| (i, unique(label_name(l), &mut taken))).collect();
    let has_bib = !doc.bib.is_empty();
    let with_author = list.iter().filter(|r| !r.author.is_empty()).count();
    let mut w = Writer {
        doc: &doc,
        names,
        keys,
        taken,
        own_list: !has_bib && blocks.iter().any(|b| matches!(b, Blk::References(_))),
        author_year: doc.class.author_year && (has_bib || list.is_empty() || with_author * 2 > list.len()),
        first: Rc::default(),
        now: Pass::default(),
        main_counter: None,
        share: 1,
        start,
        limits,
        size: 0,
        over: None,
    };
    let at = At { top: true, ..At::default() };
    w.write_front();
    w.blocks(&doc.blocks, at);
    let counted = w.now.counters.iter();
    w.main_counter = counted.max_by_key(|(c, n)| (matches!(c.as_str(), "theorem" | "thm"), **n)).map(|(c, _)| c.clone());
    w.first = Rc::new(std::mem::take(&mut w.now));
    w.size = 0;
    let front = w.write_front();
    let mut body = w.blocks(&doc.blocks, at);
    if has_bib && !blocks.iter().any(|b| matches!(b, Blk::Bibliography)) {
        body.push_str("\n\n");
        body.push_str(&w.block(&Blk::Bibliography, at));
    }
    let used: HashSet<&str> = words(&front).chain(words(&body)).collect();
    let operators = doc.operators.iter().filter(|(n, _)| used.contains(&n[..]));
    let mut head: String = operators.map(|(name, def)| format!("#let {name} = {}\n", w.fill(def))).collect();
    if body.len() > limits.output_bytes {
        w.over = Some(TOO_LARGE);
    }
    if let Some(why) = w.over {
        return Err(Error::Limit(why));
    }
    let done = std::mem::take(&mut w.now);
    head.extend(done.theorems.iter().map(|(name, def)| format!("#let {name} = {def}\n")));
    if !head.is_empty() {
        head.push('\n');
    }
    let main = format!("#import \"template.typ\": *\n\n{head}{front}\n\n{body}\n");
    let template = template(&doc, &done, &main);
    let mut files = vec![("main.typ".to_owned(), main.into_bytes()), ("template.typ".into(), template.into_bytes())];
    if has_bib {
        let s = crate::bib::write(&doc.bib, |k| w.keys.get(k).cloned().unwrap_or_else(|| label_name(k)));
        files.push(("references.bib".into(), s.into_bytes()));
    }
    files.extend(doc.pictures.iter().map(|id| (project.path(*id).to_owned(), project.bytes(*id).to_vec())));
    let mut report = crate::Report { found: doc.report.found.clone() };
    for (kind, text, pos) in done.notes {
        report.add(kind, text, pos);
    }
    let note = |(kind, text, pos, count)| {
        let (file, line) = project.place(pos).unzip();
        Note { kind, text, file, line, count }
    };
    let notes: Vec<Note> = report.found.into_iter().map(note).collect();
    files.push(("import-report.md".into(), report_text(&notes).into_bytes()));
    let title = plain_text(&doc.front.title).trim().to_owned();
    Ok(Converted { files, title: (!title.is_empty()).then_some(title), notes })
}

/// The template with the parts that `main` needs.
fn template(doc: &Document, done: &Pass, main: &str) -> String {
    let mut uses = done.uses.clone();
    let theorem = |k: &String| format!("figure.where(kind: {})", string(k));
    let theorems: Vec<String> = done.kinds.keys().map(theorem).collect();
    let mut resets: Vec<String> = Vec::new();
    let equations = doc.within.contains("equation") && uses.contains("equations");
    if equations {
        resets.push("math.equation".into());
    }
    if doc.within.contains("figure") || doc.within.contains("table") {
        resets.extend(["figure.where(kind: image)".into(), "figure.where(kind: table)".into()]);
        uses.insert("within-figures");
    }
    resets.extend(done.kinds.iter().filter(|k| *k.1).map(|k| theorem(k.0)));
    if resets.is_empty() {
        uses.insert("no-within-numbers");
    } else {
        uses.extend(["within", "within-numbers", "headings"]);
        if uses.contains("refs") && resets.len() > usize::from(equations) {
            uses.insert("refs-within");
        }
    }
    let fill = Fill {
        headings: doc.class.section_numbering.unwrap_or("1.1"),
        equation: if equations || resets.is_empty() { "equation-number" } else { "\"(1)\"" },
        theorems: match &theorems[..] {
            [_, _, ..] => format!("selector.or({})", theorems.join(", ")),
            _ => theorems.concat(),
        },
        resets,
    };
    build(&uses, main, &fill)
}

/// The words in Typst source that can be names; `rank-1` is itself and also `rank` less one.
pub(crate) fn words(s: &str) -> impl Iterator<Item = &str> {
    s.split(|c: char| !(c.is_alphanumeric() || c == '-')).flat_map(|w| [w, w.split('-').next().unwrap_or(w)])
}

fn report_text(notes: &[Note]) -> String {
    let mut s = String::from("# Import report\n\n");
    if notes.is_empty() {
        s.push_str("Everything in the LaTeX source was converted.\n");
        return s;
    }
    s.push_str("What the import from LaTeX could not convert, or changed. Things marked \"unconverted\" are still in `main.typ`, in `#unconverted(...)` with their LaTeX source.\n\n");
    for n in notes {
        s.push_str(&format!("- {n}"));
        s.push('\n');
    }
    s
}

impl Writer<'_> {
    fn check(&mut self, n: usize) -> bool {
        self.size += n;
        if self.size > self.limits.output_bytes * 4 {
            self.over = Some(TOO_LARGE);
        } else if self.start.elapsed() > self.limits.time {
            self.over = Some("The conversion took too long");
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
        for b in v {
            if !self.check(1) {
                break;
            }
            let mut s = self.block(b, at);
            self.check(s.len());
            if s.trim().is_empty() {
                continue;
            }
            // Two lists in a row would become one.
            let list = if let Blk::List { kind, .. } = b { Some(std::mem::discriminant(kind)) } else { None };
            if list.is_some() && list == last && !s.starts_with('#') {
                s = format!("#[\n{}\n]", indent(&s, 2));
            }
            last = list;
            out.push(s);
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
                let t = self.line(title);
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
                self.float(*kind, body, caption.as_deref(), *target, *wide, At { top: at.top && !here, ..at })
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
                let title = self.title(title.as_ref());
                format!("#{name}{title}{}{}", self.content(body, at), self.label(*target))
            }
            Blk::Proof { title, body } => format!("#proof{}{}", self.title(title.as_ref()), self.content(body, at)),
            Blk::Aligned(how, v) => {
                // A formula or a figure is centered already.
                let own = v.iter().all(|b| matches!(b, Blk::Table(_) | Blk::Float { .. }))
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
                format!("#block(width: 100%, stroke: 0.5pt, inset: 8pt)[\n  #set align(start)\n{b}\n]")
            }
            Blk::Steps(v) => format!("#{}", self.steps(v)),
            Blk::Bibliography if !doc.bib.is_empty() => {
                let style = if self.author_year { "apa" } else { "ieee" };
                let full = if doc.cite_all { ", full: true" } else { "" };
                format!("#bibliography(\"references.bib\", title: [References], style: \"{style}\"{full})")
            }
            Blk::Bibliography | Blk::Line(_) => String::new(),
            Blk::References(v) => self.references(v),
            Blk::Appendix => {
                self.now.appendix = true;
                self.now.uses.insert("headings");
                "#show: appendix".into()
            }
            Blk::Outline => "#outline()".into(),
        }
    }

    fn references(&mut self, v: &[Reference]) -> String {
        self.now.uses.insert("refs");
        let mut out = vec!["#heading(numbering: none)[References]".to_owned()];
        for r in v {
            let mut s = "#reference".to_owned();
            if self.author_year && !r.author.is_empty() {
                let (author, year) = (self.inlines(&r.author, At::default()), self.inlines(&r.year, At::default()));
                s.push_str(&format!("(author: [{author}], year: [{year}])"));
            }
            s.push_str(&format!("[{}]", self.inlines(&r.body, At::default()).trim()));
            if self.now.entries.insert(r.key.clone()) {
                s.push_str(&format!(" <{}>", self.keys[&r.key]));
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

    fn write_front(&mut self) -> String {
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
        if let Some(p) = doc.class.paper.filter(|p| *p != "us-letter") {
            a.push(format!("paper: {}", string(p)));
        }
        if doc.class.two_columns {
            a.push("columns: 2".into());
            // More names than one page has room for can't stand above the columns.
            if a.iter().map(String::len).sum::<usize>() > 6000 {
                a.push("title-page: true".into());
            }
        }
        if let Some(s) = doc.class.size {
            a.push(format!("size: {s}"));
        }
        if a.is_empty() {
            return "#show: paper".into();
        }
        format!("#show: paper.with(\n{},\n)", indent(&a.join(",\n"), 2))
    }
}
