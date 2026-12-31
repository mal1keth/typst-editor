//! Environments: floats, theorems, listings, reference lists.

use super::*;

pub(super) fn float_kind(name: &str) -> Option<FloatKind> {
    Some(match names::get("float", name)? {
        "figure" => FloatKind::Figure,
        "table" => FloatKind::Table,
        "algorithm" => FloatKind::Algorithm,
        _ => FloatKind::Listing,
    })
}

/// Whether a float stands in `b`. In another one it would be numbered after the one around it.
fn has_float(b: &Blk) -> bool {
    match b {
        Blk::Float { .. } => true,
        Blk::Boxed { body, .. } | Blk::Mini { body, .. } | Blk::Aligned(_, body) | Blk::Quote(body) => body.iter().any(has_float),
        Blk::List { items, .. } => items.iter().any(|i| i.body.iter().any(has_float)),
        _ => false,
    }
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
            b if has_float(&b) || count_captions(std::slice::from_ref(&b)) > 0 => {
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
    let mut out: Vec<Blk> = Vec::new();
    let inside = |body| loose_captions(body, targets);
    for b in blocks {
        match b {
            // A box in a list or a statement often stands there without a figure around it.
            Blk::List { kind, items } => {
                out.push(Blk::List { kind, items: items.into_iter().map(|i| Item { body: inside(i.body), ..i }).collect() });
            }
            Blk::Theorem { env, title, body, target } => {
                out.push(Blk::Theorem { env, title, body: inside(body), target });
            }
            Blk::Proof { title, body } => out.push(Blk::Proof { title, body: inside(body) }),
            Blk::File(id, body) => out.push(Blk::File(id, inside(body))),
            Blk::Quote(body) => out.push(Blk::Quote(inside(body))),
            Blk::Boxed { title, body } => out.push(Blk::Boxed { title, body: inside(body) }),
            Blk::Mini { body, width } => out.push(Blk::Mini { body: inside(body), width }),
            Blk::Caption { .. } => {
                let picture = |v: &[Inl]| v.iter().all(|i| matches!(i, Inl::Image(_) | Inl::Space(_) | Inl::Break));
                // The label of a list item stays outside.
                if let Some(Blk::Par(v)) = out.last_mut() {
                    if matches!(&v[..], [Inl::Anchor(_), rest @ ..] if !rest.is_empty() && picture(rest)) {
                        let rest = v.split_off(1);
                        out.push(Blk::Par(rest));
                    }
                }
                let shown = |b: &Blk| match b {
                    Blk::Par(v) => picture(v),
                    b => matches!(b, Blk::Table(_) | Blk::Mini { .. } | Blk::Part { .. } | Blk::Boxed { .. }) && !has_float(b),
                };
                // `\input{table}\captionof{table}{...}`
                while let Some(Blk::File(_, v)) = out.pop_if(|b| matches!(b, Blk::File(_, v) if v.last().is_some_and(shown))) {
                    out.extend(v);
                }
                let mut part: Vec<Blk> = out.pop_if(|b| shown(b)).into_iter().collect();
                part.push(b);
                out.extend(own_floats(part, targets));
            }
            Blk::Aligned(how, body) if count_captions(&body) > 0 => out.push(Blk::Aligned(how, own_floats(body, targets))),
            Blk::Aligned(how, body) => out.push(Blk::Aligned(how, inside(body))),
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

    /// A box, and after it the captions of figures that stand in it: they belong to the figure around the
    /// box, or need one.
    pub(super) fn boxed(&self, title: Option<Vec<Inl>>, body: Vec<Blk>, f: &mut Flow) {
        let of_figure = |b: &Blk| {
            let float = |t: &usize| matches!(self.targets[*t].kind, TargetKind::Float(_));
            (self.in_float || self.captions.is_empty()) && matches!(b, Blk::Caption { target, .. } if float(target))
        };
        let (captions, body): (Vec<Blk>, Vec<Blk>) = body.into_iter().partition(of_figure);
        f.par();
        if title.is_some() || !body.is_empty() || captions.is_empty() {
            f.block(Blk::Boxed { title, body });
        }
        f.blocks.extend(captions);
    }

    pub(super) fn display_env(&mut self, env: &str, f: &mut Flow) {
        let eqs = self.display_math(env);
        let mut out = Vec::new();
        for mut e in eqs {
            // The table of contents repeats a heading, and a label can't be there twice: the heading takes it.
            if let Some(t) = self.in_heading.filter(|_| e.numbered || !e.labels.is_empty()) {
                for (l, pos) in std::mem::take(&mut e.labels) {
                    self.label_for(l.trim(), t, pos);
                }
                e.numbered = false;
                self.x.report.add("changed", "A formula in a heading lost its number".into(), Pos::NONE);
            }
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
        let has = |x: &str| opts.iter().any(|o| o.strip_prefix("format=").unwrap_or(o) == x);
        self.class.two_columns |= has("twocolumn")
            || has("reprint")
            || name.starts_with("ieeetran") && !has("onecolumn") && !has("draftcls")
            || matches!(name.as_str(), "sig-alternate" | "acm_proc_article-sp" | "mnras" | "emulateapj" | "aa" | "epl");
        self.class.two_columns |=
            name == "acmart" && !has("sigchi-a") && ["sig", "acmtog", "acmengage"].iter().any(|f| o.contains(f));
        let size = [9.0, 10.0, 11.0, 12.0].into_iter().find(|s| has(&format!("{s}pt")) || *s == 12.0 && name.ends_with("12"));
        let page = &mut self.x.page;
        page.size = size.unwrap_or(match &name[..] {
            "acmart" if !["acmsmall", "acmlarge", "sigplan", "acmengage"].iter().any(|f| has(f)) => 9.0,
            "mnras" | "mn2e" => 9.0,
            "svjour3" if !self.class.two_columns && !has("smallextended") => 9.5,
            _ if name.starts_with("revtex") && has("preprint") => 12.0,
            _ => 10.0,
        });
        // These say so in their files, which few papers bring.
        let journal = name == "elsarticle" && ["1p", "3p", "5p"].iter().any(|o| has(o));
        if journal || matches!(name.as_str(), "mnras" | "mn2e" | "svjour3") {
            page.set_paper("a4paper");
        }
        opts.iter().for_each(|o| page.set_paper(o));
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
        let known =
            self.x.page.set_class(if name.starts_with("ieeetran") { "ieeetran" } else { &name }, &has, self.class.two_columns);
        self.class.size = Some(if known || size.is_some() || !self.class.two_columns { self.x.page.size } else { 9.5 });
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
        let around = std::mem::replace(&mut self.page, false);
        let v = self.page();
        self.page = around;
        v
    }

    /// The same for one that is part of the page, where a file can stay a file.
    fn page(&mut self) -> Vec<Blk> {
        self.x.open_group();
        let v = self.flow_here(End::Env);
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
                let v = self.flow_here(End::Env);
                f.add(v);
            }
            "document" => {
                self.begun = true;
                self.x.r.at_letter = false;
                // The preamble prints nothing; what it says about the paper is in `front`.
                f.line.clear();
                f.blocks.clear();
                f.in_line.clear();
                f.files.clear();
                f.page_end = None;
                self.silent = self.x.r.opened.clone();
                self.x.report.found.iter_mut().filter(|n| n.kind == "unconverted").for_each(|n| n.kind = "preamble");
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
                let (cur, in_float, t) = (
                    self.cur,
                    self.in_float,
                    if matches!(base, "longtable" | "xltabular" | "longtabu") {
                        Some(self.new_target(TargetKind::Float(FloatKind::Table)))
                    } else {
                        None
                    },
                );
                if let Some(t) = t {
                    self.cur = Some(t);
                    self.captions.push((t, false));
                    // What stands in its cells does not belong to a float around it.
                    self.in_float = false;
                }
                let mut table = self.table(name);
                self.in_float = in_float;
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
            "thebibliography" | "mcitethebibliography" => {
                self.x.arg();
                self.references(f);
            }
            "abstract" | "abstracts" | "onecolabstract" | "@twocolumnfalse" => {
                self.x.opt();
                let v = self.page();
                f.par();
                let text = |b: &Blk| !flatten(vec![b.clone()]).is_empty();
                if base == "abstract" && self.front.title.is_empty() && f.blocks.iter().any(text) {
                    // Below a title made by hand.
                    let head = Blk::Par(vec![Inl::Styled(Style::Strong, vec![Inl::Text("Abstract".into())])]);
                    f.block(Blk::Aligned("center", vec![head]));
                    f.block(Blk::Quote(v));
                } else if base == "abstract" && self.front.summary.is_empty() {
                    self.front.summary = v;
                    self.summary_from = self.x.r.current();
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
                // The end mark comes with the proof, and stands before a break.
                let page_end = body.pop_if(|b| matches!(b, Blk::PageEnd(_)));
                if let Some(Blk::Par(v)) = body.last_mut() {
                    let text = tidy(std::mem::take(v));
                    let own = matches!(&text[..], [.., Inl::Fill, Inl::Math(m)] if m.starts_with("square"));
                    *v = text[..text.len() - if own { 2 } else { 0 }].to_vec();
                }
                f.block(Blk::Proof { title, body });
                f.blocks.extend(page_end);
            }
            "appendix" | "appendices" => {
                f.block(Blk::Appendix);
                let v = self.flow_here(End::Env);
                f.add(v);
            }
            "acks" | "acknowledgments" | "acknowledgements" | "acknowledgement" | "acknowledgment" | "Acknowledgments"
            | "ack" => {
                let t = self.new_target(TargetKind::Section { numbered: false, title: "Acknowledgements".into() });
                f.block(Blk::Head { level: 1, title: vec![Inl::Text("Acknowledgements".into())], target: t });
                let v = self.flow_here(End::Env);
                f.add(v);
            }
            "mdframed" | "framed" | "tcolorbox" | "shaded" | "boxedminipage" | "fmpage" | "shadequote" | "boxedtext" | "fbox" => {
                let o = self.x.opt().unwrap_or_default();
                let title = key_values(&o)
                    .into_iter()
                    .find(|(k, _)| k == "title" || k == "frametitle")
                    .map(|(_, v)| self.inlines_from(&v));
                let v = self.content();
                self.boxed(title, v, f);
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
                let mut v = self.page();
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
                    let e = format!("@{kind}{{{key},{fields}}}");
                    let e = crate::bib::read(&e, &mut std::collections::HashMap::new(), |_| true, || false);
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
            self.listed.extend(out.iter().map(|r| (r.key.clone(), !r.author.is_empty())));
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
