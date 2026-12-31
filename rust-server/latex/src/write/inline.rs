//! Running text: escaping, styles, references, citations and formulas.

use super::{indent, path, string, At, Writer};
use crate::math::{breakable, Eq};
use crate::names;
use crate::text::{only_space, plain_text, Blk, FloatKind, Image, Inl, RefKind, Style, TargetKind};
use crate::token::Pos;

/// Text as markup. `before` is what it follows; `next` is the character after it, if known.
fn escape(s: &str, before: &str, next: Option<char>, at: At) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    let c: Vec<char> = s.chars().collect();
    let line_start = |out: &str| {
        let t = if out.is_empty() { before } else { out };
        let t = t.trim_end_matches(' ');
        t.is_empty() || t.ends_with('\n') || (out.is_empty() && t.ends_with('['))
    };
    let prior = |out: &str| out.chars().next_back().or_else(|| before.chars().next_back());
    for (i, &x) in c.iter().enumerate() {
        let after = c.get(i + 1).copied().or(if i + 1 == c.len() { next } else { None });
        match x {
            '\\' | '*' | '_' | '#' | '$' | '[' | ']' | '`' | '@' | '<' | '>' | '~' => {
                if x == '>' || x == '<' && after.is_some_and(char::is_whitespace) {
                    out.push(x);
                } else {
                    out.push('\\');
                    out.push(x);
                }
            }
            '/' if after == Some('/')
                || after == Some('*')
                || matches!(prior(&out).or(at.close), Some('/' | '*'))
                || (line_start(&out) && after.is_none_or(char::is_whitespace)) =>
            {
                out.push_str("\\/")
            }
            '=' | '+' if line_start(&out) => {
                out.push('\\');
                out.push(x);
            }
            '-' => {
                if line_start(&out) || matches!(after, Some('?')) || prior(&out) == Some('-') {
                    out.push('\\');
                }
                out.push('-');
            }
            '–' | '—' => {
                if prior(&out) == Some('-') || matches!(after, Some('-' | '–' | '—' | '?')) || line_start(&out) {
                    out.push(x);
                } else {
                    out.push_str(if x == '–' { "--" } else { "---" });
                }
            }
            '…' => out.push_str("..."),
            '.' => {
                // `1.` at the start of a line would be a list.
                let mut back = out.chars().rev().chain(before.chars().rev()).peekable();
                let number = back.next_if(char::is_ascii_digit).is_some();
                while back.next_if(char::is_ascii_digit).is_some() {}
                let start = back.find(|c| *c != ' ').is_none_or(|c| c == '\n');
                if number && start && after.is_none_or(char::is_whitespace) {
                    out.push('\\');
                }
                out.push('.');
            }
            '‘' => {
                let ok = prior(&out).is_none_or(|c| c.is_whitespace() || matches!(c, '(' | '"'))
                    && after.is_some_and(char::is_alphanumeric);
                out.push(if ok { '\'' } else { '‘' });
            }
            '’' => out.push(if prior(&out).is_some_and(char::is_alphanumeric) && after.is_none_or(|c| c != '”') {
                '\''
            } else {
                '’'
            }),
            '“' => {
                let ok = prior(&out).is_none_or(|c| c.is_whitespace() || c == '(') && after.is_some_and(char::is_alphanumeric);
                out.push(if ok { '"' } else { '“' });
            }
            '”' => {
                let ok = prior(&out).is_some_and(|c| c.is_alphanumeric() || matches!(c, '.' | ',' | '!' | '?'))
                    && !after.is_some_and(char::is_alphanumeric);
                out.push(if ok { '"' } else { '”' });
            }
            '"' | '\'' => {
                out.push('\\');
                out.push(x);
            }
            ':' if at.term => out.push_str("\\:"),
            _ => out.push(x),
        }
    }
    out
}

/// The first character `i` will write, as far as it matters to what stands before it; None when
/// it may write nothing.
fn starts(i: &Inl) -> Option<char> {
    match i {
        Inl::Anchor(_) | Inl::Cite { form: "hidden", .. } => None,
        Inl::Text(s) | Inl::Code(s) => s.chars().next(),
        Inl::Space(_) | Inl::Display(_) | Inl::Break | Inl::Gap(_) | Inl::Fill => Some(' '),
        Inl::Nbsp => Some('~'),
        Inl::Styled(Style::Strong, _) => Some('*'),
        Inl::Styled(_, v) => v.iter().find_map(starts),
        Inl::Math(_) => Some('$'),
        Inl::Cite { notes, .. } if !notes[0].is_empty() => Some('['),
        Inl::Ref { .. } | Inl::Cite { .. } => Some('@'),
        _ => Some('#'),
    }
}

/// `@name` reads on into letters, digits, `-`, `_`, and into `.` and `:` when more follows.
fn ends_name(c: char) -> bool {
    match c {
        '-' | '_' => false,
        c if c.is_ascii() => !c.is_alphanumeric(),
        c => c.is_whitespace() || "‘’“”«»".contains(c),
    }
}

/// What follows a reference: `.x` and `:x` would be read as part of its name.
fn bare_next(t: &str) -> Option<char> {
    let mut c = t.chars();
    let first = c.next()?;
    let second = c.find(|c| !matches!(c, '.' | ':'));
    if matches!(first, '.' | ':') && second.is_some_and(|c| !ends_name(c)) {
        return Some('\u{e003}');
    }
    Some(first)
}

/// The word before a reference when it names the thing, and where it starts.
fn word_before(out: &str) -> Option<(usize, String)> {
    let t = out.strip_suffix('~').or_else(|| out.strip_suffix(' ')).or_else(|| out.strip_suffix('\n'))?;
    let t = t.trim_end_matches([' ', '~']);
    let from = t
        .rfind(|c: char| !(c.is_alphabetic() || c == '.' || c == '§'))
        .map_or(0, |i| i + t[i..].chars().next().map_or(1, char::len_utf8));
    let w = &t[from..];
    // `(Fig.` and `[Fig.` are fine; `\Fig` or `_Fig` are not plain words.
    if t[..from].ends_with(['\\', '_', '*', '#', '@', '`', '$', '-']) {
        return None;
    }
    names::is("naming", w).then(|| (from, w.to_owned()))
}

/// `@name`, or a call of `f` where the text after it would be read as part of the name.
fn at_name(name: &str, next: Option<char>, f: &str) -> String {
    if !name.ends_with(['.', ':']) && next.is_none_or(ends_name) {
        format!("@{name}")
    } else {
        format!("#{f}(<{name}>)")
    }
}

/// A link that goes nowhere outside the document, or can't be a link.
fn no_address(url: &str) -> bool {
    url.starts_with('#') || url.len() > 2000
}

impl Writer<'_> {
    pub(super) fn inlines(&mut self, v: &[Inl], at: At) -> String {
        let doc = self.doc;
        let mut open = Vec::new();
        let v = if v.iter().any(|i| self.unwrapped(i).is_some()) {
            self.unwrap(v, &mut open);
            &open[..]
        } else {
            v
        };
        // What follows each item, and what follows a reference there, `skip` bytes of it left out.
        let mut nexts = vec![at.close; v.len() + 1];
        for (i, x) in v.iter().enumerate().rev() {
            nexts[i] = starts(x).or(nexts[i + 1]);
        }
        let after_ref = |i: usize, skip: usize| match v.get(i + 1) {
            Some(Inl::Text(t)) => {
                let mut t = t[skip..].to_owned();
                t.extend(nexts[i + 2]);
                bare_next(&t)
            }
            _ => nexts[i + 1],
        };
        let mut out = String::new();
        // The last thing written was `#...`, which a bracket or a dot would continue.
        let mut code = false;
        // A reference took in the brackets around it: `(\ref{x})`.
        let mut bracket = false;
        for (i, x) in v.iter().enumerate() {
            let next = nexts[i + 1];
            let was = out.len();
            let mut is_code = None;
            let mut s = match x {
                Inl::Text(t) => {
                    let t = if std::mem::take(&mut bracket) { &t[1..] } else { t };
                    is_code = Some(false);
                    escape(t, &out, next, at)
                }
                Inl::Space(_) if out.is_empty() || out.ends_with(['\n', ' ']) => continue,
                Inl::Space(nl) => if *nl && !at.term { "\n" } else { " " }.into(),
                Inl::Nbsp => "~".into(),
                Inl::Math(m) => {
                    if m.contains('^') && m.contains('_') {
                        self.now.uses.insert("stacked");
                    }
                    // In em.
                    let column = 72.0 * doc.class.page.column(doc.class.two_columns) / doc.class.size.unwrap_or(10.0);
                    let m = if at.cell { m.clone() } else { breakable(m.trim(), column, &doc.operators) };
                    let m = self.fill(&m);
                    let m = m.trim();
                    if only_space(m) {
                        out.push_str(if out.is_empty() { "" } else { " #h(1em) " });
                        continue;
                    }
                    format!("${m}$")
                }
                Inl::Display(e) => {
                    let s = self.display(e);
                    let lead = if out.is_empty() { "" } else { "\n" };
                    out.truncate(out.trim_end_matches([' ', '\n']).len());
                    is_code = Some(false);
                    format!("{lead}{s}{}", if i + 1 < v.len() { "\n" } else { "" })
                }
                Inl::Styled(style, inner) => {
                    let (s, c) = self.styled(style, inner, &out, next, at);
                    is_code = Some(c);
                    s
                }
                Inl::Ref { labels, kind, pos } => {
                    let mut next = after_ref(i, 0);
                    if let ([l], Some('('), Some(Inl::Text(t))) = (&labels[..], out.chars().next_back(), v.get(i + 1)) {
                        let equation = |t: usize| doc.targets[t].kind == TargetKind::Equation;
                        if t.starts_with(')') && *kind != RefKind::Page && self.target(l).is_some_and(equation) {
                            out.pop();
                            bracket = true;
                            next = after_ref(i, 1);
                        }
                    }
                    self.reference(labels, *kind, *pos, &mut out, next)
                }
                Inl::Cite { keys, form, notes, pos } => {
                    let s = self.cite(keys, form, notes, *pos, after_ref(i, 0));
                    is_code = Some(s.rsplit(' ').next().is_some_and(|l| l.starts_with('#')) || s.ends_with(')'));
                    s
                }
                Inl::Link { url, .. } if no_address(url) => escape(url, &out, next, at),
                Inl::Link { url, body } => {
                    let whole = url.contains("://") || url.starts_with("mailto:");
                    let to = if whole { url.clone() } else { format!("https://{url}") };
                    let text = match (&body[..], whole) {
                        ([], true) => String::new(),
                        ([], false) => format!("[{}]", escape(url, "[", None, At::default())),
                        _ => format!("[{}]", self.inlines(body, At::default())),
                    };
                    format!("#link({}){text}", string(&to))
                }
                Inl::Jump { label, body } => {
                    let n = self.target(label).and_then(|t| self.names.get(&t)).cloned().unwrap_or_default();
                    format!("#link(<{n}>)[{}]", self.inlines(body, At::default()))
                }
                // A footnote belongs right after the word.
                Inl::Note(b) => format!("#footnote[{}]", self.blocks(b, At::default()).trim()),
                Inl::Mark(i) => {
                    let (text, times) = &doc.marks[*i];
                    if text.is_empty() {
                        continue;
                    }
                    let own = self.now.repeated && !self.now.noted.contains(i);
                    let name = if *times > 1 && !own { format!("note-{i}") } else { String::new() };
                    if own || self.now.noted.insert(*i) {
                        let label = if name.is_empty() { name } else { format!(" <{name}>") };
                        format!("#footnote[{}]{label}", self.blocks(text, At::default()).trim())
                    } else {
                        format!("#footnote(<{name}>)")
                    }
                }
                Inl::Code(s) if s.contains('`') || s.trim() != s || s.is_empty() => format!("#raw({})", string(s)),
                Inl::Code(s) => format!("`{s}`"),
                Inl::Image(im) => {
                    let alone = v.iter().filter(|i| !matches!(i, Inl::Space(_) | Inl::Break | Inl::Gap(_))).count() == 1;
                    let image = self.image(im, None);
                    // An image is a block of its own unless a box puts it in the line.
                    if alone || !image.starts_with("image(") {
                        format!("#{image}")
                    } else {
                        format!("#box({image})")
                    }
                }
                Inl::Break => {
                    let last = v[i + 1..].iter().all(|i| matches!(i, Inl::Space(_) | Inl::Break));
                    if last || out.is_empty() || out.ends_with(" \\\n") {
                        continue;
                    }
                    out.truncate(out.trim_end_matches([' ', '\n']).len());
                    if at.term { " " } else { " \\\n" }.into()
                }
                Inl::Fill => "#h(1fr)".into(),
                Inl::Gap(l) if l == "thin" => "\u{2009}".into(),
                Inl::Gap(l) => format!("#h({l})"),
                Inl::Anchor(t) => match self.label(*t) {
                    l if l.is_empty() => continue,
                    l => format!("#metadata(none){l}"),
                },
                Inl::Unconverted(src) => self.unconverted(src),
                Inl::Blocks(b) => format!("#[\n{}\n]", indent(&self.blocks(b, At::default()), 2)),
            };
            if !self.check(s.len() + 1) {
                break;
            }
            if s.is_empty() {
                continue;
            }
            let goes_on = s.starts_with(['(', '[', ';'])
                || s.starts_with('.')
                    && s[1..].chars().next().or(next).is_some_and(|c| c.is_alphabetic() || c == '_' || c == '.');
            if code && was == out.len() && goes_on {
                s.insert(0, ';');
            }
            code = is_code.unwrap_or(s.starts_with(['#', ';'])) && s.ends_with([')', ']']);
            out.push_str(&s);
        }
        // A line break at the end does nothing, and its `\` would escape what closes the text.
        while let Some(t) = out.trim_end().strip_suffix(" \\") {
            out.truncate(t.len());
        }
        out
    }

    /// The content of what is written without marks or brackets of its own.
    fn unwrapped<'b>(&mut self, i: &'b Inl) -> Option<&'b [Inl]> {
        match i {
            Inl::Styled(Style::Sans, b) => Some(b),
            Inl::Link { url, body } if no_address(url) && !body.is_empty() => Some(body),
            Inl::Jump { label, body } => {
                let gone = self.target(label).is_none_or(|t| !self.names.contains_key(&t));
                gone.then_some(&body[..])
            }
            _ => None,
        }
    }

    /// Puts such content in line with what stands around it, so that each sees its neighbours.
    fn unwrap(&mut self, v: &[Inl], out: &mut Vec<Inl>) {
        for i in v {
            match self.unwrapped(i) {
                Some(b) => self.unwrap(b, out),
                None => out.push(i.clone()),
            }
        }
    }

    /// Text in a style, and whether it ends in a call that a bracket after it would continue.
    fn styled(&mut self, style: &Style, v: &[Inl], before: &str, next: Option<char>, at: At) -> (String, bool) {
        // Spaces belong outside the marks.
        let space = |i: &&Inl| matches!(i, Inl::Space(_));
        let core = &v[v.iter().take_while(space).count()..];
        let lead = core.len() < v.len();
        let pre = if lead && !before.ends_with([' ', '\n']) { " " } else { "" };
        if core.is_empty() {
            return (if lead { " " } else { "" }.into(), false);
        }
        let trail = core.iter().rev().take_while(space).count();
        let core = &core[..core.len() - trail];
        let post = if trail > 0 && next != Some(' ') { " " } else { "" };
        let word = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
        let clear = !word(before.chars().next_back().filter(|_| pre.is_empty())) && !word(next.filter(|_| post.is_empty()));
        let (mark, busy) = match style {
            Style::Emph => ("_", at.emph),
            Style::Strong => ("*", at.strong),
            _ => ("", true),
        };
        // Around a formula or a picture alone the style says nothing.
        let bare = core.iter().all(|i| matches!(i, Inl::Display(_) | Inl::Image(_) | Inl::Unconverted(_)));
        if !busy && clear && !bare {
            let inside = At {
                emph: at.emph || *style == Style::Emph,
                strong: at.strong || *style == Style::Strong,
                close: mark.chars().next(),
                ..at
            };
            let t = self.inlines(core, inside);
            let end = t.trim_end();
            // A reference counts on the space after it.
            let name = end.len() < t.len() && end.rsplit(char::is_whitespace).next().is_some_and(|w| w.contains('@'));
            let t = if name { format!("{} ", end.trim_start()) } else { end.trim_start().to_owned() };
            return (if t.is_empty() { pre.into() } else { format!("{pre}{mark}{t}{mark}{post}") }, false);
        }
        if *style == Style::Mono && core.iter().all(|i| matches!(i, Inl::Text(_) | Inl::Space(_) | Inl::Nbsp)) {
            let t = plain_text(core).replace('’', "'").replace('‘', "`").replace('–', "--").replace('”', "\"");
            if !t.contains('`') && !t.is_empty() {
                return (format!("{pre}`{t}`{post}"), false);
            }
        }
        let inner = self.inlines(core, At { lists: at.lists, set: at.set, ..At::default() });
        if bare {
            return (format!("{pre}{inner}{post}"), inner.ends_with([')', ']']) && post.is_empty());
        }
        let f = match style {
            Style::Color(c) => format!("text(fill: {c})"),
            Style::Size(z) => format!("text(size: {z})"),
            Style::Mono => "text(font: \"DejaVu Sans Mono\", size: 0.8em)".into(),
            // The others have the names of Typst's functions.
            s => format!("{s:?}").to_lowercase(),
        };
        (format!("{pre}#{f}[{inner}]{post}"), post.is_empty())
    }

    /// The target of a label, when it is written somewhere in the document.
    fn target(&mut self, label: &str) -> Option<usize> {
        let t = self.doc.label_of.get(label.trim()).copied()?;
        self.now.referenced.insert(t);
        (self.first.written.contains(&t) && self.names.contains_key(&t)).then_some(t)
    }

    /// What stands for a reference or citation that has no target.
    fn missing(&mut self, kind: &'static str, why: String, shown: &str, pos: Pos) -> String {
        self.now.notes.push((kind, why, pos));
        self.unconverted(shown)
    }

    fn cite(&mut self, keys: &[String], form: &str, notes: &[Vec<Inl>; 2], pos: Pos, next: Option<char>) -> String {
        if form == "hidden" {
            return String::new();
        }
        let [before, after] = notes;
        let mut out: Vec<String> = Vec::new();
        for (i, k) in keys.iter().enumerate() {
            let last = i + 1 == keys.len();
            let extra = if last && !after.is_empty() { self.inlines(after, At::default()) } else { String::new() };
            let Some(name) = self.keys.get(k).cloned() else {
                let why = format!("The citation `{k}` has no entry in the bibliography");
                let extra = if extra.is_empty() { extra } else { format!(" ({extra})") };
                out.push(self.missing("citation", why, &format!("[{k}?]"), pos) + &extra);
                continue;
            };
            out.push(if self.own_list && (form == "prose" || self.author_year && matches!(form, "author" | "year")) {
                let extra = if extra.is_empty() { extra } else { format!(", [{extra}]") };
                format!("#cite-{form}(<{name}>{extra})")
            } else if !self.own_list && !form.is_empty() {
                let extra = if extra.is_empty() { extra } else { format!(", supplement: [{extra}]") };
                format!("#cite(<{name}>, form: \"{form}\"{extra})")
            } else if !extra.is_empty() {
                format!("@{name}[{extra}]")
            } else {
                at_name(&name, if last { next } else { Some(' ') }, if self.own_list { "ref" } else { "cite" })
            });
        }
        let s = out.join(if self.own_list { ", " } else { " " });
        if before.is_empty() {
            s
        } else {
            format!("{} {s}", self.inlines(before, At::default()))
        }
    }

    /// A reference; `out` is the text before it, whose last word it may take in.
    fn reference(&mut self, labels: &[String], kind: RefKind, pos: Pos, out: &mut String, next: Option<char>) -> String {
        let doc = self.doc;
        let mut parts: Vec<String> = Vec::new();
        for (i, l) in labels.iter().enumerate() {
            let Some(t) = self.target(l) else {
                let why = format!("The reference `{l}` points to nothing in the document");
                parts.push(self.missing("reference", why, &format!("{l}?"), pos));
                continue;
            };
            let name = self.names.get(&t).cloned().unwrap_or_default();
            let target = &doc.targets[t].kind;
            // What has no number is called by its name.
            let words = match target {
                _ if kind == RefKind::Page => {
                    parts.push(format!("#ref(<{name}>, form: \"page\", supplement: none)"));
                    continue;
                }
                TargetKind::Text(s) => Some(&s[..]),
                TargetKind::Section { numbered, title } if !numbered || kind == RefKind::Name => Some(if title.is_empty() { &l[..] } else { &title[..] }),
                TargetKind::Theorem(env) => doc.theorems.get(env).filter(|t| !t.numbered).map(|t| &t.name[..]),
                TargetKind::Nothing => Some(&l[..]),
                _ => None,
            };
            if let Some(s) = words {
                parts.push(format!("#link(<{name}>)[{}]", escape(s, "[", None, At::default())));
                continue;
            }
            self.now.uses.insert("refs");
            let own = match target {
                TargetKind::Section { .. } if self.first.in_appendix.contains(&t) => "Appendix",
                TargetKind::Section { .. } => "Section",
                TargetKind::Float(FloatKind::Table) => "Table",
                TargetKind::Float(FloatKind::Algorithm) => "Algorithm",
                TargetKind::Float(FloatKind::Listing) => "Listing",
                TargetKind::Float(FloatKind::Figure) => "Figure",
                TargetKind::Part => {
                    self.now.uses.insert("refs-parts");
                    "Figure"
                }
                TargetKind::Theorem(env) => doc.theorems.get(env).map_or("", |t| &t.name),
                _ => {
                    self.now.uses.insert("refs-equations");
                    ""
                }
            };
            let equation = *target == TargetKind::Equation;
            let bare = at_name(&name, if i + 1 == labels.len() { next } else { Some(' ') }, "ref");
            // `Figure~\ref{x}`: the word becomes the reference's own.
            let word = word_before(out).filter(|_| i == 0 && matches!(kind, RefKind::Number | RefKind::Equation));
            parts.push(match word {
                // `Eq.~\eqref{x}` of a formula in a heading names the section.
                Some((from, w)) if w == own || w.starts_with("Eq") && !equation => {
                    out.truncate(from);
                    bare
                }
                Some((from, w)) if labels.len() == 1 && !equation => {
                    out.truncate(from);
                    format!("@{name}[{w}]")
                }
                _ if equation || matches!(kind, RefKind::Named | RefKind::Equation) => bare,
                _ => format!("@{name}[]"),
            });
        }
        match &parts[..] {
            [] => String::new(),
            [one] => one.clone(),
            [some @ .., last] => format!("{} and {last}", some.join(", ")),
        }
    }

    pub(super) fn image(&mut self, im: &Image, width: Option<&str>) -> String {
        if im.problem.is_some() {
            self.now.uses.insert("unconverted");
            return format!("unconverted({})", string(&format!("Image: {}", im.path)));
        }
        let mut s = format!("image({}", path(&im.path));
        let share = |w: &str| match w.strip_suffix('%').and_then(|w| w.parse::<f64>().ok()) {
            Some(p) if self.share > 1 => format!("{}%", (p * self.share as f64).round().min(100.0)),
            _ => w.to_owned(),
        };
        if let Some(w) = width.map(str::to_owned).or_else(|| im.width.as_deref().map(share)) {
            s.push_str(&format!(", width: {w}"));
        } else if let Some(h) = &im.height {
            s.push_str(&format!(", height: {h}"));
        }
        if im.page > 1 {
            s.push_str(&format!(", page: {}", im.page));
        }
        if im.turn != 0 {
            return format!("rotate({}deg, reflow: true, {s}))", im.turn);
        }
        s + ")"
    }

    /// Fills in the held content of a formula.
    pub(super) fn fill(&mut self, s: &str) -> String {
        let operators = super::words(s).filter(|w| self.now.function_names.contains_key(*w));
        self.now.names.extend(operators.map(str::to_owned));
        let mut parts = s.split('\u{e000}');
        let mut out = parts.next().unwrap_or_default().to_owned();
        for p in parts {
            let (n, rest) = p.split_once('\u{e001}').unwrap_or((p, ""));
            let doc = self.doc;
            let held = n.parse::<usize>().ok().and_then(|n| doc.held.get(n)).map(Vec::as_slice);
            if let Some([Inl::Blocks(b)]) = held {
                if let [Blk::Table(t)] = &b[..] {
                    self.now.uses.insert("ruled");
                    out.push_str(&format!("#ruled({})", self.table(t)));
                    out.push_str(rest);
                    continue;
                }
            }
            let body = self.held(n.parse().ok());
            // Only a call can stand in a formula as it is.
            let call = body.starts_with("#unconverted(\"") && body.ends_with("\")");
            out.push_str(&if call { body } else { format!("#[{body}]") });
            out.push_str(rest);
        }
        out
    }

    fn held(&mut self, n: Option<usize>) -> String {
        let doc = self.doc;
        n.and_then(|n| doc.held.get(n)).map(|v| self.inlines(v, At::default())).unwrap_or_default()
    }

    /// Display formulas. Lines that references tell apart are written as separate formulas.
    fn display(&mut self, eqs: &[Eq]) -> String {
        self.now.uses.insert("formulas");
        let first = self.first.clone();
        let is_ref = |e: &Eq| e.target.is_some_and(|t| first.referenced.contains(&t));
        let own = |e: &Eq| e.before.is_some() || e.tag.is_some();
        let apart = eqs.iter().filter(|e| is_ref(e)).count() > 1;
        let last_own = eqs.iter().rposition(|e| own(e) || is_ref(e));
        let mut groups: Vec<Vec<&Eq>> = Vec::new();
        let mut open = false;
        for (i, e) in eqs.iter().enumerate() {
            // Lines after the last referenced one belong with it.
            open |= i > 0 && eqs[i - 1].tag.is_none() && last_own.is_none_or(|l| l < i);
            if !open || own(e) {
                groups.push(Vec::new());
            }
            groups.last_mut().expect("just made").push(e);
            open = e.tag.is_none() && !(apart && is_ref(e));
        }
        let mut out: Vec<String> = Vec::new();
        for g in groups {
            if g[0].before.is_some() {
                out.push(self.held(g[0].before));
            }
            let rows: Vec<String> = g.iter().flat_map(|e| &e.rows).map(|r| self.fill(r)).collect();
            let mut s = match &rows[..] {
                [] => continue,
                [r] if r.len() < 100 => format!("$ {r} $"),
                _ => format!("$\n  {}\n$", rows.join(" \\\n  ")),
            };
            let named = |e: &Eq| e.target.is_some_and(|t| self.names.contains_key(&t));
            let numbered: Vec<&&Eq> = g.iter().filter(|e| e.numbered || named(e)).collect();
            if let Some(e) = numbered.iter().min_by_key(|e| (!is_ref(e), !named(e))) {
                if let Some(t) = e.target {
                    let l = self.label(t);
                    s.push_str(&if l.is_empty() {
                        // The author's label may have become this very name.
                        loop {
                            let (file, n) = &mut self.now.unnamed;
                            *n += 1;
                            let name = format!("eq-{file}{n}");
                            if !self.taken.contains_key(&name) {
                                break format!(" <{name}>");
                            }
                        }
                    } else {
                        l
                    });
                    // Only this line is referred to; the others count as written in the first pass.
                    self.now.written.extend(numbered.iter().filter_map(|e| e.target));
                }
                self.now.uses.insert("equations");
                if e.tag.is_some() {
                    let tag = self.held(e.tag);
                    // The brackets come with the number.
                    let inner = tag.trim().strip_prefix('(').and_then(|t| t.strip_suffix(')'));
                    let tag = inner.filter(|t| !t.contains(['(', ')'])).unwrap_or(tag.trim());
                    self.now.uses.insert("tagged");
                    s = format!("#tagged[{tag}][{s}]");
                }
            }
            out.push(s);
        }
        out.join("\n")
    }

    fn unconverted(&mut self, src: &str) -> String {
        self.now.uses.insert("unconverted");
        let src = src.trim();
        if !src.contains('\n') && src.len() < 200 {
            return format!("#unconverted({})", string(src));
        }
        format!("#unconverted({})", super::fenced("tex", src))
    }
}
