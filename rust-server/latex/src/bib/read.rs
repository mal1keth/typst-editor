//! Reads `.bib` files, and the `.bbl` files that biber writes, into entries.

use std::collections::HashMap;

use super::Entry;

const MAX_ENTRIES: usize = 50_000;
/// Bytes in the text of a `@string`, and in a key.
const MAX_STRING: usize = 300;
const MAX_FIELDS: usize = 100;
/// A value put together from several stops growing here.
const MAX_VALUE: usize = 20_000;
const MAX_COPIED: usize = 10_000_000;

pub(super) struct Scan<'a> {
    pub s: &'a str,
    pub at: usize,
}

impl<'a> Scan<'a> {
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
    fn word(&mut self, stop: &[char]) -> &'a str {
        let from = self.at;
        while self.peek().is_some_and(|c| !c.is_whitespace() && !stop.contains(&c)) {
            self.next();
        }
        &self.s[from..self.at]
    }
    /// The text up to the `close` that ends the value just begun: `}` or `"`.
    pub fn value(&mut self, close: char) -> &'a str {
        let from = self.at;
        let mut depth = 0;
        while let Some(c) = self.next() {
            match c {
                '\\' => {
                    self.next();
                }
                c if c == close && depth <= 0 => return &self.s[from..self.at - 1],
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
        }
        &self.s[from..]
    }
    /// The groups that come next.
    fn groups(&mut self) -> Vec<&'a str> {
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

/// The entries of a `.bib` file whose key is one to `keep`, or those until it is `late`. What isn't an
/// entry is passed over.
pub fn read(
    s: &str,
    strings: &mut HashMap<String, String>,
    mut keep: impl FnMut(&str) -> bool,
    late: impl Fn() -> bool,
) -> Vec<Entry> {
    let mut p = Scan { s, at: 0 };
    let mut out = Vec::new();
    // `@string` is copied for each use; past this the names stay as they are.
    let mut left = MAX_COPIED;
    while let Some(c) = p.next() {
        if c != '@' || out.len() >= MAX_ENTRIES {
            continue;
        }
        if late() {
            break;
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
            // Without a key, the first word is a field.
            if p.peek() == Some('=') {
                p.at = from;
            } else if p.at - from <= MAX_STRING {
                e.key = s[from..p.at].split_whitespace().collect::<Vec<_>>().join(" ");
            }
        }
        let kept = e.kind == "string" || !e.key.is_empty() && keep(&e.key);
        loop {
            while p.peek().is_some_and(|c| c.is_whitespace() || c == ',') {
                p.next();
            }
            match p.peek() {
                None | Some('@') => break,
                Some('}' | ')') => {
                    p.next();
                    break;
                }
                _ => {}
            }
            let name = p.word(&['=', ',', '}', '{', '"', '@']);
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
                        let text = p.value(if c == '{' { '}' } else { c });
                        if kept {
                            v.push_str(text);
                        }
                    }
                    _ => {
                        let w = p.word(&[',', '}', '#', ')', '"', '{']);
                        if w.is_empty() {
                            break;
                        }
                        if kept && v.len() < MAX_VALUE {
                            let text = strings.get(&w.to_ascii_lowercase()).filter(|t| t.len() <= left).map_or(w, |t| t);
                            left = left.saturating_sub(text.len());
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
            if !kept || late() {
                continue;
            }
            let name = name.to_ascii_lowercase();
            if e.kind == "string" {
                // Strings are made of strings, so without a bound a few lines grow without end.
                if v.len() <= MAX_STRING && strings.len() < MAX_ENTRIES {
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
        if kept && e.kind != "string" {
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
            "field" => (*last).to_owned(),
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
                        v = [4, 0, 6, 2].map(|i| g.get(i).copied().unwrap_or_default().to_owned());
                    }
                    let [prefix, family, suffix, given] = v;
                    let suffix = if suffix.is_empty() { suffix } else { format!(", {suffix}") };
                    format!("{prefix} {{{family}}}{suffix}, {given}").trim_matches([' ', ',']).to_owned()
                };
                last.split("hash=").skip(1).map(one).collect::<Vec<_>>().join(" and ")
            }
            _ => continue,
        };
        fields.push(((*name).to_owned(), value));
    }
    Entry { key: key.to_owned(), kind: kind.to_owned(), fields }
}
