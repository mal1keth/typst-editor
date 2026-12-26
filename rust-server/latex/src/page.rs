//! The page a document asks for: the size its class gives it, the lengths it sets and `geometry`.
//! All in TeX's points. What can't be read is NaN, which makes everything reckoned with it NaN too.

use std::collections::HashMap;

use crate::expand::{key_values, Expander};
use crate::names;
use crate::token::{plain, split, Pos, Tok, Token};

const INCH: f64 = 72.27;

/// LaTeX's name of a paper, Typst's, and its width and height in inches.
type Paper = (&'static str, &'static str, f64, f64);
const PAPERS: [Paper; 7] = [
    ("letter", "us-letter", 8.5, 11.0),
    ("a4", "a4", 8.268, 11.693),
    ("a3", "a3", 11.693, 16.535),
    ("a5", "a5", 5.827, 8.268),
    ("b5", "iso-b5", 6.929, 9.843),
    ("legal", "us-legal", 8.5, 14.0),
    ("executive", "us-executive", 7.25, 10.5),
];

/// What `geometry` was told about one direction.
#[derive(Debug, Clone, Default)]
struct Side {
    before: Option<f64>,
    text: Option<f64>,
    after: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct Page {
    paper: Paper,
    /// Of the type.
    pub size: f64,
    /// Reading what may not hold, because it stands between `\\if` and `\\fi`.
    pub unsure: bool,
    lengths: HashMap<String, f64>,
    /// Across and down. What it isn't told again stays.
    geometry: [Side; 2],
}

impl Default for Page {
    fn default() -> Page {
        Page { paper: PAPERS[0], size: 10.0, unsure: false, lengths: HashMap::new(), geometry: <[Side; 2]>::default() }
    }
}

impl Page {
    pub fn paper(&self) -> &'static str {
        self.paper.1
    }

    fn edges(&self) -> [f64; 2] {
        [self.paper.2 * INCH, self.paper.3 * INCH]
    }

    /// Takes a paper's name such as `a4paper`.
    pub fn set_paper(&mut self, name: &str) {
        if let Some(p) = PAPERS.iter().find(|p| name.strip_suffix("paper") == Some(p.0)) {
            self.paper = *p;
        }
    }

    fn get(&self, name: &str) -> f64 {
        let given = match name {
            "p@" => 1.0,
            "z@" => 0.0,
            "paperwidth" => self.edges()[0],
            "paperheight" => self.edges()[1],
            "topskip" => 10.0,
            "baselineskip" => 12.0,
            "hoffset" | "voffset" => 0.0,
            "headheight" => 12.0,
            "headsep" => 25.0,
            _ => f64::NAN,
        };
        self.lengths.get(name).copied().unwrap_or(given)
    }

    fn set(&mut self, name: &str, v: f64) {
        self.lengths.insert(name.to_owned(), if self.unsure { f64::NAN } else { v });
    }

    /// Puts a text of this size on the page, in the middle unless `top` says how far down it starts.
    fn put(&mut self, width: f64, height: f64, top: Option<f64>) {
        let [w, h] = self.edges();
        self.set("textwidth", width);
        self.set("textheight", height);
        self.set("oddsidemargin", (w - width) / 2.0 - INCH);
        let heads = self.get("headheight") + self.get("headsep");
        self.set("topmargin", top.unwrap_or((h - height) / 2.0) - INCH - heads);
    }

    /// The sizes that the common classes set, from their own files. False for a class not known here.
    pub fn set_class(&mut self, name: &str, has: &dyn Fn(&str) -> bool, two_columns: bool) -> bool {
        let ([w, h], size) = (self.edges(), self.size);
        let a4 = self.paper.0 == "a4";
        let conference = has("conference");
        let line = if size > 11.0 { 14.5 } else { size * 1.2 + if size > 10.0 { 0.4 } else { 0.0 } };
        let (width, height, top, gap) = match name {
            "article" | "report" | "book" | "elsarticle" if !["1p", "3p", "5p"].iter().any(|o| has(o)) => {
                let width: f64 = if size > 11.0 {
                    390.0
                } else if size > 10.0 {
                    360.0
                } else {
                    345.0
                };
                let width = if two_columns { 2.0 * width } else { width };
                (width.min(w - 2.0 * INCH), ((h - 3.5 * INCH) / line).floor() * line + 10.0, None, 10.0)
            }
            "elsarticle" if has("1p") => (384.0, 562.0, None, 10.0),
            "elsarticle" if has("3p") => (468.0, 622.0, None, 24.0),
            "elsarticle" => (522.0, 682.0, None, 18.0),
            "amsart" | "amsproc" | "amsbook" => (360.0, if a4 { 632.0 } else { 584.0 }, None, 10.0),
            "llncs" => (347.1, 549.1, None, 10.0),
            "svjour3" if two_columns => (495.1, 665.8, None, 17.1),
            "svjour3" if has("smallextended") => (338.6, 552.0, None, 10.0),
            "svjour3" => (347.1, 563.4, None, 10.0),
            "mnras" | "mn2e" => (508.0, 682.0, None, 20.0),
            "ieeetran" if has("draftcls") || has("draftclsnofoot") => return false,
            "ieeetran" if has("compsoc") && conference => (w - 1.5 * INCH, h - 2.0 * INCH, None, 0.25 * INCH),
            "ieeetran" if has("compsoc") => (7.0 * INCH + 12.0, 9.75 * INCH, None, 12.0),
            "ieeetran" if conference => (516.0, 9.25 * INCH, Some(0.75 * INCH), 12.0),
            "ieeetran" => (516.0, 696.0, Some(58.0), 12.0),
            // `twocolumn` comes with 10pt type, `preprint` with 12pt.
            _ if name.starts_with("revtex") && size > 10.0 => (468.0, 665.5, None, 10.0),
            _ if name.starts_with("revtex") => (510.0, if has("prl") { 694.0 } else { 672.0 }, None, 18.0),
            // A journal's smaller page is put on the paper the document has.
            "acmart" if has("acmsmall") || has("acmcp") => (395.8, 570.0, None, 10.0),
            "acmart" if has("acmlarge") => (452.0, 552.0, Some(105.0), 10.0),
            "acmart" if has("acmtog") => (510.0, 617.0, Some(79.0), 24.0),
            "acmart" if has("sigplan") => (w - 1.5 * INCH, h - 2.0 * INCH, None, 24.0),
            "acmart" if two_columns => (506.0, 626.0, Some(84.0), 24.0),
            "acmart" => (0.7 * w, 0.7 * h, Some(0.12 * h), 10.0),
            _ => return false,
        };
        self.lengths = HashMap::new();
        if name.starts_with("ams") {
            self.set("headheight", 8.0);
            self.set("headsep", 14.0);
        }
        self.put(width, height, top);
        // These use `geometry` themselves, so loading it again changes nothing.
        let own = name == "acmart" || name == "elsarticle" && ["1p", "3p", "5p"].iter().any(|o| has(o));
        let side = |space: f64, text| Side { before: Some(space), text: Some(text), after: None };
        self.geometry = if own {
            [side((w - width) / 2.0, width), side(top.unwrap_or((h - height) / 2.0), height)]
        } else {
            Default::default()
        };
        self.set("columnsep", gap);
        true
    }

    /// For packages that do nothing else.
    fn set_package(&mut self, name: &str, cm: bool) {
        let ([w, h], size) = (self.edges(), self.size);
        match name {
            "fullpage" => {
                let margin = if cm { 1.5 / 2.54 * INCH } else { INCH };
                self.set("headheight", 0.0);
                self.set("headsep", 0.0);
                self.put(w - 2.0 * margin, h - 2.0 * margin - 30.0, Some(margin));
            }
            "a4wide" => {
                self.set_paper("a4paper");
                let (width, height) = if size > 11.0 {
                    (6.375, 621.0)
                } else if size > 10.0 {
                    (6.125, 636.0)
                } else {
                    (5.875, 646.0)
                };
                self.put(width * INCH, height, None);
            }
            _ => {
                self.put(7.0 * INCH, 9.0 * INCH, None);
                self.set("columnsep", 0.33 * INCH);
            }
        }
    }

    /// Works out what `geometry` wasn't told and sets the page to it.
    fn apply(&mut self, g: [Side; 2]) {
        // Three tenths of the paper are margin, with two fifths of that above the text.
        let [x, y] = [0, 1].map(|i| {
            let (paper, share) = (self.edges()[i], [0.5, 0.4][i]);
            let space = g[i].text.map_or(0.3 * paper, |t| paper - t);
            match (g[i].before, g[i].after) {
                (None, None) => (space * share, paper - space),
                (Some(a), None) if g[i].text.is_some() => (a, paper - space),
                (None, Some(b)) if g[i].text.is_some() => (space - b, paper - space),
                (a, b) => {
                    let a = a.unwrap_or(space * share);
                    (a, paper - a - b.unwrap_or(space * share))
                }
            }
        });
        self.put(x.1, y.1, Some(y.0));
        self.set("oddsidemargin", x.0 - INCH);
        self.geometry = g;
    }

    /// The left and right, and the top and bottom margin in inches; None for a pair that isn't known.
    pub fn margins(&self) -> [Option<(f64, f64)>; 2] {
        let start = |edge: &str, more: f64| INCH + self.get(edge) + more;
        let left = start("oddsidemargin", self.get("hoffset"));
        let top = start("topmargin", self.get("voffset") + self.get("headheight") + self.get("headsep"));
        let [w, h] = self.edges();
        [("textwidth", left, w), ("textheight", top, h)].map(|(text, start, paper)| {
            let space = paper - self.get(text);
            // Not known, or off the page: in the middle.
            let start = if start > 0.0 && start < space { start } else { space / 2.0 };
            (space > 0.0 && space < 0.7 * paper).then(|| (inches(start), inches(space - start)))
        })
    }

    /// The width of a column of text in inches, about.
    pub fn column(&self, two_columns: bool) -> f64 {
        let (left, right) = self.margins()[0].unwrap_or(if two_columns { (0.75, 0.75) } else { (1.1, 1.1) });
        let text = self.paper.2 - left - right;
        if two_columns {
            (text - self.gap().unwrap_or(0.28)) / 2.0
        } else {
            text
        }
    }

    /// The space between two columns in inches.
    pub fn gap(&self) -> Option<f64> {
        Some(inches(self.get("columnsep"))).filter(|g| (0.0..1.5).contains(g))
    }
}

fn inches(v: f64) -> f64 {
    (v / INCH * 100.0).round() / 100.0
}

impl Expander<'_> {
    /// Reads a TeX length, `=1em plus 2pt minus 1fill` or `.5\textwidth`, and gives it without its stretch.
    pub fn length(&mut self) -> f64 {
        self.eat_ch('=');
        let mut first = None;
        loop {
            self.skip_spaces();
            let mut n = String::new();
            while let Some(t) = self.raw() {
                match t.tok {
                    Tok::Ch(c @ ('0'..='9' | '.' | ',' | '+' | '-'), _) => n.push(c),
                    _ => {
                        self.r.push(t);
                        break;
                    }
                }
            }
            let n = match &n[..] {
                "" | "+" => 1.0,
                "-" => -1.0,
                n => n.parse().unwrap_or(f64::NAN),
            };
            self.keyword(&["true"]);
            let units = ["filll", "fill", "fil", "pt", "cm", "mm", "in", "em", "ex", "pc", "bp", "sp", "dd", "cc", "mu"];
            let unit = match self.keyword(&units) {
                Some("pt") => 1.0,
                Some("cm") => INCH / 2.54,
                Some("mm") => INCH / 25.4,
                Some("in") => INCH,
                Some("em") => 10.0,
                Some("ex") => 4.3,
                Some("pc") => 12.0,
                Some("bp") => INCH / 72.0,
                Some("dd") => 1.07,
                Some("cc") => 12.84,
                Some(_) => f64::NAN,
                None => match self.raw() {
                    Some(Token { tok: Tok::Cs(n), .. }) if names::is("length", &n) || self.page.lengths.contains_key(&*n) => {
                        self.page.get(&n)
                    }
                    Some(t) => {
                        self.r.push(t);
                        f64::NAN
                    }
                    None => f64::NAN,
                },
            };
            let first = *first.get_or_insert(n * unit);
            if self.keyword(&["plus", "minus"]).is_none() {
                return first;
            }
        }
    }

    /// A length that is all of `tokens`.
    fn length_in(&mut self, tokens: &[Token]) -> f64 {
        // A package's macros may only work under its tests.
        let tokens = if self.in_package { tokens.to_vec() } else { self.expand_list(tokens.to_vec()) };
        self.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.r.push_all(&tokens);
        let mut v = if self.page.unsure { f64::NAN } else { self.length() };
        while let Some(t) = self.raw().filter(|t| t.tok != Tok::Stop) {
            if !t.is_space() {
                v = f64::NAN;
            }
        }
        v
    }

    /// Reads what follows a command of the preamble that sets the page. False when `name` isn't one.
    pub fn set_page(&mut self, name: &str) -> bool {
        match name {
            "geometry" => {
                let a = self.arg();
                self.set_geometry(&a);
            }
            "newgeometry" => {
                let a = self.arg();
                self.page.geometry = Default::default();
                self.set_geometry(&a);
            }
            "setlength" | "addtolength" | "advance" => {
                let to = self.arg();
                let Some(Tok::Cs(to)) = to.iter().find(|t| !t.is_space()).map(|t| t.tok.clone()) else { return true };
                let v = if name == "advance" {
                    self.keyword(&["by"]);
                    self.length()
                } else {
                    let v = self.arg();
                    self.length_in(&v)
                };
                let was = if name == "setlength" { 0.0 } else { self.page.get(&to) };
                self.page.set(&to, was + v);
            }
            "textwidth" | "textheight" | "oddsidemargin" | "topmargin" | "headheight" | "headsep" | "hoffset" | "voffset"
            | "columnsep" => {
                // Read only, or set to a macro's argument: `\vbox to \textheight{`, `\textheight=#5`.
                let given = self.eat_ch('=');
                let below = !name.starts_with("text");
                let value = |t: &Token| match t.tok {
                    Tok::Ch('0'..='9' | '.', _) => true,
                    Tok::Ch('-', _) => below,
                    Tok::Cs(_) => given,
                    _ => false,
                };
                if let Some(t) = self.next_if(value) {
                    self.r.push(t);
                    let v = self.length();
                    self.page.set(name, v);
                }
            }
            _ => return false,
        }
        true
    }

    /// What a package that sets the page does when it is loaded. Its file, if the paper brings it, has been
    /// read; `page` is as it was before that.
    pub fn page_package(&mut self, name: &str, options: &[Token], page: Page) {
        if !matches!(name, "geometry" | "fullpage" | "a4wide") && !name.starts_with("usenix") {
            return;
        }
        self.page = page;
        if name == "geometry" {
            self.set_geometry(options);
        } else {
            self.page.set_package(name, plain(options).split(',').any(|o| o.trim() == "cm"));
        }
    }

    fn set_geometry(&mut self, options: &[Token]) {
        let mut g = self.page.geometry.clone();
        let mut read = true;
        for (key, v) in key_values(options) {
            if key == "pass" {
                return;
            }
            self.page.set_paper(if key == "paper" { plain(&v) } else { key.clone() }.as_str());
            // `margin={2cm,3cm}`
            let two = split(&v, |t| t.is_ch(','));
            let share = |i: usize| plain(two[i.min(two.len() - 1)]).parse().unwrap_or(f64::NAN);
            let [w, h] = self.page.edges();
            let a = self.length_in(two[0]);
            let b = if two.len() > 1 { self.length_in(two[1]) } else { a };
            let [x, y] = &mut g;
            match &key[..] {
                "margin" => {
                    (x.before, x.after) = (Some(a), Some(b));
                    (y.before, y.after) = (Some(a), Some(b));
                }
                "hmargin" => (x.before, x.after) = (Some(a), Some(b)),
                "vmargin" => (y.before, y.after) = (Some(a), Some(b)),
                "left" | "lmargin" | "inner" => x.before = Some(a),
                "right" | "rmargin" | "outer" => x.after = Some(a),
                "top" | "tmargin" => y.before = Some(a),
                "bottom" | "bmargin" => y.after = Some(a),
                "width" | "textwidth" | "totalwidth" => x.text = Some(a),
                "height" | "textheight" | "totalheight" => y.text = Some(a),
                "total" | "text" | "body" => (x.text, y.text) = (Some(a), Some(b)),
                "hscale" => x.text = Some(share(0) * w),
                "vscale" => y.text = Some(share(0) * h),
                "scale" => (x.text, y.text) = (Some(share(0) * w), Some(share(1) * h)),
                "columnsep" => self.page.set("columnsep", a),
                // Another page, or one that is set in a way not read here: the template's margins.
                "paperwidth" if (a - w).abs() < 2.0 => {}
                "paperheight" if (a - h).abs() < 2.0 => {}
                "paperwidth" | "paperheight" | "papersize" | "landscape" | "divide" | "hdivide" | "vdivide" => read = false,
                _ => {}
            }
        }
        if !read {
            g = [0, 1].map(|_| Side { before: Some(f64::NAN), ..Side::default() });
        }
        self.page.apply(g);
    }
}
