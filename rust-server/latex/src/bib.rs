//! `.bib` files come with a later part.

use std::collections::HashSet;

use crate::text::Parser;

#[derive(Debug, Clone)]
pub struct Entry {
    pub key: String,
    pub kind: String,
    pub fields: Vec<(String, String)>,
}

impl Parser<'_> {
    pub fn bibliography(&mut self, _files: &[String], _cited: &HashSet<String>, _all: bool) -> Vec<Entry> {
        Vec::new()
    }
}

pub fn write(_entries: &[Entry], _rename: impl Fn(&str) -> String) -> String {
    String::new()
}
