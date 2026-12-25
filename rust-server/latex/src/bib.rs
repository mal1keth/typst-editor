//! `.bib` files: read leniently, written back so that Typst's strict reader accepts them.

use std::collections::{HashMap, HashSet};

use crate::text::{plain_text, End, Inl, Parser};
use crate::token::{Pos, Tok, Token};
use crate::write::words;

#[derive(Debug, Clone)]
pub struct Entry {
    pub key: String,
    pub kind: String,
    pub fields: Vec<(String, String)>,
}

const MAX_ENTRIES: usize = 50_000;
const MAX_STRING: usize = 300;
const MAX_FIELDS: usize = 100;
/// A value put together from several stops growing here.
const MAX_VALUE: usize = 20_000;
const MAX_COPIED: usize = 10_000_000;

struct Scan<'a> {
    s: &'a str,
    at: usize,
}

impl Scan<'_> {
    fn peek(&self) -> Option<char> {
        self.s[self.at..].chars().next()
    }
    fn next(&mut self) -> Option<char> {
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
    fn value(&mut self, close: char) -> String {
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

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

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

/// Splits at ` and ` outside braces.
fn names(s: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut depth = 0i32;
    let words: Vec<&str> = s.split_whitespace().collect();
    for w in words {
        if depth == 0 && w.eq_ignore_ascii_case("and") {
            out.push(String::new());
            continue;
        }
        depth += w.matches('{').count() as i32 - w.matches('}').count() as i32;
        let l = out.last_mut().expect("never empty");
        if !l.is_empty() {
            l.push(' ');
        }
        l.push_str(w);
    }
    out.retain(|n| !n.is_empty());
    out
}

/// [`safe`], with a space at either end where `v` has one.
fn keep_ends(v: &[Inl]) -> String {
    let space = |i: Option<&Inl>| if matches!(i, Some(Inl::Space(_) | Inl::Nbsp)) { " " } else { "" };
    format!("{}{}{}", space(v.first()), safe(&plain_text(v)), space(v.last()))
}

/// Characters that mean something in a `.bib` value are left out or replaced.
fn safe(s: &str) -> String {
    s.chars()
        .filter(|c| !matches!(c, '{' | '}' | '\\' | '$' | '"'))
        .collect::<String>()
        .replace('%', "\\%")
        .replace('–', "--")
        .replace('—', "---")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

const KINDS: &[&str] = &[
    "article",
    "book",
    "inproceedings",
    "conference",
    "incollection",
    "phdthesis",
    "mastersthesis",
    "techreport",
    "misc",
    "unpublished",
    "manual",
    "proceedings",
    "inbook",
    "booklet",
    "online",
    "thesis",
    "report",
    "collection",
    "dataset",
    "software",
    "patent",
];

impl Parser<'_> {
    /// LaTeX in a bibliography value as plain text.
    fn bib_text(&mut self, s: &str) -> String {
        let v = self.bib_inlines(s);
        safe(&plain_text(&v))
    }

    /// The same with its formulas, those that need nothing from the document.
    fn bib_title(&mut self, s: &str) -> String {
        let v = self.bib_inlines(s);
        let own = |m: &str| m.contains(['#', '\\', '{', '}', '%', '$']) || words(m).any(|w| self.operators.contains_key(w));
        v.split_inclusive(|i| matches!(i, Inl::Math(_)))
            .map(|part| match part {
                [text @ .., Inl::Math(m)] if !own(m) => format!("{}${}$", keep_ends(text), m.trim()),
                _ => keep_ends(part),
            })
            .collect::<String>()
            .trim()
            .to_owned()
    }

    /// A name; `{Garc\'ia M\'arquez}` in it stays one part.
    fn person(&mut self, name: &str) -> String {
        let mut p = Scan { s: name, at: 0 };
        let mut out = String::new();
        let mut from = 0;
        loop {
            let at = p.at;
            let before = name[..at].chars().next_back().is_none_or(|c| c.is_whitespace() || matches!(c, '~' | ','));
            match p.next() {
                Some('{') if before => {
                    let v = p.value('}');
                    let after = p.peek().is_none_or(|c| c.is_whitespace() || c == ',');
                    if after && (v.contains([' ', ',', '~']) || p.at - at == name.len()) {
                        let (plain, group) = (self.bib_text(&name[from..at]), self.bib_text(&v));
                        let space = if name[from..at].trim().is_empty() { "" } else { " " };
                        out.push_str(&format!("{plain}{space}{{{group}}}"));
                        from = p.at;
                        if p.peek().is_some_and(char::is_whitespace) {
                            out.push(' ');
                        }
                    }
                }
                Some('\\') => {
                    p.next();
                }
                Some(_) => {}
                None => break,
            }
        }
        out + &self.bib_text(&name[from..])
    }

    fn bib_inlines(&mut self, s: &str) -> Vec<Inl> {
        if !s.contains(['\\', '$', '{', '~', '-', '`', '\'']) {
            return vec![Inl::Text(s.into())];
        }
        self.x.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.x.r.push_file(u16::MAX, format!("{s} ").into());
        crate::text::flatten(self.flow(End::Stop))
    }

    /// The cited entries of the project's bibliography, cleaned.
    pub fn bibliography(&mut self, files: &[String], cited: &HashSet<String>, all: bool) -> Vec<Entry> {
        let mut strings: HashMap<String, String> = MONTHS.iter().map(|m| ((*m).to_owned(), (*m).to_owned())).collect();
        let mut found: Vec<Entry> = Vec::new();
        let mut index: HashMap<String, usize> = HashMap::new();
        for e in std::mem::take(&mut self.bib_own) {
            index.insert(e.key.clone(), found.len());
            found.push(e);
        }
        let mut seen = HashSet::new();
        for f in files.iter().filter(|f| seen.insert(*f)) {
            let Some(id) = self.x.project.find(f, &["bib", "bbl"]) else {
                self.x.report.add("input", format!("The bibliography `{f}` is not among the uploaded files"), Pos::NONE);
                continue;
            };
            let text = self.x.project.text(id);
            let list = if self.x.project.path(id).ends_with(".bbl") { read_biber(&text) } else { read(&text, &mut strings) };
            for e in list {
                if !index.contains_key(&e.key) {
                    index.insert(e.key.clone(), found.len());
                    found.push(e);
                }
            }
        }
        // BibTeX finds keys whatever their case.
        let lower: HashMap<String, usize> = found.iter().enumerate().rev().map(|(i, e)| (e.key.to_lowercase(), i)).collect();
        let mut wanted: Vec<(String, usize)> = Vec::new();
        if all {
            wanted.extend(found.iter().enumerate().map(|(i, e)| (e.key.clone(), i)));
        }
        let have: HashSet<&str> = if all { index.keys().map(|k| &k[..]).collect() } else { HashSet::new() };
        let mut keys: Vec<&String> = cited.iter().filter(|k| !have.contains(&k[..])).collect();
        keys.sort();
        for k in keys {
            if let Some(&i) = index.get(k).or_else(|| lower.get(&k.to_lowercase())) {
                wanted.push((k.clone(), i));
            }
        }
        let mut out = Vec::new();
        for (key, i) in wanted {
            let mut e = found[i].clone();
            e.key = key;
            if let Some(p) = e.fields.iter().find(|f| f.0 == "crossref").and_then(|f| lower.get(&f.1.trim().to_lowercase())) {
                let parent = &found[*p];
                let subtitle = parent.fields.iter().find(|f| f.0 == "subtitle").map(|f| format!(": {}", f.1));
                for (n, v) in &parent.fields {
                    let n = if n == "title" { "booktitle" } else { n };
                    if !e.fields.iter().any(|f| f.0 == n) && !matches!(n, "author" | "subtitle") {
                        let more = subtitle.as_deref().filter(|_| n == "booktitle").unwrap_or_default();
                        e.fields.push((n.to_owned(), format!("{v}{more}")));
                    }
                }
            }
            // Several keys may lead to one entry, and many entries to one parent.
            self.x.count(e.fields.iter().map(|f| f.1.len() as u64 / 4 + 1).sum());
            out.push(self.clean(e));
            if self.x.over.is_some() {
                break;
            }
        }
        out
    }

    fn clean(&mut self, e: Entry) -> Entry {
        let mut out =
            Entry { key: e.key, kind: if KINDS.contains(&e.kind.as_str()) { e.kind } else { "misc".into() }, fields: Vec::new() };
        let mut notes: Vec<String> = Vec::new();
        let mut year = None;
        let mut eprint = None;
        // Who published it, by the kind of work.
        let mut place = None;
        let subtitle = e.fields.iter().find(|f| f.0 == "subtitle").map(|f| format!(": {}", f.1)).unwrap_or_default();
        // Without a word on where an `eprint` is, it is on arXiv.
        let archive = e.fields.iter().find(|f| matches!(&*f.0, "eprinttype" | "archiveprefix")).map(|f| self.bib_text(&f.1));
        let archive = archive.filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case("arxiv"));
        let mut volume = None;
        let has_pages = e.fields.iter().any(|f| f.0 == "pages");
        for (n, v) in &e.fields {
            let n = match n.as_str() {
                "journaltitle" => "journal",
                "location" => "address",
                // The article number of journals without pages.
                "eid" if !has_pages => "pages",
                n => n,
            };
            match n {
                "author" | "editor" => {
                    let mut list = Vec::new();
                    for name in names(v) {
                        if name.eq_ignore_ascii_case("others") {
                            list.push("others".to_owned());
                            continue;
                        }
                        let t = self.person(&name);
                        if matches!(&*t, "" | "{}") {
                            continue;
                        }
                        // At most `von Last, Jr, First`.
                        list.push(if t.matches(',').count() > 2 { t.replace(',', "") } else { t });
                    }
                    if !list.is_empty() {
                        out.fields.push((n.into(), list.join(" and ")));
                    }
                }
                "title" | "booktitle" | "journal" | "publisher" | "school" | "institution" | "organization" | "series"
                | "address" => {
                    let t = if n == "title" { self.bib_title(&format!("{v}{subtitle}")) } else { self.bib_title(v) };
                    if t.is_empty() {
                        continue;
                    }
                    if matches!(n, "school" | "institution" | "organization") {
                        place = Some(t);
                    } else {
                        out.fields.push((n.into(), format!("{{{t}}}")));
                    }
                }
                "volume" | "number" | "edition" | "chapter" => {
                    let t = self.bib_text(v);
                    if n == "volume" && !t.chars().all(|c| c.is_ascii_digit()) && !t.chars().all(|c| "IVXLCDM".contains(c)) {
                        volume = Some(t);
                    } else if !t.is_empty() {
                        out.fields.push((n.into(), t));
                    }
                }
                "pages" => {
                    let t = self.bib_text(v).replace("---", "--").replace(' ', "");
                    let parts: Vec<&str> = t.split('-').filter(|p| !p.is_empty()).collect();
                    let digits = |s: &str| !s.is_empty() && s.len() < 9 && s.chars().all(|c| c.is_ascii_digit());
                    match parts[..] {
                        [a, b] if digits(a) && digits(b) => out.fields.push(("pages".into(), format!("{a}--{b}"))),
                        // Typst drops the zero in front of an article number such as 012345, unless a word
                        // joiner, which shows nothing, keeps it apart.
                        [a] if a.len() > 1 && a.starts_with('0') => {
                            out.fields.push(("pages".into(), a.replacen('0', "0\u{2060}", 1)));
                        }
                        [a] if digits(a) => out.fields.push(("pages".into(), a.into())),
                        [] => {}
                        _ => out.fields.push(("pages".into(), format!("{{{t}}}"))),
                    }
                }
                "year" | "date" => {
                    let t = self.bib_text(v);
                    let y = t.split(|c: char| !c.is_ascii_digit()).find(|p| p.len() == 4).map(str::to_owned);
                    match y {
                        Some(y) => year = year.or(Some(y)),
                        None if !t.is_empty() => notes.push(t),
                        None => {}
                    }
                }
                "month" => {
                    // `may`, `May` or `5`; anything else is of no use to Typst.
                    let t = self.bib_text(v).to_lowercase();
                    let name = t.get(..3).and_then(|t| MONTHS.iter().find(|m| **m == t));
                    let number = t.parse::<usize>().ok().and_then(|n| MONTHS.get(n.wrapping_sub(1)));
                    out.fields.extend(name.or(number).map(|m| ("month".into(), (*m).to_owned())));
                }
                "doi" => {
                    let mut t = v.trim();
                    for start in ["doi:", "https://", "http://", "www.", "dx.", "doi.org/"] {
                        if t.get(..start.len()).is_some_and(|s| s.eq_ignore_ascii_case(start)) {
                            t = t[start.len()..].trim_start();
                        }
                    }
                    let t = t.replace("\\_", "_");
                    if t.starts_with("10.") && t.is_ascii() && !t.contains([' ', '{', '}', '\\', '%', '"', '$', '#']) {
                        out.fields.push(("doi".into(), t));
                    } else if !t.is_empty() {
                        notes.push(format!("doi: {}", self.bib_text(&t)));
                    }
                }
                "url" => {
                    let t = v
                        .trim()
                        .trim_start_matches("\\url{")
                        .trim_end_matches('}')
                        .replace("\\_", "_")
                        .replace("\\%", "%")
                        .replace("\\&", "&")
                        .replace("\\#", "#")
                        .replace("\\~{}", "~")
                        .replace("{\\textasciitilde}", "~")
                        .replace("\\textasciitilde{}", "~")
                        .replace("\\textasciitilde ", "~")
                        .replace("\\textasciitilde", "~");
                    let t = if t.starts_with("www.") { format!("http://{t}") } else { t };
                    let t = t.split_once("://").map_or(t.clone(), |(s, rest)| format!("{}://{rest}", s.to_lowercase()));
                    // Signs an address can't have are written as their numbers.
                    let t: String = t
                        .chars()
                        .map(|c| match c {
                            '<' | '>' | '[' | ']' | '|' | '^' | '`' | '"' => format!("%{:02X}", u32::from(c)),
                            c if !c.is_ascii() => c.encode_utf8(&mut [0; 4]).bytes().map(|b| format!("%{b:02X}")).collect(),
                            c => c.into(),
                        })
                        .collect();
                    let ok = ["http://", "https://", "ftp://"].iter().any(|s| t.starts_with(s))
                        && !t.contains([' ', '{', '}', '\\', '$']);
                    let host = t.split("//").nth(1).unwrap_or("").split('/').next().unwrap_or("");
                    let (host, port) = host.split_once(':').unwrap_or((host, ""));
                    let ok = ok && port.len() < 6 && port.chars().all(|c| c.is_ascii_digit());
                    if ok && host.contains('.') && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-')) {
                        out.fields.push(("url".into(), t));
                    } else if !v.trim().is_empty() {
                        notes.push(self.bib_text(v));
                    }
                }
                "eprint" => {
                    let t = v.trim().trim_start_matches("arXiv:");
                    if !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '/' | '-')) {
                        eprint = Some(t.to_owned());
                    }
                }
                "note" | "howpublished" | "type" => {
                    let t = self.bib_text(v);
                    if t.is_empty() {
                        continue;
                    }
                    if n == "type" {
                        out.fields.push((n.into(), t));
                    } else {
                        notes.push(t);
                    }
                }
                _ => {}
            }
        }
        if let Some(y) = year {
            out.fields.push(("year".into(), y));
        }
        // Typst's styles print neither `note` nor `school` and the like, so these go where they show.
        let has = |out: &Entry, names: &[&str]| out.fields.iter().any(|f| names.contains(&&f.0[..]));
        if let Some(t) = volume {
            // The styles print only a number as the volume.
            match out.fields.iter_mut().find(|f| matches!(&*f.0, "journal" | "booktitle" | "series")) {
                Some(f) => f.1.insert_str(f.1.len() - 1, &format!(", vol. {t}")),
                None => notes.push(format!("vol. {t}")),
            }
        }
        if let Some(t) = eprint {
            if let Some(a) = archive {
                notes.push(format!("{a}: {t}"));
            } else if has(&out, &["url", "doi"]) || !has(&out, &["journal", "booktitle"]) {
                notes.push(format!("arXiv:{t}"));
            } else {
                out.fields.push(("url".into(), format!("https://arxiv.org/abs/{t}")));
            }
        }
        notes.dedup();
        if !has(&out, &["publisher"]) {
            let whole = !has(&out, &["journal", "booktitle"]);
            let text = place.or_else(|| Some(notes.join(", ")).filter(|t| whole && !t.is_empty()));
            out.fields.extend(text.map(|t| ("publisher".into(), format!("{{{t}}}"))));
        } else {
            notes.extend(place);
        }
        if !notes.is_empty() {
            out.fields.push(("note".into(), format!("{{{}}}", notes.join(", "))));
        }
        out
    }
}

/// The entries as a `.bib` file; `rename` gives each key as Typst can use it.
pub fn write(entries: &[Entry], rename: impl Fn(&str) -> String) -> String {
    let mut s = String::new();
    for e in entries {
        s.push_str(&format!("@{}{{{},\n", e.kind, rename(&e.key)));
        for (n, v) in &e.fields {
            s.push_str(&format!("  {n} = {{{v}}},\n"));
        }
        s.push_str("}\n\n");
    }
    s
}
