//! Title, authors, affiliations and abstract, for the common document classes.

use crate::text::{plain_text, tidy, Blk, Flow, Inl, Parser, Style};
use crate::token::{plain, source, split, Tok, Token};

#[derive(Debug, Clone, Default)]
pub struct Author {
    pub name: Vec<Inl>,
    /// The marks of this author's affiliations: `1,2`.
    pub marks: Vec<String>,
    pub email: String,
}

#[derive(Debug, Clone, Default)]
pub struct Front {
    pub title: Vec<Inl>,
    pub authors: Vec<Author>,
    /// (mark, text); the mark may be empty.
    pub places: Vec<(String, Vec<Inl>)>,
    pub date: Vec<Inl>,
    pub summary: Vec<Blk>,
    pub keywords: Vec<Inl>,
    pub image_dirs: Vec<String>,
    /// Where the authors that share the next affiliation start.
    group: usize,
    placed: bool,
}

impl Front {
    pub fn add_keywords(&mut self, v: Vec<Inl>) {
        if v.is_empty() {
            return;
        }
        if !self.keywords.is_empty() {
            self.keywords.push(Inl::Text("; ".into()));
        }
        self.keywords.extend(v);
    }

    /// An affiliation of the authors named since the last group of affiliations.
    fn place(&mut self, mark: Option<String>, v: Vec<Inl>) {
        if v.is_empty() {
            return;
        }
        if let Some(m) = mark {
            self.places.push((m, v));
            return;
        }
        let text = plain_text(&v);
        let mark = match self.places.iter().find(|(_, p)| plain_text(p) == text) {
            Some((m, _)) => m.clone(),
            None => {
                let m = (self.places.len() + 1).to_string();
                self.places.push((m.clone(), v));
                m
            }
        };
        let from = self.group;
        for a in &mut self.authors[from..] {
            if !a.marks.contains(&mark) {
                a.marks.push(mark.clone());
            }
        }
        self.placed = true;
    }

    fn author(&mut self, a: Author) {
        if self.placed {
            self.group = self.authors.len();
            self.placed = false;
        }
        self.authors.push(a);
    }
}

/// The authors or addresses of one command, which `\and` keeps apart.
fn split_and(t: &[Token]) -> Vec<&[Token]> {
    let mut v = split(t, |t| matches!(&t.tok, Tok::Cs(n) if matches!(&**n, "and" | "And" | "AND" | "andd" | "nextauthor")));
    v.retain(|v| v.iter().any(|t| !t.is_space()));
    v
}

/// The lines of a text, tidied and joined by commas.
fn join_lines(lines: &[Vec<Inl>]) -> Vec<Inl> {
    let mut out: Vec<Inl> = Vec::new();
    for l in lines {
        if let Some(last) = out.last() {
            let comma = matches!(last, Inl::Text(t) if t.ends_with(','));
            out.push(Inl::Text(if comma { " " } else { ", " }.into()));
        }
        out.extend(l.iter().cloned());
    }
    out
}

/// Splits a line of text at its line breaks.
fn lines(v: &[Inl]) -> Vec<Vec<Inl>> {
    let mut out: Vec<Vec<Inl>> = v.split(|i| matches!(i, Inl::Break)).map(|l| tidy(l.to_vec())).collect();
    out.retain(|l| !l.is_empty());
    out
}

impl Parser<'_> {
    /// True when `n` is a front-matter command, which is then done.
    pub fn front_command(&mut self, n: &str, f: &mut Flow) -> bool {
        match n {
            "title" | "icmltitle" | "Title" | "mytitle" | "subtitle" => {
                self.x.opt();
                let v = lines(&self.inline_arg()).join(&Inl::Space(false));
                let title = &mut self.front.title;
                if title.is_empty() {
                    *title = v;
                } else if n == "subtitle" {
                    title.push(Inl::Text(": ".into()));
                    title.extend(v);
                }
            }
            "author" | "Author" | "authors" => {
                let marks = self.x.opt().map(|o| plain(&o)).unwrap_or_default();
                let marks: Vec<String> = marks.split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect();
                let a = self.x.arg();
                let a = self.x.expand_list(a);
                for part in split_and(&a) {
                    let l = lines(&self.inlines_from(part));
                    let Some((name, under)) = l.split_first() else { continue };
                    self.front.author(Author { name: name.clone(), marks: marks.clone(), email: String::new() });
                    if !under.is_empty() {
                        // The lines under a name in `article`.
                        self.front.place(None, join_lines(under));
                        self.front.group = self.front.authors.len();
                    }
                }
            }
            "address" | "affiliation" | "affil" | "altaffiliation" | "curraddr" | "institution" | "affiliations" | "Address"
            | "affaddr" => {
                let mark = self.x.opt().map(|o| plain(&o)).filter(|m| !m.is_empty());
                let v = join_lines(&lines(&self.inline_arg()));
                let blank =
                    |i: &&Inl| matches!(i, Inl::Space(_)) || matches!(i, Inl::Text(s) if s.trim_matches([',', ' ']).is_empty());
                self.front.place(mark, v[v.iter().take_while(blank).count()..].to_vec());
            }
            "institute" => {
                self.x.opt();
                let a = self.x.arg();
                let parts = split_and(&a);
                for (i, p) in parts.iter().enumerate() {
                    let v = join_lines(&lines(&self.inlines_from(p)));
                    self.front.places.push((if parts.len() > 1 { (i + 1).to_string() } else { String::new() }, v));
                }
            }
            // The parts of an address in `acmart`.
            "department" | "city" | "country" | "state" | "postcode" | "streetaddress" | "position" => {
                let v = self.inline_arg();
                if !f.line.is_empty() && !v.is_empty() {
                    f.line.push(Inl::Text(", ".into()));
                }
                f.line.extend(v);
            }
            "email" | "ead" | "emailAdd" | "mail" | "eads" => {
                self.x.opt();
                let e = self.x.arg();
                match self.front.authors.last_mut() {
                    // Inside `\author{...}` or `\institute{...}` the address stays in the line.
                    Some(l) if f.line.is_empty() => {
                        if !l.email.is_empty() {
                            l.email.push_str(", ");
                        }
                        l.email.push_str(&plain(&e));
                    }
                    _ => f.line.push(Inl::Text(plain(&e))),
                }
            }
            "inst" | "authorrefmark" | "authormark" => {
                let v = self.inline_arg();
                f.line.push(Inl::Styled(Style::Super, v));
            }
            "cortext" | "thankstext" | "fntext" | "authornote" | "nonumnote" | "tnotetext" | "titlefootnote" | "dedicatory"
            | "dedication" | "translator" => {
                self.x.opt();
                if n == "thankstext" {
                    self.x.arg();
                }
                let v = self.inline_arg();
                // "Corresponding author" says nothing without its mark.
                if !v.is_empty() && !plain_text(&v).trim_end_matches('.').eq_ignore_ascii_case("corresponding author") {
                    let to = self.front.authors.last_mut().map_or(&mut self.front.title, |a| &mut a.name);
                    to.push(Inl::Note(vec![Blk::Par(v)]));
                }
            }
            "date" => self.front.date = self.inline_arg(),
            "keywords" | "icmlkeywords" | "IEEEkeywords" | "kwd" | "keyword" | "jelcodes" | "amscodes" => {
                self.x.opt();
                let v = self.inline_arg();
                self.front.add_keywords(v);
            }
            "sep" | "and" | "And" | "AND" => {
                self.x.skip_spaces();
                let next = self.x.next();
                // `\and` before a caption prints nothing.
                let caption = next.as_ref().is_some_and(|t| t.is_cs("caption"));
                next.into_iter().for_each(|t| self.x.r.push(t));
                if caption || f.line.is_empty() {
                } else if n == "sep" {
                    f.word(", ");
                } else {
                    f.space(false);
                    f.word("and");
                    f.space(false);
                }
            }
            "abstract" | "Abstract" => {
                let a = self.x.arg();
                let v = self.blocks_from(&a);
                if self.front.summary.is_empty() {
                    self.front.summary = v;
                } else {
                    f.add(v);
                }
            }
            "graphicspath" => {
                let a = source(&self.x.arg());
                let dirs = a.split(['{', '}']).map(|d| d.trim().trim_end_matches('/')).filter(|d| !d.is_empty());
                self.front.image_dirs = dirs.map(|d| format!("{d}/")).take(50).collect();
            }
            _ => return false,
        }
        true
    }
}
