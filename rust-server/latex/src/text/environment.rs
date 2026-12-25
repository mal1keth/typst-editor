//! Environments: lists, floats, theorems, listings, reference lists.

use super::*;

/// Typst goes through every number of a list, so a very large one would never end.
pub(super) const MAX_START: usize = 9999;

pub(super) fn float_kind(name: &str) -> Option<FloatKind> {
    Some(match names::get("float", name)? {
        "figure" => FloatKind::Figure,
        "table" => FloatKind::Table,
        "algorithm" => FloatKind::Algorithm,
        _ => FloatKind::Listing,
    })
}

/// `\arabic*` or `\roman{enumi}` at `l[i]`: how Typst writes that counter, where it ends, and the
/// depth of the list it counts when it says so.
fn counter_at(l: &[Token], i: usize) -> Option<(char, usize, Option<usize>)> {
    let Tok::Cs(n) = &l[i].tok else { return None };
    let depth = |s: &str| ["enumi", "enumii", "enumiii", "enumiv"].iter().position(|e| *e == s);
    let c = match &**n {
        "theenumi" => return Some(('1', i + 1, Some(0))),
        "theenumii" => return Some(('a', i + 1, Some(1))),
        "arabic" => '1',
        "roman" => 'i',
        "Roman" => 'I',
        "alph" => 'a',
        "Alph" => 'A',
        _ => return None,
    };
    let next = l.get(i + 1);
    let end = match next.and_then(Token::cat) {
        Some(Cat::Open) => l[i..].iter().position(|t| t.cat() == Some(Cat::Close)).map_or(l.len(), |n| i + n + 1),
        _ => i + 1 + usize::from(next.is_some_and(|t| t.is_ch('*'))),
    };
    Some((c, end, depth(&plain(&l[i + 1..end]))))
}

/// The label `l` with the numbers of the lists open now, the innermost last; None when it has no
/// counter. `1` alone is one, as in `[Step 1]`.
fn counted(l: &[Token], lists: &[(usize, String)]) -> Option<Vec<Token>> {
    let named = (0..l.len()).any(|i| counter_at(l, i).is_some());
    let bare = l.iter().position(|t| t.is_ch('1')).filter(|_| !named);
    let mut out = Vec::new();
    let mut found = false;
    let mut i = 0;
    while i < l.len() {
        let Some((c, end, depth)) = counter_at(l, i).or((bare == Some(i)).then_some(('1', i + 1, None))) else {
            out.push(l[i].clone());
            i += 1;
            continue;
        };
        let (n, _) = depth.and_then(|d| lists.get(d)).or(lists.last())?;
        out.extend(number_text(&c.to_string(), *n).chars().map(Token::other));
        (found, i) = (true, end);
    }
    found.then_some(out)
}

/// Gives each caption in `body` a float of its own, with what stands before it, or after it when
/// nothing does.
fn own_floats(body: Vec<Blk>, targets: &[Target]) -> Vec<Blk> {
    let float = |body: &mut Vec<Blk>, text, target: usize| {
        let kind = if let TargetKind::Float(k) = targets[target].kind { k } else { FloatKind::Figure };
        Blk::Float { kind, body: std::mem::take(body), caption: Some(text), target, wide: false, here: true }
    };
    let mut out = Vec::new();
    let mut part = Vec::new();
    let mut waiting = None;
    for b in body {
        match b {
            Blk::Caption { text, target } => {
                if let Some((text, target)) = waiting.take() {
                    out.push(float(&mut part, text, target));
                }
                if part.is_empty() {
                    waiting = Some((text, target));
                } else {
                    out.push(float(&mut part, text, target));
                }
            }
            b if count_captions(std::slice::from_ref(&b)) > 0 => {
                if let Some((text, target)) = waiting.take() {
                    out.push(float(&mut part, text, target));
                }
                out.append(&mut part);
                out.push(match b {
                    Blk::Mini { body, width } => Blk::Mini { body: own_floats(body, targets), width },
                    Blk::Aligned(how, body) => Blk::Aligned(how, own_floats(body, targets)),
                    b => b,
                });
            }
            b => part.push(b),
        }
    }
    if let Some((text, target)) = waiting {
        out.push(float(&mut part, text, target));
    }
    out.append(&mut part);
    out
}

/// Makes a float of each caption in the text, with the picture or table before it.
pub(super) fn loose_captions(blocks: Vec<Blk>, targets: &[Target]) -> Vec<Blk> {
    if count_captions(&blocks) == 0 {
        return blocks;
    }
    let mut out: Vec<Blk> = Vec::new();
    for b in blocks {
        match b {
            Blk::Caption { .. } => {
                let shown = |b: &Blk| match b {
                    Blk::Par(v) => v.iter().all(|i| matches!(i, Inl::Image(_) | Inl::Space(_) | Inl::Break)),
                    b => matches!(b, Blk::Table(_) | Blk::Mini { .. } | Blk::Part { .. }),
                };
                let mut part: Vec<Blk> = out.pop_if(|b| shown(b)).into_iter().collect();
                part.push(b);
                out.extend(own_floats(part, targets));
            }
            Blk::Aligned(how, body) if count_captions(&body) > 0 => out.push(Blk::Aligned(how, own_floats(body, targets))),
            b => out.push(b),
        }
    }
    out
}

impl Parser<'_> {
    /// `\captionof` outside a float.
    fn lone_captions(&self, body: Vec<Blk>) -> Vec<Blk> {
        if self.captions.is_empty() && count_captions(&body) > 0 {
            own_floats(body, &self.targets)
        } else {
            body
        }
    }

    pub(super) fn display_env(&mut self, env: &str, f: &mut Flow) {
        let eqs = self.display_math(env);
        let mut out = Vec::new();
        for mut e in eqs {
            if e.numbered || !e.labels.is_empty() {
                let t = match self.sub_equation.take() {
                    Some(t) => t,
                    None => self.new_target(TargetKind::Equation),
                };
                for (l, pos) in std::mem::take(&mut e.labels) {
                    self.label_for(l.trim(), t, pos);
                }
                e.target = Some(t);
                self.cur = Some(t);
            }
            out.push(e);
        }
        if !out.is_empty() {
            f.settle();
            f.line.push(Inl::Display(out));
            f.from = f.line.len();
        }
    }

    pub(super) fn set_class(&mut self, c: &str, o: &str) {
        let name = c.trim().to_ascii_lowercase();
        let opts: Vec<&str> = o.split(',').map(str::trim).collect();
        let has = |x: &str| opts.contains(&x);
        self.class.two_columns |= has("twocolumn")
            || has("reprint")
            || name.starts_with("ieeetran") && !has("onecolumn") && !has("draftcls")
            || matches!(name.as_str(), "sig-alternate" | "acm_proc_article-sp" | "mnras" | "emulateapj" | "aa" | "epl");
        self.class.two_columns |= name == "acmart" && (has("sigconf") || has("sigplan"));
        self.class.size = if has("12pt") || name.ends_with("12") {
            Some("12pt")
        } else if has("11pt") {
            Some("11pt")
        } else if self.class.two_columns || has("9pt") {
            Some("9.5pt")
        } else {
            None
        };
        self.class.paper = Some(if has("a4paper") { "a4" } else { "us-letter" });
        self.class.chapters = matches!(name.as_str(), "book" | "report" | "memoir" | "scrbook" | "scrreprt" | "amsbook")
            || name.contains("thesis")
            || name == "svmono";
        if name.starts_with("revtex") || name.starts_with("ieeetran") {
            self.class.section_numbering = Some("I.A.1");
        }
        self.class.author_year |= matches!(
            name.as_str(),
            "mnras" | "emulateapj" | "aastex" | "aastex62" | "aastex63" | "aastex631" | "aa" | "imsart" | "acmart@"
        ) || has("authoryear");
        self.x.load(c.trim(), "cls");
    }

    /// A list environment up to its end.
    pub(super) fn list(&mut self, name: &str, f: &mut Flow) {
        let base = name.trim_end_matches('*');
        let opts = self.x.opt().unwrap_or_default();
        self.enum_start = None;
        let mut first = 1;
        let mut pattern: Option<String> = None;
        // A label Typst has no numbering for, such as `(H\arabic*)`, is written out for each item.
        let mut custom: Option<Vec<Token>> = None;
        let numbered = !matches!(
            base,
            "itemize"
                | "description"
                | "list"
                | "trivlist"
                | "compactitem"
                | "compactdesc"
                | "asparaitem"
                | "labeling"
                | "tablenotes"
        );
        if numbered {
            self.lists.push((1, String::new()));
        }
        if base == "list" {
            self.x.arg();
            self.x.arg();
        } else if base == "labeling" {
            self.x.arg();
        }
        if numbered {
            let kv = key_values(&opts);
            let mut label = kv.iter().find(|(k, _)| k == "label").map(|(_, v)| v.clone());
            if let Some((_, v)) = kv.iter().find(|(k, _)| k == "label*") {
                let outer = self.lists.iter().rev().nth(1).map_or("", |l| &l.1);
                label = Some(outer.chars().map(Token::other).chain(v.iter().cloned()).collect());
            }
            for (k, v) in &kv {
                match k.as_str() {
                    "start" => first = plain(v).parse().unwrap_or(1).min(MAX_START),
                    "resume" | "resume*" => first = (self.enum_last + 1).min(MAX_START),
                    _ => {}
                }
            }
            if label.is_none() && !opts.is_empty() && !opts.iter().any(|t| t.is_ch('=')) && !plain(&opts).contains("resume") {
                label = Some(opts);
            }
            let from_macro = ["labelenumi", "labelenumii", "labelenumiii"]
                .get(self.lists.len() - 1)
                .and_then(|n| self.x.body_of(n))
                .map(<[Token]>::to_vec);
            if let Some(l) = label.or(from_macro) {
                pattern = self.pattern(&l);
                let other = (0..l.len())
                    .find(|&i| matches!(&l[i].tok, Tok::Cs(n) if n.starts_with("the")) && counter_at(&l, i).is_none());
                if let Some(t) = other.map(|i| &l[i]) {
                    let what = format!("The number `{}` in the labels of a list", source(std::slice::from_ref(t)).trim());
                    self.x.report.add("unconverted", what, t.pos);
                }
                custom = Some(l).filter(|l| pattern.is_none() && counted(l, &self.lists).is_some());
            }
            if pattern.is_none() && self.lists.len() > 1 {
                pattern = Some(["1.", "(a)", "i.", "A."][(self.lists.len() - 1).min(3)].into());
            }
        }
        let mut items: Vec<Item> = Vec::new();
        let mut any_label = false;
        let outer = self.cur;
        // Anything before the first \item.
        let lead = self.flow(End::Item);
        first = self.enum_start.take().unwrap_or(first);
        let mut n = first;
        f.par();
        f.blocks.extend(lead);
        loop {
            match self.x.next() {
                Some(t) if t.is_cs("item") => {}
                Some(t) if matches!(t.tok, Tok::Stop) => {
                    self.x.r.push(t);
                    break;
                }
                Some(t) if t.is_cs("bibitem") => {
                    self.x.opt();
                    self.x.arg();
                }
                _ => break,
            }
            // Many short items take far more memory than their tokens.
            self.x.count(20);
            let own = self.x.opt();
            if let Some(l) = self.lists.last_mut().filter(|_| numbered) {
                l.0 = n;
            }
            let label = own.clone().or_else(|| custom.as_ref().and_then(|l| counted(l, &self.lists)));
            let label = label.map(|o| self.inlines_from(&o));
            any_label |= label.as_ref().is_some_and(|l| !l.is_empty());
            let t = if numbered {
                let text = match &label {
                    Some(l) => plain_text(l),
                    None => number_text(pattern.as_deref().unwrap_or("1."), n),
                };
                if own.is_none() {
                    n += 1;
                }
                let t = self.new_target(TargetKind::Text(text.trim_end_matches('.').to_owned()));
                if let Some(l) = self.lists.last_mut() {
                    l.1 = text;
                }
                self.cur = Some(t);
                Some(t)
            } else {
                None
            };
            let mut body = self.flow(End::Item);
            if let Some(t) = t.filter(|&t| !self.targets[t].labels.is_empty()) {
                match body.first_mut() {
                    Some(Blk::Par(v)) => v.insert(0, Inl::Anchor(t)),
                    _ => body.insert(0, Blk::Par(vec![Inl::Anchor(t)])),
                }
            }
            items.push(Item { label, body });
        }
        self.cur = outer;
        if numbered {
            self.lists.pop();
            self.enum_last = n.saturating_sub(1);
        }
        if items.is_empty() {
            return;
        }
        // Numbers written by hand, `\item[(1)]`, are numbers all the same.
        let by_hand = if any_label && !base.contains("desc") {
            let labels: Vec<String> =
                items.iter().map(|i| i.label.as_deref().map(plain_text).unwrap_or_default().trim().to_owned()).collect();
            let patterns = ["(1)", "1.", "1)", "(i)", "(a)", "i)", "a)", "(A)", "(I)", "a.", "i.", "[1]"];
            patterns.into_iter().find(|p| labels.len() > 1 && labels.iter().enumerate().all(|(k, l)| *l == number_text(p, k + 1)))
        } else {
            None
        };
        let kind = if let Some(p) = by_hand {
            ListKind::Numbers(Some(p.to_owned()).filter(|p| p != "1."), 1)
        } else if any_label || base.contains("desc") {
            ListKind::Terms
        } else if numbered {
            ListKind::Numbers(pattern.clone().filter(|p| p != "1."), first)
        } else {
            ListKind::Bullets
        };
        if kind == ListKind::Terms && numbered {
            // Items with their own label among numbered ones keep their numbers as text.
            let mut k = first;
            for i in &mut items {
                if i.label.is_none() {
                    i.label = Some(vec![Inl::Text(number_text(pattern.as_deref().unwrap_or("1."), k))]);
                    k += 1;
                }
            }
        }
        f.block(Blk::List { kind, items });
    }

    /// `(\roman*)` or `(i)` as a Typst numbering pattern.
    pub(super) fn pattern(&mut self, l: &[Token]) -> Option<String> {
        let mut s = String::new();
        let mut words = false;
        let counts = (0..l.len()).any(|i| counter_at(l, i).is_some());
        let depth = self.lists.len();
        let mut i = 0;
        while i < l.len() {
            match &l[i].tok {
                Tok::Cs(n) => {
                    words |= n.starts_with("the");
                    if let Some((c, end, of)) = counter_at(l, i) {
                        words |= of.is_some_and(|d| d + 1 != depth);
                        s.push(c);
                        i = end;
                        continue;
                    }
                }
                Tok::Ch(c, Cat::Letter) => {
                    words |= counts;
                    s.push(*c);
                }
                Tok::Ch(c, Cat::Other) if *c != '*' && *c != '"' && *c != '\\' => s.push(*c),
                _ => {}
            }
            i += 1;
        }
        if words {
            // Letters beside the counter would count too.
            return None;
        }
        let counters = s.chars().filter(|c| matches!(c, '1' | 'a' | 'A' | 'i' | 'I')).count();
        let letters = s.chars().filter(|c| c.is_alphanumeric()).count();
        (counters == 1 && letters == 1).then_some(s)
    }

    pub(super) fn float(&mut self, mut kind: FloatKind, name: &str, f: &mut Flow) {
        let here = self.x.opt().is_some_and(|o| plain(&o).contains('H'));
        let was = (self.cur, self.in_float, self.size, self.algo.take());
        let t = self.new_target(TargetKind::Float(kind));
        self.cur = Some(t);
        self.in_float = true;
        self.size = None;
        self.captions.push((t, false));
        if kind == FloatKind::Algorithm && self.x.packages.contains("algorithm2e") {
            self.algo = Some(Algo { e2: true, ..Algo::default() });
        }
        let mut body = self.content();
        let e2 = self.algo.as_ref().is_some_and(|a| a.e2);
        self.captions.pop();
        (self.cur, self.in_float, self.size, self.algo) = was;
        let mut caption = None;
        let mut t = t;
        if count_captions(&body) > 1 {
            body = own_floats(body, &self.targets);
            t = self.new_target(TargetKind::Nothing);
        } else if let Some((c, at)) = take_caption_target(&mut body) {
            caption = Some(c);
            if at != t {
                // Labels before and after the caption name the same float.
                let l = std::mem::take(&mut self.targets[at].labels);
                for n in &l {
                    self.label_of.insert(n.clone(), t);
                }
                self.targets[t].labels.extend(l);
                // `\captionof{table}` in a figure.
                if let TargetKind::Float(k) = self.targets[at].kind {
                    kind = k;
                }
            }
        }
        if e2 && body.iter().any(|b| matches!(b, Blk::Line(_))) {
            body = vec![Blk::Steps(body)];
        }
        if body.is_empty() && caption.is_none() {
            return;
        }
        f.block(Blk::Float { kind, body, caption, target: t, wide: name.ends_with('*'), here });
    }

    /// What stands in an environment, up to its end.
    fn content(&mut self) -> Vec<Blk> {
        self.x.open_group();
        let v = self.flow(End::Env);
        self.x.close_group();
        v
    }

    /// Source of an unread environment, `\begin` and `\end` included.
    pub fn env_source(&mut self, name: &str) -> String {
        let end = format!("\\end{{{name}}}");
        let begin = format!("\\begin{{{name}}}");
        let mut s = begin.clone();
        let mut open = 1;
        while let Some(part) = self.x.r.raw_until(&end) {
            open += part.matches(&begin).count();
            s.push_str(&part);
            s.push_str(&end);
            open -= 1;
            if open == 0 {
                break;
            }
        }
        if s != begin {
            return s;
        }
        let mut v: Vec<Token> = Vec::new();
        let mut depth = 0;
        while let Some(t) = self.x.next() {
            match &t.tok {
                Tok::Begin(n) if &**n == name => depth += 1,
                Tok::End(n) if &**n == name => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                Tok::Stop => {
                    self.x.r.push(t);
                    break;
                }
                _ => {}
            }
            v.push(t);
        }
        format!("{begin}{}{end}", source(&v))
    }

    pub(super) fn environment(&mut self, name: &str, pos: Pos, f: &mut Flow) {
        let base = name.trim_end_matches('*');
        if self.x.verbatim.contains(name) {
            return self.verbatim_env(name, f);
        }
        // The author's theorems come first: `remark`, `example` and so on are theirs.
        if let Some(th) = self.x.theorems.get(name).cloned() {
            let title = self.x.opt().map(|o| self.inlines_from(&o)).filter(|t| !t.is_empty());
            let t = self.new_target(TargetKind::Theorem(name.to_owned()));
            let was = self.cur;
            if th.numbered {
                self.cur = Some(t);
            }
            let body = self.content();
            self.cur = was;
            f.block(Blk::Theorem { env: name.to_owned(), title, body, target: t });
            return;
        }
        if let Some(kind) = float_kind(base) {
            if base.starts_with("wrap") {
                self.read("omom");
            }
            self.float(kind, name, f);
            return;
        }
        if names::is("drawing-env", base) {
            let src = self.env_source(name);
            let i = self.unconverted(name, src, pos);
            f.block(Blk::Par(vec![i]));
            return;
        }
        match base {
            // Of a subfile: its text belongs here.
            "document" if self.begun => {
                let v = self.flow(End::Env);
                f.add(v);
            }
            "document" => {
                self.begun = true;
                self.x.r.at_letter = false;
                // The preamble prints nothing; what it says about the paper is in `front`.
                f.line.clear();
                f.blocks.clear();
                self.x.report.found.iter_mut().filter(|n| n.0 == "unconverted").for_each(|n| n.0 = "preamble");
                let v = self.flow(End::File);
                f.add(v);
            }
            "equation" | "align" | "eqnarray" | "gather" | "multline" | "flalign" | "alignat" | "xalignat" | "xxalignat"
            | "displaymath" | "subeqnarray" | "dmath" | "IEEEeqnarray" | "dgroup" | "numcases" => {
                if base == "IEEEeqnarray" {
                    self.x.opt();
                    self.x.arg();
                }
                if base == "numcases" {
                    self.x.arg();
                }
                self.display_env(name, f);
            }
            "math" => {
                let v = self.display_math("displaymath");
                f.math(v.iter().flat_map(|e| e.rows.iter().cloned()).collect::<Vec<_>>().join(" "));
            }
            "subequations" => {
                let t = self.new_target(TargetKind::Equation);
                let was = self.cur.replace(t);
                self.sub_equation = Some(t);
                let v = self.flow(End::Env);
                self.sub_equation = None;
                if self.cur == Some(t) {
                    self.cur = was;
                }
                f.add(v);
            }
            "itemize" | "enumerate" | "description" | "compactitem" | "compactenum" | "compactdesc" | "inparaenum"
            | "asparaenum" | "asparaitem" | "list" | "trivlist" | "labeling" | "enumroman" | "tablenotes" | "easylist" => {
                self.x.open_group();
                self.list(name, f);
                self.x.close_group();
            }
            "algorithmic" | "algorithmicx" | "algpseudocode" => {
                self.x.opt();
                let was = self.algo.replace(Algo::default());
                let v = self.content();
                self.algo = was;
                f.block(Blk::Steps(v));
            }
            "subfigure" | "subtable" => {
                let w = self.read("oooA");
                let t = self.new_target(TargetKind::Part);
                let was = self.cur.replace(t);
                self.captions.push((t, false));
                let mut body = self.content();
                self.captions.pop();
                self.cur = was;
                let caption = take_caption(&mut body);
                f.block(Blk::Part { body, caption, target: t, width: length_of(&w) });
            }
            "minipage" => {
                let w = self.read("oooA");
                let mut body = self.content();
                let part = |b: &Blk| matches!(b, Blk::Caption { target, .. } if self.targets[*target].kind == TargetKind::Part);
                let width = length_of(&w);
                if body.iter().any(part) {
                    let (caption, target) = take_caption_target(&mut body).map_or((None, 0), |(c, t)| (Some(c), t));
                    f.block(Blk::Part { body, caption, target, width });
                } else {
                    f.block(Blk::Mini { body: self.lone_captions(body), width });
                }
            }
            "tabular" | "tabularx" | "tabulary" | "longtable" | "supertabular" | "xltabular" | "array" | "NiceTabular"
            | "tabu" | "longtabu" => {
                self.x.open_group();
                let (cur, t) = (
                    self.cur,
                    if matches!(base, "longtable" | "xltabular" | "longtabu") {
                        Some(self.new_target(TargetKind::Float(FloatKind::Table)))
                    } else {
                        None
                    },
                );
                if let Some(t) = t {
                    self.cur = Some(t);
                    self.captions.push((t, false));
                }
                let mut table = self.table(name);
                self.x.close_group();
                if let Some(t) = t {
                    self.captions.pop();
                    self.cur = cur;
                    // A longtable's caption sits in a cell of its own row.
                    let mut caption = None;
                    // Where each row ends up without the empty ones.
                    let mut places = vec![0];
                    for r in &mut table.rows {
                        for c in r.iter_mut() {
                            if let Some(x) = take_caption(&mut c.body) {
                                caption = caption.or(Some(x));
                            }
                        }
                        places.push(places[places.len() - 1] + usize::from(r.iter().any(|c| !c.body.is_empty())));
                    }
                    table.rows.retain(|r| r.iter().any(|c| !c.body.is_empty()));
                    table.rules.iter_mut().for_each(|r| r.y = places[r.y]);
                    if caption.is_some() || !self.targets[t].labels.is_empty() {
                        f.block(Blk::Float {
                            kind: FloatKind::Table,
                            body: vec![Blk::Table(table)],
                            caption,
                            target: t,
                            wide: false,
                            here: true,
                        });
                        return;
                    }
                }
                f.block(Blk::Table(table));
            }
            "center" | "flushleft" | "flushright" | "centering" => {
                let v = self.content();
                let v = self.lone_captions(v);
                if base == "flushleft" || self.in_float {
                    f.par();
                    f.blocks.extend(v);
                } else if !v.is_empty() {
                    f.block(Blk::Aligned(if base == "flushright" { "right" } else { "center" }, v));
                }
            }
            "quote" | "quotation" | "verse" | "displayquote" => {
                let v = self.content();
                f.block(Blk::Quote(v));
            }
            "verbatim" | "Verbatim" | "alltt" | "lstlisting" | "minted" | "BVerbatim" | "verbatimtab" | "semiverbatim"
            | "code" | "python" | "Code" | "CodeInput" | "CodeOutput" | "Sinput" | "Soutput" => self.verbatim_env(name, f),
            "comment" | "ccsxml" | "CCSXML" | "filecontents" => {
                self.env_source(name);
            }
            "biblist" => {
                self.x.star();
                self.x.opt();
                self.bib_list();
                f.block(Blk::Bibliography);
                self.saw_bibliography = true;
            }
            "thebibliography" => {
                self.x.arg();
                self.references(f);
            }
            "abstract" | "abstracts" | "onecolabstract" | "@twocolumnfalse" => {
                self.x.opt();
                let v = self.content();
                if base == "abstract" && self.front.summary.is_empty() {
                    self.front.summary = v;
                } else {
                    f.add(v);
                }
            }
            "keywords" | "keyword" | "IEEEkeywords" | "classification" | "AMS" | "MSCcodes" => {
                self.x.opt();
                let v = flatten(self.flow(End::Env));
                self.front.add_keywords(v);
            }
            "proof" | "Proof" | "pf" => {
                let mut title = self.x.opt().map(|o| self.inlines_from(&o)).filter(|t| !t.is_empty());
                if let Some(Inl::Text(t)) = title.as_mut().and_then(|t| t.first_mut()) {
                    // `[of the main theorem]`
                    if t.starts_with(char::is_lowercase) {
                        t.insert_str(0, "Proof ");
                    }
                }
                self.x.open_group();
                let was = self.cur;
                let mut body = self.flow(End::Env);
                self.cur = was;
                self.x.close_group();
                // The end mark comes with the proof.
                if let Some(Blk::Par(v)) = body.last_mut() {
                    let text = tidy(std::mem::take(v));
                    let own = matches!(&text[..], [.., Inl::Fill, Inl::Math(m)] if m.starts_with("square"));
                    *v = text[..text.len() - if own { 2 } else { 0 }].to_vec();
                }
                f.block(Blk::Proof { title, body });
            }
            "appendix" | "appendices" => {
                f.block(Blk::Appendix);
                let v = self.flow(End::Env);
                f.add(v);
            }
            "acks" | "acknowledgments" | "acknowledgements" | "acknowledgement" | "acknowledgment" | "Acknowledgments"
            | "ack" => {
                let t = self.new_target(TargetKind::Section { numbered: false, title: "Acknowledgements".into() });
                f.block(Blk::Head { level: 1, title: vec![Inl::Text("Acknowledgements".into())], target: t });
                let v = self.flow(End::Env);
                f.add(v);
            }
            "mdframed" | "framed" | "tcolorbox" | "shaded" | "boxedminipage" | "fmpage" | "shadequote" | "boxedtext" | "fbox" => {
                let o = self.x.opt().unwrap_or_default();
                let title = key_values(&o)
                    .into_iter()
                    .find(|(k, _)| k == "title" || k == "frametitle")
                    .map(|(_, v)| self.inlines_from(&v));
                let v = self.content();
                f.block(Blk::Boxed { title, body: v });
            }
            "restatable" => self.restatable(pos, f),
            _ => {
                // Common theorem names the class defines itself.
                if let Some(title) = names::get("theorem", &base.to_ascii_lowercase()) {
                    self.x.theorems.insert(
                        name.to_owned(),
                        crate::expand::Theorem {
                            title: title.chars().map(Token::other).collect(),
                            shares: None,
                            within: None,
                            numbered: !name.ends_with('*'),
                            style: if matches!(base, "definition" | "remark" | "example" | "note" | "exercise") {
                                "definition".into()
                            } else {
                                "plain".into()
                            },
                        },
                    );
                    self.environment(name, pos, f);
                    return;
                }
                let was = self.size;
                match names::get("content", base) {
                    Some(spec) => drop(self.read(spec)),
                    None => {
                        let what = format!("The environment `{name}` is not known; its content was kept");
                        self.x.report.add("environment", what, pos);
                        self.x.opt();
                    }
                }
                match base {
                    "small" => self.size = Some("0.9em"),
                    "footnotesize" => self.size = Some("0.8em"),
                    "scriptsize" | "tiny" => self.size = Some("0.7em"),
                    _ => {}
                }
                let mut v = self.content();
                self.size = was;
                match base {
                    "em" | "it" => restyle(&[Style::Emph], &mut v),
                    "bf" => restyle(&[Style::Strong], &mut v),
                    _ => {}
                }
                f.par();
                f.blocks.extend(v);
            }
        }
    }

    /// thm-restate: a theorem that `\again*` states once more.
    fn restatable(&mut self, pos: Pos, f: &mut Flow) {
        let from = self.x.r.read;
        let title = self.x.opt();
        let env = self.x.name_arg();
        let again = self.x.name_arg();
        if let Some(t) = title {
            self.x.r.push(Token::other(']'));
            self.x.r.push_all(&t);
            self.x.r.push(Token::other('['));
        }
        // The theorem's own environment, under the name it restates.
        if !self.x.theorems.contains_key(&env) && names::get("theorem", &env.to_ascii_lowercase()).is_none() {
            self.x.report.add("environment", format!("The theorem `{env}` is not known; its content was kept"), pos);
            let v = self.content();
            f.par();
            f.blocks.extend(v);
            return;
        }
        self.environment(&env, pos, f);
        let Some(Blk::Theorem { env, body, target, .. }) = f.blocks.last() else { return };
        let label = match self.targets[*target].labels.first() {
            Some(l) => l.clone(),
            None => {
                self.label_of.insert(again.clone(), *target);
                self.targets[*target].labels.push(again.clone());
                again.clone()
            }
        };
        let mut b = body.clone();
        if self.x.theorems.get(env).is_some_and(|t| t.numbered) {
            let name = vec![Inl::Ref { labels: vec![label], kind: RefKind::Named, pos }, Inl::Text(" (restated).".into())];
            let name = vec![Inl::Styled(Style::Strong, name), Inl::Space(false)];
            match b.first_mut() {
                Some(Blk::Par(p)) => drop(p.splice(0..0, name)),
                _ => b.insert(0, Blk::Par(name)),
            }
        }
        // A copy of what was read takes far more memory than its tokens.
        self.again.insert(again, (b, 40 * (self.x.r.read - from)));
    }

    pub(super) fn verbatim_env(&mut self, name: &str, f: &mut Flow) {
        let end = format!("\\end{{{name}}}");
        let mut lang = String::new();
        let mut caption = None;
        let mut label = None;
        let mut title = None;
        let mut take = |p: &mut Self, o: &[Token]| {
            for (k, v) in key_values(o) {
                match k.as_str() {
                    "language" => lang = plain(&v).trim_start_matches(|c: char| !c.is_alphanumeric()).to_owned(),
                    "caption" => {
                        // `{[short]long}`
                        let short = v.first().is_some_and(|t| t.is_ch('['));
                        let from = v.iter().position(|t| t.is_ch(']')).filter(|_| short).map_or(0, |i| i + 1);
                        caption = Some(p.inlines_from(&v[from..]));
                    }
                    "title" => title = Some(p.inlines_from(&v)),
                    "label" => label = Some(plain(&v)),
                    _ => {}
                }
            }
        };
        if matches!(name, "lstlisting" | "minted" | "Verbatim") || self.x.verbatim.contains(name) {
            // On the next line `[` is code.
            if let Some(o) = self.x.r.comes('[').then(|| self.x.opt()).flatten() {
                take(self, &o);
                self.escapes(&o);
            }
            if name == "minted" {
                lang = self.x.name_arg();
            }
        }
        let text = match self.x.r.raw_until(&end) {
            Some(t) => t,
            None => {
                let s = self.env_source(name);
                s.strip_prefix(&format!("\\begin{{{name}}}")).and_then(|s| s.strip_suffix(&end)).unwrap_or(&s).to_owned()
            }
        };
        let text = text.strip_prefix('\n').unwrap_or(&text).trim_end().to_owned();
        let lang: String = lang.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '+' || *c == '#').collect();
        let t = self.new_target(TargetKind::Float(FloatKind::Listing));
        let text = if name == "lstlisting" { self.unescape(text, t) } else { text };
        let b = Blk::Verbatim { lang, text };
        if let Some(v) = title {
            f.block(Blk::Aligned("center", vec![Blk::Par(v)]));
        }
        if caption.is_some() || label.is_some() || !self.targets[t].labels.is_empty() {
            if let Some(l) = label {
                self.label_for(&l, t, Pos::NONE);
            }
            f.block(Blk::Float { kind: FloatKind::Listing, body: vec![b], caption, target: t, wide: false, here: true });
        } else {
            f.block(b);
        }
    }

    /// The entries of amsrefs: `\\bib{key}{article}{author={...}, ...}`.
    fn bib_list(&mut self) {
        while let Some(t) = self.x.next() {
            match &t.tok {
                Tok::End(_) => break,
                Tok::Stop => {
                    self.x.r.push(t);
                    break;
                }
                Tok::Cs(n) if &**n == "bib" => {
                    self.x.star();
                    let key = self.x.name_arg();
                    let kind = self.x.name_arg();
                    let fields = source(&self.x.arg());
                    let e = crate::bib::read(&format!("@{kind}{{{key},{fields}}}"), &mut std::collections::HashMap::new());
                    self.x.count(40);
                    self.bib_own.extend(e);
                }
                _ => {}
            }
        }
        self.cite_all = true;
    }

    /// The entries of `thebibliography`.
    pub(super) fn references(&mut self, f: &mut Flow) {
        let mut out: Vec<Reference> = Vec::new();
        // `{\footnotesize` around the whole list.
        while let Some(t) = self.x.next() {
            if !(t.is_space() || t.is_cs("par") || t.cat() == Some(Cat::Open)) {
                self.x.r.push(t);
                break;
            }
        }
        let lead = self.flow(End::Item);
        f.par();
        f.blocks.extend(lead);
        loop {
            self.x.count(40);
            match self.x.next() {
                Some(t) if t.is_cs("bibitem") => {}
                Some(t) if t.is_cs("harvarditem") => {
                    self.class.author_year = true;
                    let short = self.x.opt();
                    let long = self.x.arg();
                    let author = self.inlines_from(&short.unwrap_or(long));
                    let year = self.x.arg();
                    let year = self.inlines_from(&year);
                    let key = self.x.name_arg();
                    let body = flatten(self.flow(End::Item));
                    out.push(Reference { key: key.split_whitespace().collect::<Vec<_>>().join(" "), author, year, body });
                    continue;
                }
                Some(t) if t.is_cs("item") => continue,
                Some(t) if matches!(t.tok, Tok::Stop) => {
                    self.x.r.push(t);
                    break;
                }
                _ => break,
            }
            let label = self.x.opt().unwrap_or_default();
            let label = self.x.expand_list(label);
            let key = self.x.name_arg();
            // natbib: `Smith et al.(2010)Smith, Jones`.
            let mut author = Vec::new();
            let mut year = Vec::new();
            let mut part = 0;
            for t in &label {
                if t.is_ch('(') && part == 0 {
                    part = 1;
                } else if t.is_ch(')') && part == 1 {
                    part = 2;
                } else if part == 0 {
                    author.push(t.clone());
                } else if part == 1 {
                    year.push(t.clone());
                }
            }
            if part != 2 {
                author.clear();
                year.clear();
            }
            let balance = |v: &mut Vec<Token>| v.retain(|t| !matches!(t.cat(), Some(Cat::Open | Cat::Close)));
            balance(&mut author);
            balance(&mut year);
            let author = self.inlines_from(&author);
            let year = self.inlines_from(&year);
            let body = flatten(self.flow(End::Item));
            out.push(Reference { key: key.split_whitespace().collect::<Vec<_>>().join(" "), author, year, body });
        }
        if !out.is_empty() {
            self.saw_bibliography = true;
            f.block(Blk::References(out));
        }
    }

    /// `escapeinside={(*@}{@*)}` or `escapeinside=@@`, from the options of a listing.
    pub(super) fn escapes(&mut self, o: &[Token]) {
        for (k, v) in key_values(o) {
            if k == "mathescape" {
                self.math_escape = plain(&v) != "false";
            }
            if k == "escapeinside" || k == "escapechar" {
                let s = plain(&v);
                let parts: Vec<String> = match s.split_once("}{") {
                    Some((a, b)) => vec![a.trim_matches('{').to_owned(), b.trim_matches('}').to_owned()],
                    None => {
                        let c: Vec<char> = s.chars().filter(|c| !matches!(c, '{' | '}' | ' ')).collect();
                        let half = c.len().div_ceil(2);
                        vec![
                            c[..half].iter().collect(),
                            if c.len() == 1 { c.iter().collect() } else { c[half..].iter().collect() },
                        ]
                    }
                };
                self.escape = Some((parts[0].clone(), parts[1].clone())).filter(|(a, b)| !a.is_empty() && !b.is_empty());
            }
        }
    }

    /// LaTeX between the escape marks of a listing: its text, and the labels in it.
    pub(super) fn unescape(&mut self, text: String, t: usize) -> String {
        let text = if self.math_escape { listing_math(&text) } else { text };
        let Some((a, b)) = self.escape.clone() else { return text };
        let mut out = String::new();
        let mut rest = &text[..];
        while let Some((before, tail)) = rest.split_once(&a[..]) {
            let Some((inside, after)) = tail.split_once(&b[..]) else { break };
            out.push_str(before);
            let cur = self.cur.replace(t);
            self.x.r.push(Token::new(Tok::Stop, Pos::NONE));
            self.x.r.push_file(u16::MAX, format!("{inside} ").into());
            let v = flatten(self.flow(End::Stop));
            self.cur = cur;
            if v.iter()
                .any(|i| matches!(i, Inl::Ref { .. } | Inl::Cite { .. } | Inl::Note(_) | Inl::Image(_) | Inl::Unconverted(_)))
            {
                let what = "References, notes and pictures inside listings were left out";
                self.x.report.add("dropped", what.into(), Pos::NONE);
            }
            out.push_str(&plain_text(&v));
            rest = after;
        }
        out.push_str(rest);
        out
    }
}
