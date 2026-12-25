//! Converts a LaTeX project into an editable Typst project (docs/latex-import.md).
//!
//! `convert` maps a list of files to a list of files. It opens no path, runs no program and has no
//! dependencies. What it can't convert stays in the output, marked, and is listed in the report.

mod bib;
mod expand;
mod front;
mod math;
mod names;
mod project;
mod symbols;
mod table;
mod template;
pub mod text;
mod token;
mod write;

use std::fmt;
use std::time::{Duration, Instant};

pub use project::is_tex_name;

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
    /// Bytes of Typst written.
    pub output_bytes: usize,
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
            time: Duration::from_secs(20),
        }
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

#[derive(Debug, Default)]
pub struct Report {
    found: Vec<(&'static str, String, token::Pos, u32)>,
}

const MAX_NOTES: usize = 500;

impl Report {
    pub(crate) fn add(&mut self, kind: &'static str, text: String, pos: token::Pos) {
        if let Some(n) = self.found.iter_mut().find(|n| n.0 == kind && n.1 == text) {
            n.3 += 1;
            if n.2 == token::Pos::NONE {
                n.2 = pos;
            }
        } else if self.found.len() < MAX_NOTES {
            self.found.push((kind, text, pos, 1));
        } else if self.found.len() == MAX_NOTES {
            self.found.push(("more", "There is more, which is not listed here".into(), token::Pos::NONE, 1));
        }
    }
}

#[derive(Debug)]
pub struct Converted {
    /// The main file first.
    pub files: Vec<(String, Vec<u8>)>,
    /// The document's title as plain text.
    pub title: Option<String>,
    pub notes: Vec<Note>,
    /// The paths of the other documents in the upload.
    pub documents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No file with `\documentclass`.
    NoDocument,
    /// The file asked for isn't a document in the upload.
    NotADocument,
    /// A limit was reached; the text says which.
    Limit(&'static str),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::NoDocument => f.write_str("No LaTeX document found: no file has \\documentclass"),
            Error::NotADocument => f.write_str("That document is not in the upload"),
            Error::Limit(s) => f.write_str(s),
        }
    }
}

impl std::error::Error for Error {}

/// Converts the project. `files` are (path, bytes) with paths already checked by the caller.
pub fn convert(files: Vec<(String, Vec<u8>)>, limits: Limits) -> Result<Converted, Error> {
    convert_document(files, None, limits)
}

/// As `convert`, for the document at `path` when there are several.
pub fn convert_document(files: Vec<(String, Vec<u8>)>, path: Option<String>, limits: Limits) -> Result<Converted, Error> {
    let run = std::thread::Builder::new()
        .name("latex-import".into())
        .stack_size(STACK_BYTES)
        .spawn(move || convert_here(files, path.as_deref(), limits));
    match run.map(|t| t.join()) {
        Ok(Ok(r)) => r,
        _ => Err(Error::Limit("The document could not be converted")),
    }
}

fn convert_here(files: Vec<(String, Vec<u8>)>, path: Option<&str>, limits: Limits) -> Result<Converted, Error> {
    let start = Instant::now();
    let mut project = project::Project::new(files, limits.text_bytes)?;
    let main = project.choose(path)?;
    let doc = text::parse(&project, main, limits, start)?;
    write::project(&project, doc, limits, start)
}
