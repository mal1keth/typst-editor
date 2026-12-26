//! Converts a LaTeX project into an editable Typst project (docs/latex-import.md).
//!
//! `convert` maps a list of files to a list of files. It opens no path, runs no program and has no
//! dependencies. What it can't convert stays in the output, marked, and is listed in the report.

mod bib;
mod expand;
mod front;
mod math;
mod names;
mod page;
mod project;
mod symbols;
mod table;
mod template;
pub mod text;
mod token;
mod write;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::time::{Duration, Instant};

pub use project::is_tex_name;
use project::Project;

/// What a conversion may use. The caller has already bounded the upload itself.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Bytes of LaTeX read as text, without the `.bib` files.
    pub text_bytes: usize,
    /// Bytes of the `.bib` files the document uses. Only the entries it cites are kept.
    pub bib_bytes: usize,
    pub tokens: u64,
    pub expansions: u64,
    /// Tokens waiting to be read: what a runaway macro grows.
    pub waiting: usize,
    /// Files open inside one another.
    pub files_deep: usize,
    /// Groups, environments and formulas inside one another.
    pub depth: u32,
    /// Bytes of Typst written for one document.
    pub output_bytes: usize,
    /// Bytes and files of the whole project. Without room for the other documents, their LaTeX stays.
    pub total_bytes: usize,
    pub files: usize,
    pub time: Duration,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            text_bytes: 4 << 20,
            bib_bytes: 64 << 20,
            tokens: 4_000_000,
            expansions: 1_000_000,
            waiting: 2_000_000,
            files_deep: 16,
            depth: 60,
            output_bytes: 16 << 20,
            total_bytes: 100 << 20,
            files: 2000,
            time: Duration::from_secs(20),
        }
    }
}

impl Limits {
    /// For one of the documents and files after the main one: half of what is left, so that one that
    /// runs away leaves something for the next.
    fn half(self, start: Instant) -> Limits {
        let time = (self.time + start.elapsed().min(self.time)) / 2;
        Limits { tokens: self.tokens / 2, expansions: self.expansions / 2, time, ..self }
    }

    /// Takes off what a document or file has read; without a word on that, all of its `share`.
    fn charge(&mut self, parsed: &Result<text::Parsed, Error>, share: Limits) {
        let used = parsed.as_ref().map_or((share.tokens, share.expansions), |(p, _)| (p.x.r.read, p.x.expansions));
        self.tokens = self.tokens.saturating_sub(used.0);
        self.expansions = self.expansions.saturating_sub(used.1);
    }
}

/// Every recursive step runs on a thread of this size, whatever thread the caller is on.
const STACK_BYTES: usize = 32 << 20;

/// One thing the reader of the result should know.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Note {
    /// A short machine name: `unconverted`, `reference`, `citation`, `image`, `input`, ...
    pub kind: &'static str,
    pub text: String,
    pub file: Option<String>,
    pub line: Option<u32>,
    /// How many times it happened; `line` is the first.
    pub count: u32,
}

impl fmt::Display for Note {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut place: Vec<String> = Vec::new();
        if let (Some(file), Some(line)) = (&self.file, self.line) {
            place.push(format!("{file}, line {line}"));
        }
        if self.count > 1 {
            place.push(format!("{} times", self.count));
        }
        f.write_str(&self.text)?;
        if place.is_empty() {
            return Ok(());
        }
        write!(f, " ({})", place.join("; "))
    }
}

#[derive(Debug, Clone, Default)]
pub struct Report {
    found: Vec<Found>,
}

/// The same thing at some places in the source.
#[derive(Debug, Clone)]
struct Found {
    kind: &'static str,
    text: String,
    first: token::Pos,
    /// How often, by place.
    times: HashMap<token::Pos, u32>,
}

const MAX_NOTES: usize = 500;

impl Report {
    pub(crate) fn add(&mut self, kind: &'static str, text: String, pos: token::Pos) {
        if let Some(n) = self.entry(kind, &text, pos) {
            *n.times.entry(pos).or_default() += 1;
        }
    }

    /// Adds what another document has: a place that both read counts once.
    pub(crate) fn merge(&mut self, other: &Report) {
        for f in &other.found {
            let Some(n) = self.entry(f.kind, &f.text, f.first) else { continue };
            for (pos, times) in &f.times {
                let had = n.times.entry(*pos).or_default();
                *had = if *pos == token::Pos::NONE { *had + times } else { *times.max(had) };
            }
        }
    }

    fn entry(&mut self, kind: &'static str, text: &str, pos: token::Pos) -> Option<&mut Found> {
        let i = self.found.iter().position(|n| n.kind == kind && n.text == text).unwrap_or(self.found.len());
        if i > MAX_NOTES {
            return None;
        }
        if i == self.found.len() {
            let more = ("more", "There is more, which is not listed here", token::Pos::NONE);
            let (kind, text, first) = if i < MAX_NOTES { (kind, text, pos) } else { more };
            self.found.push(Found { kind, text: text.to_owned(), first, times: HashMap::new() });
        }
        let n = &mut self.found[i];
        if n.first == token::Pos::NONE {
            n.first = pos;
        }
        Some(n)
    }
}

#[derive(Debug)]
pub struct Converted {
    /// The main file first.
    pub files: Vec<(String, Vec<u8>)>,
    /// The document's title as plain text.
    pub title: Option<String>,
    pub notes: Vec<Note>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No file with `\documentclass`.
    NoDocument,
    /// A limit was reached; the text says which.
    Limit(&'static str),
}

impl Error {
    fn why(&self) -> &'static str {
        match self {
            Error::NoDocument => "No LaTeX document found: no file has \\documentclass",
            Error::Limit(s) => s,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.why())
    }
}

const TOO_LONG: &str = "The conversion took too long";
const FAILED: Error = Error::Limit("The document could not be converted");

impl std::error::Error for Error {}

/// Converts the project. `files` are (path, bytes) with paths already checked by the caller.
pub fn convert(files: Vec<(String, Vec<u8>)>, limits: Limits) -> Result<Converted, Error> {
    let run = std::thread::Builder::new()
        .name("latex-import".into())
        .stack_size(STACK_BYTES)
        .spawn(move || convert_here(files, limits));
    match run.map(|t| t.join()) {
        Ok(Ok(r)) => r,
        _ => Err(FAILED),
    }
}

/// The main document first. What goes wrong after it costs only the document or file that it is in.
fn convert_here(files: Vec<(String, Vec<u8>)>, limits: Limits) -> Result<Converted, Error> {
    let start = Instant::now();
    let mut project = Project::new(files, limits.text_bytes)?;
    project.look()?;
    let views: Vec<Project> = project.documents.iter().map(|id| project.of(*id)).collect();
    let mut out = write::Output::new(&project, limits);
    let mut left = limits;
    let mut read: HashSet<u16> = HashSet::new();
    let mut done = Vec::new();
    // By the reason.
    let mut failed: BTreeMap<&str, Vec<u16>> = BTreeMap::new();
    for (view, &id) in views.iter().zip(project.documents.iter()) {
        if read.contains(&id) {
            continue;
        }
        let share = if done.is_empty() { limits } else { left.half(start) };
        let parsed = attempt(|| Ok(text::parse(view, id, share, start)));
        left.charge(&parsed, share);
        match parsed.and_then(|(parser, doc)| Ok((parser, attempt(|| out.add(&doc?, None, share, start))?))) {
            Ok((parser, scope)) => {
                read.extend(&parser.x.r.opened);
                done.push((view, parser, scope));
            }
            Err(e) if done.is_empty() => return Err(e),
            Err(e) => {
                failed.entry(e.why()).or_default().push(id);
                read.insert(id);
            }
        }
    }
    // In the order of the upload.
    let mut unread = BTreeMap::new();
    for &id in project.sources.iter() {
        if read.contains(&id) {
            continue;
        }
        // As a part of the document in the nearest folder around it, or else of the main one.
        let near = done.iter().rev().max_by_key(|(view, ..)| view.holds(project.path(id)));
        let (_, parser, scope) = near.filter(|n| n.0.holds(project.path(id)).is_some()).unwrap_or(&done[0]);
        let share = left.half(start);
        let parsed = attempt(|| {
            // Before the document's state is copied, which could take long too.
            if start.elapsed() >= limits.time {
                return Err(Error::Limit(TOO_LONG));
            }
            Ok(parser.unread(id, share))
        });
        left.charge(&parsed, share);
        match parsed.and_then(|(parser, doc)| Ok((parser, attempt(|| out.add(&doc?, Some(scope), share, start))?))) {
            Ok((parser, own)) => {
                read.extend(&parser.x.r.opened);
                unread.insert(id, own.path);
            }
            Err(e) => failed.entry(e.why()).or_default().push(id),
        }
    }
    out.tell_unread(unread.values());
    failed.entry("They could not be read as text").or_default().extend(project.unreadable());
    for (why, ids) in failed {
        out.keep(ids, why);
    }
    Ok(out.finish())
}

/// A mistake in the converter is an error like the others here.
fn attempt<T>(f: impl FnOnce() -> Result<T, Error>) -> Result<T, Error> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(Err(FAILED))
}
