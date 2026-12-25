//! The Typst project as it grows: the main document, the others, then the files that none of them reads.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::Instant;

use super::{in_order, kind_selector, label_name, placed, Scope, Settings, Writer, LONG};
use crate::project::Project;
use crate::template::{build, Fill};
use crate::text::{plain_text, Document};
use crate::token::Pos;
use crate::{Converted, Error, Limits, Note, Report};

const NO_ROOM: &str = "The project has no room for more";

pub struct Output<'a> {
    pub(super) project: &'a Project,
    limits: Limits,
    /// All but the template, the bibliographies and the report, which are made at the end.
    pub(super) files: BTreeMap<String, Vec<u8>>,
    size: usize,
    /// The Typst paths that the LaTeX files and the template take.
    sources: HashSet<String>,
    /// Its path.
    pub(super) template: String,
    /// What the template has for all of them.
    uses: HashSet<&'static str>,
    kinds: BTreeSet<String>,
    pub(super) definitions: BTreeMap<String, String>,
    pub(super) settings: Option<Settings>,
    bibs: Vec<Bib>,
    report: Report,
    /// What there is to say about whole files, which comes first.
    about: Vec<(&'static str, String, Pos, u32)>,
    /// The documents' files, the main one first, and the main one's title.
    documents: Vec<String>,
    title: String,
}

/// A `.bib` file.
#[derive(Default)]
struct Bib {
    path: String,
    /// The entries' names, and how they are written.
    entries: Vec<(String, String)>,
    full: bool,
    /// The labels of the documents that use it.
    labels: HashSet<String>,
}

impl Bib {
    /// Whether a document with the bibliography `other` can use this file, once it has those entries too.
    fn takes(&self, other: &Bib, most: usize) -> bool {
        let have: HashMap<&String, &String> = self.entries.iter().map(|(k, v)| (k, v)).collect();
        let (old, new): (Vec<_>, Vec<_>) = other.entries.iter().partition(|e| have.contains_key(&e.0));
        let same = new.is_empty() && old.len() == have.len();
        // An entry with the name of a label is an error.
        let clash = new.iter().any(|e| self.labels.contains(&e.0)) || other.labels.iter().any(|l| have.contains_key(l));
        let size: usize = self.entries.iter().chain(new).map(|e| e.1.len()).sum();
        old.iter().all(|e| have[&e.0] == &e.1) && (same || !clash && !self.full && !other.full && size < most)
    }
}

/// Paths in a sentence.
fn list(paths: impl IntoIterator<Item = impl AsRef<str>>) -> String {
    paths.into_iter().map(|p| format!("`{}`", p.as_ref())).collect::<Vec<_>>().join(", ")
}

impl<'a> Output<'a> {
    pub fn new(project: &'a Project, limits: Limits) -> Output<'a> {
        let mut out = Output {
            project,
            limits,
            files: BTreeMap::new(),
            size: 0,
            sources: project.ids().filter_map(|id| project.typ(id)).collect(),
            template: String::new(),
            uses: HashSet::new(),
            kinds: BTreeSet::new(),
            definitions: BTreeMap::new(),
            settings: None,
            bibs: Vec::new(),
            report: Report::default(),
            about: Vec::new(),
            documents: Vec::new(),
            title: String::new(),
        };
        out.template = out.free("template", "");
        out.sources.insert(out.template.clone());
        out
    }

    /// `name.typ`, or `name-2.typ` and so on: not the path of a LaTeX file, nor one with another text.
    pub(super) fn free(&self, name: &str, text: &str) -> String {
        // A file's name has at most 255 bytes.
        let most = name.rfind('/').map_or(0, |i| i + 1) + 240;
        let end = (0..=most.min(name.len())).rev().find(|i| name.is_char_boundary(*i));
        let name = &name[..end.unwrap_or(0)];
        let mut names = std::iter::once(format!("{name}.typ")).chain((2..).map(|i| format!("{name}-{i}.typ")));
        let free = |n: &String| !self.sources.contains(n) && self.files.get(n).is_none_or(|t| t == text.as_bytes());
        names.find(free).expect("endless")
    }

    /// Where the document or file `id` goes.
    pub(super) fn path_of(&self, id: u16) -> String {
        let path = self.project.typ(id).unwrap_or_else(|| "main.typ".into());
        // `a.tex` and `a.ltx`
        if self.files.contains_key(&path) {
            self.free(path.trim_end_matches(".typ"), "")
        } else {
            path
        }
    }

    /// Adds the document, or with a `scope` the file that no document reads. An error leaves all as it was.
    pub fn add(&mut self, doc: &Document, scope: Option<&Scope>, limits: Limits, start: Instant) -> Result<Scope, Error> {
        let mut w = Writer::new(self, doc, limits, start);
        let mut bib = Bib { full: doc.cite_all, labels: w.names.values().cloned().collect(), ..Bib::default() };
        if scope.is_none() {
            let entry = |e: &crate::bib::Entry| (w.keys[&e.key].clone(), crate::bib::write(e, &w.keys[&e.key]));
            bib.entries = doc.bib.iter().map(entry).collect();
        }
        let shared = match scope {
            Some(scope) => self.bibs.iter().position(|b| b.path == scope.bib),
            None => self.bibs.iter().position(|b| b.takes(&bib, limits.output_bytes)),
        };
        // What only this file cites goes to the document's entries, if it changes nothing in the document.
        if let Some(b) = shared.map(|i| &self.bibs[i]).filter(|b| !b.full && !doc.more_bib.is_empty()) {
            let have: HashMap<&String, &String> = b.entries.iter().map(|(k, v)| (k, v)).collect();
            let mut size: usize = b.entries.iter().map(|e| e.1.len()).sum();
            for e in &doc.more_bib {
                let name = label_name(&e.key);
                let text = crate::bib::write(e, &name);
                let free = !w.taken.contains_key(&name) && !b.labels.contains(&name);
                size += text.len();
                if free && have.get(&name).is_none_or(|t| **t == text) && size < limits.output_bytes {
                    w.taken.insert(name.clone(), 1);
                    w.keys.insert(e.key.clone(), name.clone());
                    bib.entries.push((name, text));
                }
            }
        }
        w.bib = match (scope, shared, self.bibs.len()) {
            (Some(scope), ..) => scope.bib.clone(),
            (_, Some(i), _) => self.bibs[i].path.clone(),
            (.., 0) => "references.bib".into(),
            (.., n) => format!("references-{}.bib", n + 1),
        };
        let (text, settings) = w.run(scope);
        if let Some(why) = w.over {
            return Err(Error::Limit(why));
        }
        let project = self.project;
        let own_size = text.len();
        w.now.files.insert(w.main.clone(), text);
        let operators = w.needed(w.now.files.values().map(|s| &s[..])).into_iter().filter(|o| !o.local);
        let mut definitions: BTreeMap<String, String> = operators.map(|o| (o.name.clone(), o.def.clone())).collect();
        let Writer { main, now, main_counter, first, bib: path, .. } = w;
        definitions.extend(now.theorems);
        definitions.retain(|name, _| !self.definitions.contains_key(name));
        let pictures = doc.pictures.iter().map(|id| (project.path(*id).to_owned(), project.bytes(*id).to_vec()));
        let mut files: Vec<(String, Vec<u8>)> = now.files.into_iter().map(|(p, t)| (p, t.into_bytes())).collect();
        files.extend(pictures);
        // What another document has too is the same.
        files.retain(|f| !self.files.contains_key(&f.0));
        let size_of = |all: &BTreeMap<String, String>| all.iter().map(|(name, def)| name.len() + def.len() + 10).sum::<usize>();
        let defined = size_of(&definitions);
        let entries = bib.entries.iter().map(|e| e.1.len());
        let size = files.iter().map(|f| f.1.len()).chain(entries).sum::<usize>() + defined;
        let main_document = self.documents.is_empty();
        let too_much = own_size > limits.output_bytes
            || size_of(&self.definitions) + defined > limits.output_bytes
            || self.size + size > limits.total_bytes
            || self.files.len() + files.len() > limits.files;
        // The caller says what is too large in the main document.
        if !main_document && too_much {
            return Err(Error::Limit(NO_ROOM));
        }

        self.size += size;
        self.files.extend(files);
        self.uses.extend(now.uses);
        self.kinds.extend(now.kinds.into_keys());
        self.definitions.extend(definitions);
        self.settings.get_or_insert(settings);
        match shared {
            _ if bib.entries.is_empty() => {}
            Some(i) => {
                let b = &mut self.bibs[i];
                let have: HashSet<String> = b.entries.iter().map(|e| e.0.clone()).collect();
                b.entries.extend(bib.entries.into_iter().filter(|e| !have.contains(&e.0)));
                b.labels.extend(bib.labels);
            }
            None => self.bibs.push(Bib { path: path.clone(), ..bib }),
        }
        for (kind, text, pos, count) in &doc.report.found {
            // A file that several documents read says the same each time.
            let told = |n: &(&str, String, Pos, u32)| n.0 == *kind && n.1 == *text && n.2 == *pos && *pos != Pos::NONE;
            if main_document || !self.report.found.iter().any(told) {
                self.report.add_times(kind, text.clone(), *pos, *count);
            }
        }
        for (kind, text, pos) in now.notes {
            self.report.add(kind, text, pos);
        }
        for id in doc.inside.iter().filter(|id| project.bytes(**id).len() > LONG && !now.apart.contains(id)) {
            let what = "is read where it can't be a file of its own, such as in a paragraph, a table or a figure, so its text stays there";
            self.report.add("inside", format!("`{}` {what}", project.path(*id)), Pos::NONE);
        }
        if !now.copies.is_empty() {
            let what = "reads files of another document with a different result, and has its own copies";
            self.tell("copy", format!("`{main}` {what}: {}", list(&now.copies)));
        }
        if scope.is_none() {
            if main_document {
                self.title = plain_text(&doc.front.title).trim().to_owned();
            }
            self.documents.push(main.clone());
        }
        Ok(Scope { path: main, first, main_counter, bib: path })
    }

    /// Keeps LaTeX files as they are, because of `why`.
    pub fn keep(&mut self, mut ids: Vec<u16>, why: &str) {
        ids.sort_unstable();
        let mut out: Vec<&str> = Vec::new();
        let mut kept: Vec<&str> = Vec::new();
        for id in ids {
            let (path, bytes) = (self.project.path(id), self.project.bytes(id));
            if self.size + bytes.len() > self.limits.total_bytes || self.files.len() >= self.limits.files {
                out.push(path);
                continue;
            }
            self.size += bytes.len();
            self.files.insert(path.to_owned(), bytes.to_vec());
            kept.push(path);
        }
        if !kept.is_empty() {
            self.tell("kept", format!("{why}, so these files are kept in LaTeX: {}", list(kept)));
        }
        if !out.is_empty() {
            self.tell("left out", format!("{NO_ROOM}, so these files are left out: {}", list(out)));
        }
    }

    /// Tells that these files, which no document reads, are there.
    pub fn tell_unread<'p>(&mut self, paths: impl ExactSizeIterator<Item = &'p String>) {
        if paths.len() > 0 {
            let what = "No document reads these files, so they are converted but not included anywhere";
            self.tell("unread", format!("{what}: {}", list(paths)));
        }
    }

    fn tell(&mut self, kind: &'static str, text: String) {
        self.about.push((kind, text, Pos::NONE, 1));
    }

    pub fn finish(mut self) -> Converted {
        let (main, others) = self.documents.split_first().expect("there is a main document");
        if !others.is_empty() {
            let what = "The upload has other documents, which are in this project too. \
                To see one, choose \u{201c}Set as main file\u{201d} from its menu in the file list";
            let text = format!("{what}: {}", list(others));
            self.about.insert(0, ("document", text, Pos::NONE, 1));
        }
        let project = self.project;
        let note = |(kind, text, pos, count)| {
            let (file, line) = project.place(pos).unzip();
            Note { kind, text, file, line, count }
        };
        let found = std::mem::take(&mut self.report.found);
        let notes: Vec<Note> = std::mem::take(&mut self.about).into_iter().chain(found).map(note).collect();
        let template = self.template().into_bytes();
        let mut files = vec![(main.clone(), self.files.remove(main).unwrap_or_default()), (self.template, template)];
        files.extend(self.bibs.into_iter().map(|b| {
            let text: String = b.entries.into_iter().map(|e| e.1).collect();
            (b.path, text.into_bytes())
        }));
        files.extend(self.files);
        files.push(("import-report.md".into(), report_text(&notes).into_bytes()));
        Converted { files, title: Some(self.title).filter(|t| !t.is_empty()), notes }
    }

    /// The template with the parts that the files need, and the documents' own definitions.
    fn template(&self) -> String {
        let own = in_order(&self.definitions).into_iter();
        let own: String = own.map(|name| format!("#let {name} = {}\n", self.definitions[name])).collect();
        let mut uses = self.uses.clone();
        let within = uses.contains("within");
        if !within {
            uses.insert("no-within");
        }
        let kinds: Vec<String> = self.kinds.iter().map(|k| kind_selector(k)).collect();
        let settings = self.settings.as_ref();
        let fill = Fill {
            headings: settings.map_or("", |s| s.headings),
            equation: if within { "if math.equation in restart { equation-number } else { \"(1)\" }" } else { "equation-number" },
            theorems: match &kinds[..] {
                [_, _, ..] => format!("selector.or({})", kinds.join(", ")),
                _ => kinds.concat(),
            },
            restart: settings.map_or("", |s| &s.restart),
        };
        let template = build(&uses, &fill);
        if own.is_empty() {
            return template;
        }
        placed(&format!("{template}\n// The document's operators and statements.\n{own}"), &self.template)
    }
}

fn report_text(notes: &[Note]) -> String {
    let mut s = String::from("# Import report\n\n");
    if notes.is_empty() {
        s.push_str("Everything in the LaTeX source was converted.\n");
        return s;
    }
    s.push_str("What the import from LaTeX could not convert or changed, and what else is in the project. Things marked \"unconverted\" are still in the document, in `#unconverted(...)` with their LaTeX source.\n\n");
    for n in notes {
        s.push_str(&format!("- {n}"));
        s.push('\n');
    }
    s
}
