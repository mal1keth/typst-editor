//! Commands in running text.

use super::environment::float_kind;
use super::list::MAX_START;
use super::*;
use crate::project::ext;

impl Parser<'_> {
    /// Reads the arguments that `spec` lists, as names.txt has them; gives the one that is kept.
    pub fn read(&mut self, spec: &str) -> Vec<Token> {
        let mut kept = Vec::new();
        for c in spec.chars() {
            match c {
                's' => drop(self.x.star()),
                'o' => drop(self.x.opt()),
                'm' => drop(self.x.arg()),
                'A' | 'M' => kept = self.x.arg(),
                'p' => drop(self.x.between('(', ')')),
                'l' => drop(self.x.length()),
                'n' => {
                    self.x.eat_ch('=');
                    self.x.number();
                }
                'b' => {
                    // `\hbox to 3cm{...}`
                    if self.x.keyword(&["to", "spread"]).is_some() {
                        self.x.length();
                    }
                }
                'g' => drop(self.x.group()),
                't' => drop(self.x.raw()),
                'e' => {
                    // A plain TeX assignment: to the end of the line.
                    while let Some(t) = self.x.raw() {
                        let end = t.is_space() || t.is_cs("par") || t.tok == Tok::Stop || t.cat() == Some(Cat::Close);
                        let group = t.cat() == Some(Cat::Open);
                        if end || group {
                            self.x.r.push(t);
                        }
                        if end {
                            break;
                        }
                        if group {
                            self.x.arg();
                        }
                    }
                }
                _ => {}
            }
        }
        kept
    }

    /// `\verb|...|`
    pub fn verb(&mut self) -> String {
        let Some(d) = self.x.r.raw_char() else {
            // Inside a macro's argument: the tokens as written.
            let Some(d) = self.x.raw() else { return String::new() };
            let mut v = Vec::new();
            while let Some(t) = self.x.raw() {
                if t.tok == d.tok || t.tok == Tok::Stop || t.is_cs("par") {
                    break;
                }
                v.push(t);
            }
            return source(&v);
        };
        let d = if d == '*' { self.x.r.raw_char().unwrap_or('|') } else { d };
        let d = if d == '{' { '}' } else { d };
        self.x.r.raw_until(&d.to_string()).unwrap_or_default()
    }

    /// An address, where `%`, `#` and `_` are ordinary.
    pub(super) fn url_arg(&mut self) -> String {
        let s = match self.x.r.raw_braced() {
            Some(s) => s,
            None => {
                let a = self.x.arg();
                source(&a)
            }
        };
        let s = s.replace("\\textasciitilde", "~");
        let mut out = String::with_capacity(s.len());
        let mut c = s.trim().chars().peekable();
        while let Some(x) = c.next() {
            match x {
                '\\' if c.peek().is_some_and(|n| "%#_&~${}".contains(*n)) => out.extend(c.next()),
                '\n' | ' ' | '{' | '}' => {}
                x => out.push(x),
            }
        }
        out
    }

    fn cite(&mut self, form: &'static str, pos: Pos) -> Inl {
        self.x.star();
        let (before, after) = match (self.x.opt(), self.x.opt()) {
            (Some(a), Some(b)) => (a, b),
            (a, _) => (Vec::new(), a.unwrap_or_default()),
        };
        let keys = self.x.name_arg();
        // mciteplus marks the later works of a group with a star.
        let key = |k: &str| k.split_whitespace().collect::<Vec<_>>().join(" ");
        let keys =
            keys.split(',').map(key).map(|k| k.strip_prefix('*').filter(|k| !k.is_empty()).map_or(k.clone(), String::from));
        let keys: Vec<String> = keys.filter(|k| !k.is_empty()).collect();
        let notes = Box::new([self.inlines_from(&before), self.inlines_from(&after)]);
        self.cited.extend(keys.iter().cloned());
        self.cite_all |= form == "hidden" && keys.iter().any(|k| k == "*");
        Inl::Cite { keys, form, notes, pos }
    }

    fn heading(&mut self, level: usize, f: &mut Flow) {
        let star = self.x.star();
        self.x.opt();
        let a = self.x.arg();
        // `\section{Title\label{x}}`
        let t = self.new_target(TargetKind::Nothing);
        self.cur = Some(t);
        self.in_heading = Some(t);
        let title = self.inlines_from(&a);
        self.in_heading = None;
        self.targets[t].kind = TargetKind::Section { numbered: !star && level <= 3, title: plain_text(&title) };
        if !title.is_empty() {
            f.block(Blk::Head { level, title, target: t });
        }
    }

    pub(super) fn levels(&self, name: &str) -> usize {
        let n = match name {
            "part" | "chapter" => return 1,
            "section" => 1,
            "subsection" => 2,
            _ => 3,
        };
        n + usize::from(self.class.chapters)
    }

    fn image(&mut self, name: &str, opts: &[Token], pos: Pos) -> Image {
        let mut im = Image { path: name.to_owned(), width: None, height: None, turn: 0, page: 1, pages: None, problem: None };
        for (k, v) in key_values(opts) {
            match k.as_str() {
                "width" => im.width = length_of(&v),
                "height" => im.height = length_of(&v).filter(|h| !h.ends_with('%')),
                "angle" => im.turn = -(plain(&v).parse::<f64>().unwrap_or(0.0).round() as i32).rem_euclid(360),
                _ => {}
            }
        }
        // Every folder is searched for every picture.
        self.x.count(10 * self.front.image_dirs.len() as u64);
        let p = self.x.project;
        let good = ["pdf", "png", "jpg", "jpeg", "svg", "gif", "webp"];
        let bad = ["eps", "ps", "epsf", "tif", "tiff", "bmp", "emf", "wmf"];
        // `fig.eps` with a `fig.pdf` beside it: the one Typst can show wins.
        let stem = name.rsplit_once('.').filter(|(_, e)| bad.contains(&e.to_ascii_lowercase().as_str())).map_or(name, |(s, _)| s);
        let dirs = || std::iter::once("").chain(self.front.image_dirs.iter().map(String::as_str));
        let names = [(name, &good[..]), (stem, &good[..]), (name, &bad[..])];
        let find = |at| names.iter().find_map(|(n, exts)| dirs().find_map(|d| p.find_in(at, &format!("{d}{n}"), exts)));
        let found = (p.dirs().into_iter().chain([self.x.folder()]).find_map(find))
            .filter(|id| good.iter().chain(&bad).any(|e| ext(p.path(*id)).eq_ignore_ascii_case(e)));
        match found {
            Some(id) => {
                im.path = p.path(id).to_owned();
                let look = || known::look_at_image(p.path(id), p.bytes(id));
                (im.problem, im.pages) = self.images.entry(id).or_insert_with(look).clone();
            }
            None => im.problem = Some("no picture of this name is in the upload".into()),
        }
        if let Some(why) = &im.problem {
            self.x.report.add("image", format!("The image `{}` can't be shown: {why}", im.path), pos);
        }
        im
    }

    /// `\includepdf[pages=...]`: the pages, one below the other.
    fn pdf_pages(&mut self, im: Image, opts: &[Token], pos: Pos, f: &mut Flow) {
        let wanted = key_values(opts).into_iter().find(|(k, _)| k == "pages").map_or_else(|| "1".into(), |(_, v)| plain(&v));
        if im.pages.is_none() && wanted != "1" {
            self.x.report.add("image", format!("The number of pages in `{}` is not known; pages may be missing", im.path), pos);
        }
        let end = im.pages.unwrap_or(1);
        let pages = wanted.split(',').flat_map(|part| {
            let (a, b) = part.split_once('-').unwrap_or((part, part));
            a.trim().parse().unwrap_or(1).max(1)..=b.trim().parse().unwrap_or(end).min(end)
        });
        for page in pages {
            self.x.count(100);
            if self.x.over.is_some() {
                break;
            }
            f.par();
            f.line.push(Inl::Image(Box::new(Image { page, width: Some("100%".into()), ..im.clone() })));
        }
        f.par();
    }

    /// A command that draws: its source, to the end of its argument.
    pub fn drawing(&mut self, n: &str, pos: Pos) -> Inl {
        let mut v = vec![Token::cs(n)];
        while let Some(t) = self.x.raw() {
            if t.tok == Tok::Stop || matches!(t.cat(), Some(Cat::Close | Cat::Math)) {
                self.x.r.push(t);
                break;
            }
            let (open, end) = (t.cat() == Some(Cat::Open), t.is_ch(';') || t.is_cs("par"));
            v.push(t.clone());
            if open {
                self.x.r.push(t);
                v.extend(self.x.arg());
                v.push(Token::new(Tok::Ch('}', Cat::Close), Pos::NONE));
            }
            if open || end {
                break;
            }
        }
        self.unconverted(&format!("\\{n}"), source(&v), pos)
    }

    pub(super) fn command(&mut self, n: &str, pos: Pos, f: &mut Flow, end: End) {
        if self.algo.is_some() && self.algorithm_command(n, f) || self.front_command(n, f) {
            return;
        }
        if let Some(w) = names::get("text", n) {
            f.word(w);
            return;
        }
        if let Some(s) = names::get("style", n).and_then(style) {
            let a = self.x.arg();
            let mut v = self.blocks_from(&a);
            restyle(&[s], &mut v);
            f.add(v);
            return;
        }
        if let Some(s) = names::get("switch", n) {
            f.change(|v| match style(s) {
                Some(s) if v.contains(&s) => {}
                Some(s) => v.push(s),
                None => v.retain(|s| matches!(s, Style::Color(_) | Style::Size(_))),
            });
            return;
        }
        if let Some(k) = names::get("cite", n) {
            let c = self.cite(if k == n { "" } else { k }, pos);
            f.line.push(c);
            return;
        }
        if let Some(spec) = names::get("shown", n) {
            let a = self.read(spec);
            if spec.contains('M') {
                let m = self.math_from(&a);
                f.math(m);
                return;
            }
            let v = self.blocks_from(&a);
            if v.iter().any(|b| matches!(b, Blk::Mini { .. })) && matches!(n, "fbox" | "framebox") {
                let body = v.into_iter().flat_map(|b| if let Blk::Mini { body, .. } = b { body } else { vec![b] }).collect();
                return self.boxed(None, body, f);
            }
            f.add(v);
            return;
        }
        match n {
            "par" | "endgraf" => {
                // Many short paragraphs take far more memory than their tokens.
                self.x.count(20);
                f.par();
            }
            " " | "space" | ";" | ":" | ">" | "medspace" | "thickspace" | "newblock" => f.space(false),
            "nobreakspace" => f.line.push(Inl::Nbsp),
            "\\" | "newline" | "tabularnewline" | "cr" | "linebreak" | "break" => {
                self.read("so");
                f.line.push(Inl::Break);
            }
            "%" | "&" | "#" | "$" | "_" | "{" | "}" => f.word(n),
            "," | "thinspace" => f.line.push(Inl::Gap("thin".into())),
            "quad" => f.line.push(Inl::Gap("1em".into())),
            "enspace" | "enskip" => f.line.push(Inl::Gap("0.5em".into())),
            "qquad" => f.line.push(Inl::Gap("2em".into())),
            "hspace" => {
                self.x.star();
                let a = self.x.arg();
                // `0pt` only allows a line break.
                let zero = |l: &String| l.trim_start_matches(['0', '.']).starts_with(char::is_alphabetic);
                f.line.extend(length_of(&a).filter(|l| !zero(l)).map(Inl::Gap));
            }
            "hfill" | "hfil" | "hrulefill" => f.line.push(Inl::Fill),
            "vrule" | "hrule" => {
                if n == "hrule" {
                    f.par();
                }
                // `\vrule height 2pt depth -1.6pt width 23pt`: a dash if it has a width.
                let mut dash = false;
                while let Some(w) = self.x.keyword(&["width", "height", "depth"]) {
                    dash |= w == "width" && n == "vrule";
                    self.x.length();
                }
                if dash {
                    f.word("———");
                }
            }
            "(" => {
                let m = self.inline_math();
                f.math(m);
            }
            "[" => self.display_env("[", f),
            "`" | "'" | "^" | "\"" | "~" | "=" | "." | "u" | "v" | "H" | "c" | "k" | "r" | "d" | "b" | "t" => {
                let a = self.x.arg();
                let s = plain_text(&self.inlines_from(&a));
                f.word(&accent(n.chars().next().unwrap_or(' '), &s));
            }
            "color" => {
                self.x.opt();
                let c = self.x.name_arg();
                f.change(|s| {
                    s.retain(|s| !matches!(s, Style::Color(_)));
                    s.extend(color(&c).map(Style::Color));
                });
            }
            "textcolor" => {
                self.x.opt();
                let c = self.x.name_arg();
                let a = self.x.arg();
                let mut v = self.blocks_from(&a);
                if let Some(c) = color(&c) {
                    restyle(&[Style::Color(c)], &mut v);
                }
                f.add(v);
            }
            // The color of a column is put into each of its cells.
            "cellcolor" | "columncolor" => {
                self.x.opt();
                let c = self.x.name_arg();
                self.cell_fill = color(&c);
                if n == "columncolor" {
                    self.read("oo");
                }
            }
            "tiny" | "scriptsize" | "footnotesize" | "small" | "normalsize" | "large" | "Large" | "LARGE" | "huge" | "Huge" => {
                let size = match n {
                    "tiny" | "scriptsize" => Some("0.7em"),
                    "footnotesize" => Some("0.8em"),
                    "small" => Some("0.9em"),
                    "large" => Some("1.2em"),
                    "Large" => Some("1.4em"),
                    "LARGE" => Some("1.7em"),
                    "huge" => Some("2em"),
                    "Huge" => Some("2.5em"),
                    _ => None,
                };
                // Tables only get smaller.
                self.size = size.filter(|s| s.starts_with('0'));
                if matches!(end, End::Brace | End::Env | End::Stop) && !self.in_float {
                    f.change(|s| {
                        s.retain(|s| !matches!(s, Style::Size(_)));
                        s.splice(0..0, size.map(Style::Size));
                    });
                }
            }
            "centering" | "Centering" | "center" => {
                f.centered |= end != End::File && !self.in_float && end != End::Cell;
            }
            "part" | "chapter" | "section" | "subsection" | "subsubsection" | "sect" => self.heading(self.levels(n), f),
            "paragraph" | "subparagraph" => {
                self.read("so");
                let mut v = self.inline_arg();
                f.par();
                // A label after a run-in heading names the section it is in.
                if !v.is_empty() {
                    if let Some(Inl::Text(s)) = v.last_mut() {
                        if s.ends_with(|c: char| c.is_alphanumeric()) {
                            s.push('.');
                        }
                    }
                    f.line.push(Inl::Styled(Style::Strong, v));
                    f.line.push(Inl::Space(true));
                    self.x.skip_spaces();
                }
            }
            "appendix" | "appendices" => f.block(Blk::Appendix),
            "tableofcontents" => f.block(Blk::Outline),
            "label" => {
                let l = self.x.name_arg();
                // A line of an algorithm, unless the label follows the caption or ends the algorithm.
                let text = !f.line.iter().all(|i| matches!(i, Inl::Space(_)));
                let end = self.x.next_if(|t| t.is_cs("end"));
                let whole = end.is_some() || matches!(f.blocks.last(), Some(Blk::Caption { .. }));
                end.into_iter().for_each(|t| self.x.r.push(t));
                let steps = self.algo.as_ref().filter(|_| text || !whole);
                if let Some(n) = steps.map(|a| a.lines + usize::from(a.e2 && text)).filter(|n| *n > 0) {
                    let t = self.new_target(TargetKind::Text(n.to_string()));
                    self.label_for(&l, t, pos);
                    f.line.push(Inl::Anchor(t));
                    return;
                }
                let new = self.cur.is_none();
                self.label(&l, pos);
                if let Some(t) = self.cur.filter(|_| new) {
                    f.line.push(Inl::Anchor(t));
                }
                self.nothing_left(f);
            }
            _ if names::is("ref", n) => {
                self.x.star();
                let l = self.x.name_arg();
                let kind = match names::get("ref", n) {
                    Some("equation") => RefKind::Equation,
                    Some("page") => RefKind::Page,
                    Some("named") => RefKind::Named,
                    Some("name") => RefKind::Name,
                    _ => RefKind::Number,
                };
                let several = n.to_ascii_lowercase().ends_with("cref");
                let labels = l.split(|c| several && c == ',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect();
                f.line.push(Inl::Ref { labels, kind, pos });
            }
            "hyperref" => {
                let l = self.x.opt().map(|o| plain(&o));
                let body = self.inline_arg();
                match l {
                    Some(label) => f.line.push(Inl::Jump { label, body }),
                    None => f.line.extend(body),
                }
            }
            "hypertarget" => {
                self.x.arg();
                let a = self.x.arg();
                let v = self.blocks_from(&a);
                f.add(v);
            }
            "path" => {
                let u = self.url_arg();
                f.line.push(Inl::Code(u));
            }
            "url" | "nolinkurl" | "burl" => {
                let url = self.url_arg();
                f.link(url, Vec::new());
            }
            "doi" | "bdoi" => {
                let u = self.url_arg();
                let url = if u.starts_with("http") { u.clone() } else { format!("https://doi.org/{u}") };
                f.link(url, vec![Inl::Text(u)]);
            }
            "href" => {
                self.x.opt();
                let url = self.url_arg();
                let body = self.inline_arg();
                f.link(url, body);
            }
            "Eprint" | "eprint" => {
                let url = self.url_arg();
                let body = self.x.group().map(|g| self.inlines_from(&g)).unwrap_or_default();
                if url.starts_with("http") {
                    f.link(url, body);
                } else {
                    f.word(&url);
                    f.line.extend(body);
                }
            }
            "footnotemark" => {
                let mark = self.x.opt().map(|o| plain(&o)).unwrap_or_default();
                let named = !mark.is_empty();
                let open = self.open_marks.entry(mark).or_default();
                let i = open.last().copied().filter(|_| named).unwrap_or_else(|| {
                    self.marks.push((Vec::new(), 0));
                    open.push(self.marks.len() - 1);
                    self.marks.len() - 1
                });
                self.marks[i].1 += 1;
                f.line.push(Inl::Mark(i));
            }
            "footnote" | "footnotetext" | "thanks" | "endnote" | "tablefootnote" | "blfootnote" | "marginpar" | "marginnote"
            | "sidenote" => {
                let mark = self.x.opt().map(|o| plain(&o)).unwrap_or_default();
                let a = self.x.arg();
                let cur = self.cur;
                let b = self.blocks_from(&a);
                self.cur = cur;
                if b.is_empty() {
                    return;
                }
                // The note of a mark set before, unless several without a number wait for one.
                if let Some([i]) = self.open_marks.get(&mark).filter(|_| n == "footnotetext").map(|v| &v[..]) {
                    self.marks[*i].0 = b;
                    self.open_marks.remove(&mark);
                    return;
                }
                // A `\thanks` between the front matter, as amsart has it, belongs to the title.
                let title = n == "thanks" && f.line.is_empty() && !self.front.title.is_empty();
                (if title { &mut self.front.title } else { &mut f.line }).push(Inl::Note(b));
            }
            "includegraphics" | "epsfig" | "psfig" | "epsfbox" | "epsffile" | "includesvg" | "includepdf" | "plotone"
            | "plottwo" => {
                self.x.star();
                let mut opts = self.x.opt().unwrap_or_default();
                // The old `[x,y][X,Y]` bounding box form.
                self.x.opt();
                let a = self.x.arg();
                let a = self.x.expand_list(a);
                let mut names = vec![plain(&a)];
                if n == "plottwo" {
                    names.push(self.x.name_arg());
                }
                if matches!(n, "epsfig" | "psfig") {
                    names = key_values(&a).iter().filter(|(k, _)| k == "file" || k == "figure").map(|(_, v)| plain(v)).collect();
                    opts = a;
                }
                for name in names {
                    let im = self.image(&name, &opts, pos);
                    if n == "includepdf" && im.problem.is_none() {
                        self.pdf_pages(im, &opts, pos, f);
                    } else {
                        f.line.push(Inl::Image(Box::new(im)));
                    }
                }
            }
            "caption" | "captionof" | "tablecaption" | "figcaption" | "topcaption" | "bicaption" | "captionabove"
            | "captionbelow" | "subcaption" => {
                let star = self.x.star();
                let kind = match n {
                    "captionof" => float_kind(&self.x.name_arg()).map(TargetKind::Float),
                    "subcaption" => Some(TargetKind::Part),
                    _ => None,
                };
                self.x.opt();
                let a = self.x.arg();
                if star {
                    // It has no number.
                    let v = vec![Blk::Par(self.inlines_from(&a))];
                    f.par();
                    f.blocks.extend(if self.in_float { v } else { vec![Blk::Aligned("center", v)] });
                    return;
                }
                let around = self.captions.last_mut().map(|c| (c.0, std::mem::replace(&mut c.1, true)));
                let kind = kind.or_else(|| around.map(|(t, _)| self.targets[t].kind.clone()));
                let kind = kind.unwrap_or(TargetKind::Float(FloatKind::Figure));
                let t = match around {
                    Some((t, false)) if self.targets[t].kind == kind => t,
                    _ => self.new_target(kind),
                };
                self.cur = Some(t);
                let text = self.inlines_from(&a);
                f.block(Blk::Caption { text, target: t });
            }
            "subfigure" | "subfloat" | "subcaptionbox" | "subtable" | "subfig" => {
                let t = self.new_target(TargetKind::Part);
                let was = self.cur.replace(t);
                self.x.star();
                let caption = if n == "subcaptionbox" { Some(self.x.arg()) } else { self.x.opt() };
                let caption = self.x.opt().filter(|_| n != "subcaptionbox").or(caption);
                self.x.opt();
                let caption = caption.map(|c| self.inlines_from(&c));
                let a = self.x.arg();
                let mut body = self.blocks_from(&a);
                let c = take_caption(&mut body);
                self.cur = was;
                f.block(Blk::Part { body, caption: caption.or(c), target: t, width: None });
            }
            "bibliographystyle" => self.bib_style = self.x.name_arg(),
            "bibliography" | "addbibresource" | "bibselect" | "bibfiles" | "printbibliography" => {
                self.x.opt();
                if n != "printbibliography" {
                    let b = self.x.name_arg();
                    // The path of one that is next to the file being read: it is looked for at the end.
                    let path = |s: &str| self.x.find(s, &["bib"]).map_or(s, |id| self.x.project.path(id)).to_owned();
                    let files: Vec<String> = b.split(',').map(|s| path(s.trim())).collect();
                    self.bib_files.extend(files);
                }
                if n.ends_with("bibliography") && !std::mem::replace(&mut self.saw_bibliography, true) {
                    f.block(Blk::Bibliography);
                }
            }
            "setcounter" => {
                let (c, v) = (self.x.name_arg(), self.x.name_arg());
                if c.starts_with("enum") {
                    self.enum_start = Some(v.parse::<usize>().unwrap_or(0).min(MAX_START) + 1);
                }
            }
            "verb" | "lstinline" | "mintinline" => {
                if n != "verb" {
                    self.x.opt();
                }
                if n == "mintinline" {
                    self.x.arg();
                }
                let s = self.verb();
                f.line.push(Inl::Code(s));
            }
            "lstinputlisting" | "verbatiminput" | "inputminted" => {
                self.x.opt();
                let lang = if n == "inputminted" { self.x.name_arg() } else { String::new() };
                let file = self.x.name_arg();
                let p = self.x.project;
                match self.x.find(&file, &["tex", "txt"]).and_then(|id| std::str::from_utf8(p.bytes(id)).ok()) {
                    Some(text) => {
                        self.x.count(text.len() as u64);
                        f.block(Blk::Verbatim { lang, text: crate::project::clean(text.to_owned()) });
                    }
                    None => {
                        let i = self.unconverted(&format!("\\{n}"), format!("\\{n}{{{file}}}"), pos);
                        f.line.push(i);
                    }
                }
            }
            "xspace" => {
                if let Some(t) = self.x.raw() {
                    let word = matches!(&t.tok, Tok::Ch(_, Cat::Letter | Cat::Open | Cat::Math))
                        || matches!(&t.tok, Tok::Cs(n) if n.len() > 1);
                    let end = t.is_cs("par");
                    self.x.r.push(t);
                    if word && !end {
                        f.space(false);
                    }
                }
            }
            "multicolumn" => self.read_multicolumn(),
            "multirow" | "multirowcell" => {
                let b = self.read_multirow(n == "multirow");
                f.add(b);
            }
            _ if names::is("drawing", n) => {
                let i = self.drawing(n, pos);
                f.line.push(i);
            }
            "unconverted@file" => {
                let file = self.x.name_arg();
                f.line.push(Inl::Unconverted(format!("\\input{{{file}}}")));
            }
            "begingroup" | "bgroup" => {
                self.x.open_group();
                f.settle();
                f.groups.push(f.set.clone());
            }
            "endgroup" | "egroup" => {
                self.x.close_group();
                let was = f.groups.pop().unwrap_or_default();
                f.change(|s| *s = was);
            }
            // A subfile names its main document here.
            "documentclass" if self.begun => drop(self.read("om")),
            "documentclass" | "documentstyle" | "LoadClass" => {
                let o = self.x.opt().map(|o| plain(&o)).unwrap_or_default();
                let c = self.x.name_arg();
                self.x.opt();
                self.set_class(&c, &o);
                if n == "documentstyle" {
                    for p in o.split(',') {
                        self.x.packages.insert(p.trim().to_owned());
                        let page = self.x.page.clone();
                        self.x.load(p.trim(), "sty");
                        self.x.page_package(p.trim(), &[], page);
                    }
                }
            }
            _ if !self.begun && self.x.set_page(n) => {}
            "twocolumn" => {
                self.class.two_columns = true;
                let o = self.x.opt().unwrap_or_default();
                let v = self.blocks_from(&o);
                f.add(v);
            }
            "newacronym" | "acro" | "newacro" | "acrodef" => {
                self.x.opt();
                let key = self.x.name_arg();
                let short = if n == "newacronym" { Some(self.x.arg()) } else { self.x.opt() };
                let long = self.x.arg();
                let short = short.unwrap_or_else(|| key.chars().map(Token::other).collect());
                if n == "acro" {
                    // The list of acronyms itself.
                    f.par();
                    let (short, long) = (self.inlines_from(&short), self.inlines_from(&long));
                    f.line.push(Inl::Styled(Style::Strong, short));
                    f.word(" ");
                    f.line.extend(long);
                    f.par();
                }
                self.acronyms.insert(key, (short, long, false));
            }
            "setacronymstyle" => {
                // `long-sc-short`, `sc-short-long`, `footnote-sc`.
                if self.x.name_arg().split('-').any(|part| part == "sc") {
                    self.x.packages.insert("smallcaps".into());
                } else {
                    self.x.packages.remove("smallcaps");
                }
            }
            "DeclareAcronym" => {
                let key = self.x.name_arg();
                let kv = key_values(&self.x.arg());
                let form = |name: &str| kv.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
                if let (Some(short), Some(long)) = (form("short"), form("long")) {
                    self.acronyms.insert(key, (short, long, false));
                }
            }
            _ if names::is("acronym", n) => self.acronym(n, f),
            "item" => {
                // Outside a list.
                f.par();
                let o = self.x.opt().unwrap_or_default();
                let v = self.inlines_from(&o);
                f.line.extend(v);
                f.space(false);
            }
            "qed" | "qedsymbol" | "blacksquare" | "Box" | "square" | "eop" => {
                f.line.push(Inl::Fill);
                f.math(if n == "blacksquare" { "square.filled" } else { "square.stroked" }.into());
            }
            "blackboard@" | "fraktur@" => {
                // An old alphabet font: the letters after it.
                self.x.skip_spaces();
                let mut s = Vec::new();
                while let Some(t) = self.x.raw() {
                    let Tok::Ch(c, Cat::Letter) = t.tok else {
                        self.x.r.push(t);
                        break;
                    };
                    s.push(c.to_string());
                }
                f.math(format!("{}({})", if n == "fraktur@" { "frak" } else { "bb" }, s.join(" ")));
            }
            _ => self.other_command(n, pos, f),
        }
    }

    /// `\ac`, `\gls` and their relatives: the long form with the first use, the short one after it.
    fn acronym(&mut self, n: &str, f: &mut Flow) {
        self.read("so");
        let k = self.x.name_arg();
        let what = names::get("acronym", n).unwrap_or_default();
        let Some((short, long, seen)) = self.acronyms.get_mut(&k) else {
            f.word(&k);
            return;
        };
        if matches!(what, "reset" | "unset") {
            *seen = what == "unset";
            return;
        }
        let (short, long, seen) = (short.clone(), long.clone(), std::mem::replace(seen, true));
        // Read again for each use, so the limits on reading cover the copies.
        let (mut short, long) = (self.inlines_from(&short), self.inlines_from(&long));
        if self.x.packages.contains("smallcaps") {
            short = styled(&[Style::SmallCaps], short);
        }
        let first = !seen && plain_text(&short) != plain_text(&long);
        let end = if what == "plural" { "s" } else { "" };
        match what {
            "short" => f.line.extend(short),
            "long" => f.line.extend(long),
            _ if first || what == "full" => {
                f.line.extend(long);
                f.word(&format!("{end} ("));
                f.line.extend(short);
                f.word(&format!("{end})"));
            }
            _ => {
                f.line.extend(short);
                f.word(end);
            }
        }
    }

    /// A symbol given by its number in a font.
    fn symbol(&mut self, f: &mut Flow, c: Option<char>, source: String, pos: Pos) {
        match c {
            Some(c) => f.word(&c.to_string()),
            None => {
                let i = self.unconverted("\\char", source, pos);
                f.line.push(i);
            }
        }
    }

    fn other_command(&mut self, n: &str, pos: Pos, f: &mut Flow) {
        if let Some((b, cost)) = self.again.get(n).cloned() {
            self.x.count(cost);
            self.x.star();
            f.par();
            f.add(b);
            return;
        }
        match n {
            "lstset" | "lstdefinestyle" | "lstdefinelanguage" => {
                if n != "lstset" {
                    self.read("om");
                }
                let o = self.x.arg();
                self.escapes(&o);
                return;
            }
            "char" => {
                let code = self.x.number();
                let c = u32::try_from(code).ok().and_then(char::from_u32).filter(|c| (' '..='~').contains(c));
                return self.symbol(f, c, format!("\\char{code}"), pos);
            }
            "ding" => {
                let code = self.x.name_arg();
                let c = match code.parse::<u32>() {
                    Ok(c @ 33..=126) => char::from_u32(c - 32 + 0x2700),
                    Ok(c @ 172..=181) => char::from_u32(c - 172 + 0x2460),
                    _ => None,
                };
                return self.symbol(f, c, format!("\\ding{{{code}}}"), pos);
            }
            _ => {}
        }
        if n.starts_with("todo") || names::is("left-out", n) {
            self.read(names::skipped(n).unwrap_or("om"));
            self.x.report.add("dropped", format!("`\\{n}` and its text were left out"), pos);
            return;
        }
        if let Some(spec) = names::skipped(n) {
            // `\pagebreak[2]` is only a hint.
            let hint = n == "pagebreak" && self.x.opt().is_some_and(|how| plain(&how) != "4");
            if let Some(end) = names::get("page-end", n).filter(|_| !hint && !self.in_float) {
                // Many of them take far more memory than their tokens.
                self.x.count(20);
                f.settle();
                f.page_end = Some((f.line.len(), end == "page"));
            }
            // What ends a paragraph in LaTeX ends it here.
            let apart = names::is("apart", n);
            if names::is("paragraph-end", n) || apart && f.line.iter().all(|i| matches!(i, Inl::Space(_))) {
                f.par();
            }
            self.read(spec);
            let word = |t: &Token| matches!(t.tok, Tok::Ch(c, _) if c.is_alphanumeric()) || t.cat() == Some(Cat::Math);
            if let Some(t) = apart.then(|| self.x.raw()).flatten() {
                if word(&t) {
                    f.space(false);
                }
                self.x.r.push(t);
            }
            // The title comes before all text here, and so before a break in front of it.
            if n == "maketitle" && f.blocks.iter().all(|b| matches!(b, Blk::PageEnd(_))) {
                f.blocks.clear();
                f.files.iter_mut().for_each(|file| file.0 = 0);
            }
            self.nothing_left(f);
            return;
        }
        // Greek letters and other symbols used outside a formula.
        if let Some((s, k)) = symbol(n) {
            if s.chars().count() == 1 && !s.is_ascii() {
                f.word(s);
            } else if k != Kind::Space {
                f.math(if matches!(k, Kind::Open | Kind::Close) { format!("\\{s}") } else { s.to_owned() });
            }
            return;
        }
        if n.contains('@') || n.starts_with("the") && self.x.is_macro(n) {
            // Class internals that reached the text.
            return;
        }
        // A formula written without dollar signs.
        let formula = matches!(n, "frac" | "sqrt" | "operatorname" | "infer" | "inferrule" | "reflectbox");
        if formula || names::is("font", n) || names::is("call", n) || self.x.operators.contains_key(n) {
            let m = self.math_from_text(n, pos);
            f.math(m);
            return;
        }
        let i = self.unconverted(&format!("\\{n}"), format!("\\{n}"), pos);
        f.line.push(i);
    }

    /// A command that leaves nothing shouldn't leave two spaces.
    fn nothing_left(&mut self, f: &Flow) {
        if matches!(f.line.last(), Some(Inl::Space(_))) {
            self.x.skip_spaces();
        }
    }
}

fn style(name: &str) -> Option<Style> {
    Some(match name {
        "bold" => Style::Strong,
        "italic" => Style::Emph,
        "mono" => Style::Mono,
        "sans" => Style::Sans,
        "smallcaps" => Style::SmallCaps,
        "underline" => Style::Underline,
        "strike" => Style::Strike,
        "highlight" => Style::Highlight,
        "super" => Style::Super,
        "sub" => Style::Sub,
        _ => return None,
    })
}
