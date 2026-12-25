//! Commands of algorithmic, algpseudocode and algorithm2e. Lines that stay empty are left out by the writer.

use super::*;

impl Parser<'_> {
    fn step_line(&mut self, f: &mut Flow) {
        let text = !f.line.iter().all(|i| matches!(i, Inl::Space(_)));
        f.par();
        f.stepped = true;
        // Many short lines take far more memory than their tokens.
        self.x.count(20);
        if let Some(a) = &mut self.algo {
            // In algorithm2e a line ends here; in the others it begins.
            let empty = matches!(f.blocks.last(), Some(Blk::Line(_)));
            a.lines += usize::from(if a.e2 { text } else { !empty });
        }
        f.blocks.push(Blk::Line(self.algo.as_ref().map_or(0, |a| a.indent)));
    }

    fn keyword(f: &mut Flow, w: &str) {
        f.line.push(Inl::Styled(Style::Strong, vec![Inl::Text(w.into())]));
        f.line.push(Inl::Space(false));
    }

    fn indent(&mut self, by: i32) {
        if let Some(a) = &mut self.algo {
            a.indent = (a.indent as i32 + by).clamp(0, 12) as usize;
        }
    }

    pub(super) fn algorithm_command(&mut self, n: &str, f: &mut Flow) -> bool {
        let e2 = self.algo.as_ref().is_some_and(|a| a.e2);
        // algorithm2e: `\uIf` has no `end`, `\lIf` stands on one line.
        let block = n.strip_prefix(['u', 'l']).filter(|r| e2 && r.starts_with(char::is_uppercase)).unwrap_or(n);
        if let Some(w) = names::get("step-block", &block.to_ascii_lowercase()) {
            let (word, tail) = w.split_once('/').unwrap_or((w, ""));
            let word = word.replace('_', " ");
            if e2 {
                self.block_e2(block, &word, tail, block == n, f);
                return true;
            }
            self.x.opt();
            if word.starts_with("else") {
                self.indent(-1);
            }
            self.step_line(f);
            Self::keyword(f, &word);
            if !tail.is_empty() {
                let v = self.inline_arg();
                f.line.extend(v);
                f.space(false);
                Self::keyword(f, tail);
            }
            self.indent(1);
            return true;
        }
        if let Some(w) = names::get("step-word", &n.to_ascii_lowercase()) {
            if e2 {
                self.step_line(f);
                Self::keyword(f, w);
                let v = self.x.group().map(|g| self.inlines_from(&g)).unwrap_or_default();
                f.line.extend(v);
                if w.ends_with(':') {
                    self.step_line(f);
                }
                return true;
            }
            // `\Return` stands on the line `\State` began, and nothing before the first step is a step.
            match w {
                "return" | "print" if n.starts_with(char::is_uppercase) && !n[1..].starts_with(char::is_uppercase) => {}
                _ if f.stepped || !w.ends_with(':') => self.step_line(f),
                _ => f.par(),
            }
            // `\renewcommand{\algorithmicrequire}{\textbf{Input:}}`
            match self.x.body_of(&format!("algorithmic{}", n.to_ascii_lowercase())).map(<[_]>::to_vec) {
                Some(own) => {
                    let v = self.inlines_from(&own);
                    f.line.extend(v);
                    f.space(false);
                }
                None => Self::keyword(f, w),
            }
            return true;
        }
        match n {
            ";" if e2 => self.step_line(f),
            "KwTo" if e2 => Self::keyword(f, "to"),
            "tcp" | "tcc" if e2 => {
                self.x.star();
                let here = self.x.opt().is_some_and(|o| matches!(&*plain(&o), "f" | "h"));
                self.x.between('(', ')');
                self.comment(f);
                if !here && !self.algo.as_ref().is_some_and(|a| a.inside) {
                    self.step_line(f);
                }
            }
            "Comment" | "COMMENT" | "CommentLine" => self.comment(f),
            // A line with no number of its own.
            "Statex" | "STATEX" => f.par(),
            "State" | "STATE" => {
                self.step_line(f);
                self.x.star();
            }
            "Function" | "Procedure" | "FUNCTION" | "PROCEDURE" => {
                self.step_line(f);
                Self::keyword(f, &n.to_ascii_lowercase());
                self.call(f);
                self.indent(1);
            }
            "Until" | "UNTIL" => {
                self.indent(-1);
                self.step_line(f);
                Self::keyword(f, "until");
                let v = self.inline_arg();
                f.line.extend(v);
            }
            "Call" | "CALL" => self.call(f),
            "AND" | "And" => Self::keyword(f, "and"),
            _ => {
                let l = n.to_ascii_lowercase();
                let Some(w) =
                    l.strip_prefix("end").filter(|w| names::is("step-block", w) || matches!(*w, "function" | "procedure"))
                else {
                    return false;
                };
                self.indent(-1);
                self.step_line(f);
                Self::keyword(f, &format!("end {w}"));
            }
        }
        true
    }

    fn comment(&mut self, f: &mut Flow) {
        f.word(" ▷ ");
        let v = self.inline_arg();
        f.line.extend(v);
    }

    /// `{Name}{arguments}`
    fn call(&mut self, f: &mut Flow) {
        let v = self.inline_arg();
        f.line.push(Inl::Styled(Style::SmallCaps, v));
        if let Some(g) = self.x.group() {
            let v = self.inlines_from(&g);
            f.word("(");
            f.line.extend(v);
            f.word(")");
        }
    }

    /// A block of algorithm2e, whose steps are its argument.
    fn block_e2(&mut self, n: &str, word: &str, tail: &str, end: bool, f: &mut Flow) {
        let was = self.algo.as_mut().is_some_and(|a| std::mem::replace(&mut a.inside, true));
        let note = self.x.between('(', ')').map(|g| self.inlines_from(&g)).unwrap_or_default();
        let mut cond = if tail.is_empty() && n != "Repeat" { Vec::new() } else { self.inline_arg() };
        if let Some(a) = &mut self.algo {
            a.inside = was;
        }
        self.step_line(f);
        Self::keyword(f, word);
        if n != "Repeat" {
            f.line.append(&mut cond);
            f.space(false);
            if !tail.is_empty() {
                Self::keyword(f, tail);
            }
        }
        f.line.extend(note);
        for i in 0..if n == "eIf" { 2 } else { 1 } {
            if i > 0 {
                self.step_line(f);
                Self::keyword(f, "else");
            }
            let a = self.x.arg();
            self.indent(1);
            self.step_line(f);
            let v = self.blocks_from(&a);
            f.add(v);
            self.indent(-1);
        }
        if n == "Repeat" {
            self.step_line(f);
            Self::keyword(f, "until");
            f.line.extend(cond);
        } else if end {
            self.step_line(f);
            Self::keyword(f, "end");
        }
        self.step_line(f);
        self.x.skip_spaces();
    }
}
