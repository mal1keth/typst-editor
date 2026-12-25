//! `.bib` files come with a later part.

use std::collections::{HashMap, HashSet};

use crate::text::Parser;

#[derive(Debug, Clone)]
pub struct Entry {
    pub key: String,
    pub kind: String,
    pub fields: Vec<(String, String)>,
}

pub fn read(_text: &str, _strings: &mut HashMap<String, String>) -> Vec<Entry> {
    Vec::new()
}

impl Parser<'_> {
    pub fn bibliography(&mut self, _files: &[String], _cited: &HashSet<String>, _all: bool) -> Vec<Entry> {
        Vec::new()
    }
}

pub fn write(_entries: &[Entry], _rename: impl Fn(&str) -> String) -> String {
    String::new()
}
