//! Reads `.bib` files, and the `.bbl` files that biber writes, into entries.

use std::collections::HashMap;

use super::Entry;

const MAX_ENTRIES: usize = 50_000;
const MAX_STRING: usize = 300;
const MAX_FIELDS: usize = 100;
/// A value put together from several stops growing here.
const MAX_VALUE: usize = 20_000;
const MAX_COPIED: usize = 10_000_000;

pub(super) struct Scan<'a> {
    pub s: &'a str,
    pub at: usize,
}

impl Scan<'_> {
    pub fn peek(&self) -> Option<char> {
        self.s[self.at..].chars().next()
    }
    pub fn next(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.at += c.len_utf8();
        Some(c)
    }
    fn blanks(&mut self) {
        while self.peek().is_some_and(char::is_whitespace) {
            self.next();
        }
    }
    fn word(&mut self, stop: &[char]) -> String {
        let from = self.at;
        while self.peek().is_some_and(|c| !c.is_whitespace() && !stop.contains(&c)) {
            self.next();
        }
        self.s[from..self.at].to_owned()
    }
    /// The text up to the `close` that ends the value just begun: `}` or `"`.
    pub fn value(&mut self, close: char) -> String {
        let from = self.at;
        let mut depth = 0;
        while let Some(c) = self.next() {
            match c {
                '\\' => {
                    self.next();
                }
                c if c == close && depth <= 0 => return self.s[from..self.at - 1].to_owned(),
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
        }
        self.s[from..].to_owned()
    }
    /// The groups that come next.
    fn groups(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        self.blanks();
        while self.peek() == Some('{') {
            self.next();
            out.push(self.value('}'));
            self.blanks();
        }
        out
    }
}

/// Every entry of a `.bib` file. What isn't an entry is passed over.
pub fn read(s: &str, strings: &mut HashMap<String, String>) -> Vec<Entry> {
    let mut p = Scan { s, at: 0 };
    let mut out = Vec::new();
    // `@string` is copied for each use; past this the names stay as they are.
    let mut left = MAX_COPIED;
    while let Some(c) = p.next() {
        if c != '@' || out.len() >= MAX_ENTRIES {
            continue;
        }
        p.blanks();
        let kind = p.word(&['{', '(', '@']).to_ascii_lowercase();
        p.blanks();
        if !matches!(p.peek(), Some('{' | '(')) || kind.is_empty() {
            continue;
        }
        let start = p.at;
        p.next();
        if matches!(&kind[..], "comment" | "preamble") {
            continue;
        }
        p.blanks();
        let mut e = Entry { key: String::new(), kind, fields: Vec::new() };
        if e.kind != "string" {
            let from = p.at;
            while p.peek().is_some_and(|c| !matches!(c, ',' | '{' | '}' | '=' | '\n')) {
                p.next();
            }
            e.key = s[from..p.at].split_whitespace().collect::<Vec<_>>().join(" ");
            if p.peek() == Some('=') {
                // No key: the first word was a field.
                p.at = from;
                e.key.clear();
            }
        }
        loop {
            while p.peek().is_some_and(|c| c.is_whitespace() || c == ',') {
                p.next();
            }
            match p.peek() {
                None => break,
                Some('}' | ')') => {
                    p.next();
                    break;
                }
                Some('@') => break,
                _ => {}
            }
            let name = p.word(&['=', ',', '}', '{', '"', '@']).to_ascii_lowercase();
            p.blanks();
            if p.peek() != Some('=') {
                if name.is_empty() {
                    p.next();
                }
                continue;
            }
            p.next();
            let mut v = String::new();
            loop {
                p.blanks();
                match p.peek() {
                    Some(c @ ('{' | '"')) => {
                        p.next();
                        v.push_str(&p.value(if c == '{' { '}' } else { c }));
                    }
                    _ => {
                        let w = p.word(&[',', '}', '#', ')', '"', '{']);
                        if w.is_empty() {
                            break;
                        }
                        let text = strings.get(&w.to_ascii_lowercase()).filter(|t| t.len() <= left).unwrap_or(&w);
                        left = left.saturating_sub(text.len());
                        if v.len() < MAX_VALUE {
                            v.push_str(text);
                        }
                    }
                }
                p.blanks();
                if p.peek() == Some('#') {
                    p.next();
                } else {
                    break;
                }
            }
            if e.kind == "string" {
                // Strings are made of strings, so without a bound a few lines grow without end.
                if v.len() <= MAX_STRING {
                    strings.insert(name, v);
                }
            } else if let Some(f) = e.fields.iter_mut().find(|(n, _)| *n == name) {
                // amsrefs has one field for each author.
                if matches!(name.as_str(), "author" | "editor") && f.1.len() < MAX_VALUE && !f.1.contains(&v) {
                    f.1.push_str(" and ");
                    f.1.push_str(&v);
                }
            } else if e.fields.len() < MAX_FIELDS {
                e.fields.push((name, v));
            }
        }
        if e.kind != "string" && !e.key.is_empty() {
            out.push(e);
        }
        if p.at <= start {
            p.at = start + 1;
        }
    }
    out
}

/// The entries of a `.bbl` that biblatex's biber wrote.
pub fn read_biber(s: &str) -> Vec<Entry> {
    s.split("\\entry{").skip(1).map(biber_entry).collect()
}

fn biber_entry(s: &str) -> Entry {
    let s = s.split("\\endentry").next().unwrap_or(s);
    let mut p = Scan { s, at: 0 };
    let key = p.value('}');
    let kind = p.groups().into_iter().next().unwrap_or_default();
    let mut fields = Vec::new();
    while let Some(i) = s[p.at..].find('\\') {
        p.at += i + 1;
        let cmd = p.word(&['{', '\\', '}']);
        let g = p.groups();
        let (Some(name), Some(last)) = (g.first(), g.last()) else { continue };
        let value = match &cmd[..] {
            "field" => last.clone(),
            "list" => last.trim_matches(['{', '}', '%', '\n', ' ']).replace("}%\n", ""),
            // `\verb{doi}`, then `\verb 10.1/x` on the next line.
            "verb" => {
                let line = s[p.at..].strip_prefix("\\verb ").and_then(|r| r.lines().next());
                line.unwrap_or_default().trim().to_owned()
            }
            // `{{hash=..}{family={Doe}, given={Jane}, ..}}` for each person.
            "name" => {
                let part = |n: &str, f: &str| {
                    let v = n.split_once(&format!("{f}={{")).map(|(_, s)| Scan { s, at: 0 }.value('}'));
                    // `\bibnamedelima` and its relatives are spaces.
                    let v = v.unwrap_or_default();
                    let mut parts = v.split("\\bibnamedelim");
                    let first = parts.next().unwrap_or_default().to_owned();
                    parts.fold(first, |s, p| s.trim_end().to_owned() + " " + p.get(1..).unwrap_or_default().trim_start())
                };
                let one = |n: &str| {
                    let mut v = ["prefix", "family", "suffix", "given"].map(|f| part(n, f));
                    if v[1].is_empty() {
                        // Older versions wrote only the values: `{Doe}{D.}{Jane}{J.}`, then prefix and suffix.
                        let g = n.split_once('}').map(|(_, s)| Scan { s, at: 0 }.groups()).unwrap_or_default();
                        v = [4, 0, 6, 2].map(|i| g.get(i).cloned().unwrap_or_default());
                    }
                    let [prefix, family, suffix, given] = v;
                    let suffix = if suffix.is_empty() { suffix } else { format!(", {suffix}") };
                    format!("{prefix} {{{family}}}{suffix}, {given}").trim_matches([' ', ',']).to_owned()
                };
                last.split("hash=").skip(1).map(one).collect::<Vec<_>>().join(" and ")
            }
            _ => continue,
        };
        fields.push((name.clone(), value));
    }
    Entry { key, kind, fields }
}
