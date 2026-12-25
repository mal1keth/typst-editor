//! Environments. This part knows `document` and `abstract`; the others come with the next and stay
//! marked until then.

use super::*;

impl Parser<'_> {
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
        match name {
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
            "abstract" if self.front.summary.is_empty() => {
                self.x.open_group();
                self.front.summary = self.flow(End::Env);
                self.x.close_group();
            }
            _ => {
                let src = self.env_source(name);
                let i = self.unconverted(name, src, pos);
                f.block(Blk::Par(vec![i]));
            }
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
}
