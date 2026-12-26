//! Lists and their numbers.

use super::*;

/// Typst goes through every number of a list, so a very large one would never end.
pub(super) const MAX_START: usize = 9999;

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

impl Parser<'_> {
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
            let numbers = |p: &str, from: usize| labels.iter().enumerate().all(|(k, l)| *l == number_text(p, from + k));
            (1..=26).find_map(|from| Some((patterns.into_iter().find(|p| numbers(p, from))?, from)))
        } else {
            None
        };
        let kind = if let Some((p, from)) = by_hand {
            ListKind::Numbers(Some(p.to_owned()).filter(|p| p != "1."), from)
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
}
