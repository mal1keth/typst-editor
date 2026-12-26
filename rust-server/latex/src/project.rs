//! The uploaded files: decoding, looking up names as TeX would, and choosing the main file.

use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use crate::token::Pos;
use crate::Error;

struct File {
    path: String,
    bytes: Vec<u8>,
    is_text: bool,
    /// Made when it is first asked for: a paper may bring large bibliographies it doesn't use.
    text: OnceCell<Rc<str>>,
}

#[derive(Default)]
struct Files {
    files: Vec<File>,
    by_path: HashMap<String, u16>,
    by_lower: HashMap<String, u16>,
}

/// The upload as one document sees it.
#[derive(Clone, Default)]
pub struct Project {
    all: Rc<Files>,
    /// The folder of the document being converted, which its files are looked for in first.
    dir: String,
    /// The documents in the upload, the main one first and those that another reads last.
    pub documents: Rc<[u16]>,
    /// The files that are LaTeX by their names, in the same order.
    pub sources: Rc<[u16]>,
}

pub fn ext(path: &str) -> &str {
    path.rsplit('/').next().and_then(|n| n.rsplit_once('.')).map_or("", |(_, e)| e)
}

/// Files the converter reads as text.
pub fn is_tex_name(path: &str) -> bool {
    const TEXT: &str = " tex ltx latex sty cls bib bbl def clo tikz pgf pdf_tex pdf_t pstex_t txt json xxx ";
    ext(path).is_empty() || TEXT.contains(&format!(" {} ", ext(path).to_ascii_lowercase()))
}

/// UTF-8, or Windows-1252 (which holds Latin-1) when the bytes aren't UTF-8.
fn decode(b: &[u8]) -> String {
    const HIGH: [char; 32] = [
        '€', ' ', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', ' ', 'Ž', ' ', ' ', '‘', '’', '“', '”', '•', '–', '—',
        '˜', '™', 'š', '›', 'œ', ' ', 'ž', 'Ÿ',
    ];
    let b = b.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(b);
    let s: String = match std::str::from_utf8(b) {
        Ok(s) => s.to_owned(),
        Err(_) => b.iter().map(|&c| if (0x80..0xA0).contains(&c) { HIGH[c as usize - 0x80] } else { c as char }).collect(),
    };
    clean(if s.contains('\r') { s.replace("\r\n", "\n").replace('\r', "\n") } else { s })
}

/// Control characters and the private-use characters the writer uses as marks have no place in the text.
pub fn clean(s: String) -> String {
    let s = s.replace(['\u{2028}', '\u{2029}'], " ");
    s.replace(|c: char| c.is_control() && c != '\n' && c != '\t' || ('\u{e000}'..='\u{e0ff}').contains(&c), "")
}

/// `a/./b/../c` as `a/c`; None when it leaves the project.
fn tidy(path: &str) -> Option<String> {
    let mut out: Vec<&str> = Vec::new();
    for p in path.split('/') {
        match p {
            "" | "." => {}
            ".." => {
                out.pop()?;
            }
            p => out.push(p),
        }
    }
    Some(out.join("/"))
}

/// `text` without its comments, for looking at the file as a whole.
fn uncommented(text: &str) -> String {
    let comment = |l: &str| l.match_indices('%').find(|(i, _)| !l[..*i].ends_with('\\')).map_or(l.len(), |(i, _)| i);
    text.lines().flat_map(|l| [&l[..comment(l)], "\n"]).collect()
}

/// Whether the text is a part of another document that can also be read alone.
fn is_subfile(text: &str) -> bool {
    let class = text.split_once("\\documentclass").and_then(|(_, t)| t.split_once('{'));
    class.is_some_and(|(_, c)| c.trim_start().starts_with("subfiles"))
}

impl Project {
    pub fn new(files: Vec<(String, Vec<u8>)>, max_text: usize) -> Result<Project, Error> {
        let mut p = Files::default();
        let mut total = 0;
        for (path, bytes) in files.into_iter().take(usize::from(u16::MAX) - 1) {
            let id = p.files.len() as u16;
            let is_text = is_tex_name(&path) && !bytes.contains(&0) || ext(&path).is_empty() && bytes.starts_with(b"\\");
            // A `.bib` is counted when it is read (`Limits::bib_bytes`).
            if is_text && !ext(&path).eq_ignore_ascii_case("bib") {
                total += bytes.len();
                if total > max_text {
                    return Err(Error::Limit("The LaTeX source is too large to convert"));
                }
            }
            let clean = tidy(&path).unwrap_or_else(|| path.clone());
            p.by_lower.entry(clean.to_lowercase()).or_insert(id);
            p.by_path.insert(clean.clone(), id);
            p.files.push(File { path: clean, bytes, is_text, text: OnceCell::new() });
        }
        Ok(Project { all: Rc::new(p), ..Project::default() })
    }

    /// The upload as the document `id` sees it.
    pub fn of(&self, id: u16) -> Project {
        Project { dir: self.path(id).rsplit_once('/').map_or("", |(dir, _)| dir).to_owned(), ..self.clone() }
    }

    /// The length of the document's folder when `path` is in it: the longest is the nearest.
    pub fn holds(&self, path: &str) -> Option<usize> {
        let inside = self.dir.is_empty() || path.strip_prefix(&self.dir[..]).is_some_and(|rest| rest.starts_with('/'));
        inside.then_some(self.dir.len())
    }

    /// The file `\input` or `\includegraphics` means by `name`, tried as written and with each of `exts`:
    /// next to the document, then from the top.
    pub fn find(&self, name: &str, exts: &[&str]) -> Option<u16> {
        self.dirs().iter().find_map(|dir| self.find_in(dir, name, exts))
    }

    pub fn dirs(&self) -> [&str; 2] {
        [&self.dir, ""]
    }

    pub fn find_in(&self, dir: &str, name: &str, exts: &[&str]) -> Option<u16> {
        let name = tidy(&format!("{dir}/{}", name.trim().trim_matches('"')))?;
        if name == dir {
            return None;
        }
        let has = exts.iter().any(|e| ext(&name).eq_ignore_ascii_case(e));
        let mut tries: Vec<String> = exts.iter().map(|e| format!("{name}.{e}")).collect();
        tries.insert(if has { 0 } else { tries.len() }, name);
        tries
            .iter()
            .find_map(|t| self.all.by_path.get(t))
            .or_else(|| tries.iter().find_map(|t| self.all.by_lower.get(&t.to_lowercase())))
            .copied()
    }

    pub fn is_text(&self, id: u16) -> bool {
        self.all.files[id as usize].is_text
    }

    pub fn text(&self, id: u16) -> Rc<str> {
        let f = &self.all.files[id as usize];
        f.text.get_or_init(|| if f.is_text { decode(&f.bytes).into() } else { "".into() }).clone()
    }

    pub fn path(&self, id: u16) -> &str {
        &self.all.files[id as usize].path
    }

    pub fn ids(&self) -> std::ops::Range<u16> {
        0..self.all.files.len() as u16
    }

    /// The path of the Typst file that a LaTeX file becomes; None for other files.
    pub fn typ(&self, id: u16) -> Option<String> {
        let path = self.path(id);
        let stem = path.strip_suffix(ext(path)).map_or(path, |p| p.trim_end_matches('.'));
        self.is_source(id).then(|| format!("{stem}.typ"))
    }

    /// Whether the file can hold a part of a document.
    fn is_source(&self, id: u16) -> bool {
        self.is_text(id) && matches!(&ext(self.path(id)).to_ascii_lowercase()[..], "tex" | "ltx" | "latex" | "txt" | "")
    }

    /// Whether the file is LaTeX by its name.
    fn is_latex(&self, id: u16) -> bool {
        matches!(&ext(self.path(id)).to_ascii_lowercase()[..], "tex" | "ltx" | "latex")
    }

    /// LaTeX files that hold something else than text.
    pub fn unreadable(&self) -> Vec<u16> {
        self.ids().filter(|id| self.is_latex(*id) && !self.is_text(*id)).collect()
    }

    pub fn bytes(&self, id: u16) -> &[u8] {
        &self.all.files[id as usize].bytes
    }

    /// The size of the bibliographies `ids` and of those read before.
    pub fn bib_bytes(&self, ids: &[u16]) -> usize {
        let read = |id: &u16| ids.contains(id) || self.all.files[*id as usize].text.get().is_some();
        self.all_with_ext("bib").filter(read).map(|id| self.bytes(id).len()).sum()
    }

    pub fn all_with_ext<'a>(&'a self, e: &'a str) -> impl Iterator<Item = u16> + 'a {
        self.ids().filter(move |&i| ext(self.path(i)).eq_ignore_ascii_case(e))
    }

    pub fn place(&self, pos: Pos) -> Option<(String, u32)> {
        let f = self.all.files.get(pos.file as usize)?;
        let t = f.text.get()?;
        let upto = t.as_bytes().get(..pos.at as usize)?;
        Some((f.path.clone(), upto.iter().filter(|&&b| b == b'\n').count() as u32 + 1))
    }

    /// Finds the documents: the main file is one that sets a class and isn't read by another.
    pub fn look(&mut self) -> Result<(), Error> {
        // arXiv's own note of which file is the top one.
        let note = self.find("00README.json", &["json"]).map(|id| self.text(id)).unwrap_or_default();
        let named = note.split('{').find(|file| file.contains("\"toplevel\"")).and_then(|file| {
            let name = file.split_once("\"filename\"")?.1.split('"').nth(1)?;
            self.find(name, &["tex"])
        });
        let texts: Vec<(u16, String)> =
            self.ids().filter(|&id| self.is_source(id)).map(|id| (id, uncommented(&self.text(id)))).collect();
        // The names that some file reads.
        let read: HashSet<&str> = texts
            .iter()
            .flat_map(|(_, t)| ["\\input{", "\\include{"].into_iter().flat_map(move |c| t.split(c).skip(1)))
            .filter_map(|s| s.split(['}', '.']).next())
            .collect();
        let score = |&(id, ref t): &(u16, String)| {
            let path = self.path(id);
            let base = path.strip_suffix(ext(path)).map_or(path, |p| p.trim_end_matches('.'));
            let stem = base.rsplit('/').next().unwrap_or(base);
            let lower = stem.to_ascii_lowercase();
            let signs = [
                (100, named == Some(id)),
                (-1000, !t.contains("\\documentclass") && !t.contains("\\documentstyle")),
                (40, t.contains("\\begin{document}")),
                (8, self.all.by_path.contains_key(&format!("{base}.bbl"))),
                (6, matches!(&lower[..], "main" | "ms" | "paper" | "article" | "manuscript" | "arxiv")),
                (-30, t.contains("{standalone}") || t.contains("{subfiles}")),
                (-20, read.contains(stem) || read.contains(base)),
                (-10, ["supp", "response", "template", "example", "sample", "cover"].iter().any(|w| lower.contains(w))),
                (-4, lower.contains("old")),
            ];
            let sum: i32 = signs.iter().filter(|s| s.1).map(|s| s.0).sum();
            sum - 5 * path.matches('/').count() as i32 + (t.len() / 20_000).min(5) as i32
        };
        let mut found: Vec<(i32, u16)> = texts.iter().map(|t| (-score(t), t.0)).collect();
        found.sort_unstable();
        let main = found.first().filter(|f| f.0 < 500).ok_or(Error::NoDocument)?.1;
        let whole = texts.iter().filter(|t| t.1.contains("\\begin{document}") && !is_subfile(&t.1));
        let mut whole: HashSet<u16> = whole.map(|t| t.0).collect();
        // And what sets something and reads a document: `\\def\\long{1}\\input{main}`.
        let paper = |id: u16| whole.contains(&id) && !self.text(id).contains("{standalone}");
        let reads = |t: &(u16, String)| {
            t.1.split("\\input").skip(1).any(|s| {
                let name = s.trim_start_matches([' ', '{']).split(['}', ' ', '\n']).next().unwrap_or_default();
                self.of(t.0).find(name, &["tex"]).is_some_and(paper)
            })
        };
        let around: Vec<u16> = texts.iter().filter(|t| !t.1.contains("\\documentclass") && reads(t)).map(|t| t.0).collect();
        whole.extend(around);
        let others = found.iter().map(|f| f.1).filter(|id| *id != main && self.is_latex(*id) && whole.contains(id));
        let documents = std::iter::once(main).chain(others).collect();
        let sources = found.iter().map(|f| f.1).filter(|id| self.is_latex(*id)).collect();
        (self.documents, self.sources) = (documents, sources);
        Ok(())
    }
}
