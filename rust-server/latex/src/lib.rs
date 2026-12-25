//! Converts a LaTeX project into an editable Typst project (docs/latex-import.md).
//!
//! It maps a list of files to a list of files. It opens no path, runs no program and has no
//! dependencies. What it can't convert stays in the output, marked, and is listed in the report.

// The reader; the parser and the writer that use it come next.
#![allow(dead_code)]

mod expand;
mod names;
mod project;
mod symbols;
mod token;

use std::fmt;
use std::time::Duration;

pub use project::is_tex_name;

/// What a conversion may use. The caller has already bounded the upload itself.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Bytes of LaTeX read as text.
    pub text_bytes: usize,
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
            text_bytes: 8 << 20,
            tokens: 20_000_000,
            expansions: 1_000_000,
            waiting: 2_000_000,
            files_deep: 16,
            depth: 60,
            output_bytes: 16 << 20,
            time: Duration::from_secs(20),
        }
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
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No file with `\documentclass`.
    NoDocument,
    /// A limit was reached; the text says which.
    Limit(&'static str),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::NoDocument => f.write_str("No LaTeX document found: no file has \\documentclass"),
            Error::Limit(s) => f.write_str(s),
        }
    }
}

impl std::error::Error for Error {}
