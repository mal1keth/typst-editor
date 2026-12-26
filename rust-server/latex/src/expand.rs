//! The author's macros. `Expander::next` gives the parser the next token that isn't a macro, a
//! definition, a conditional or an `\input`.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Instant;

use crate::names;
use crate::page::Page;
use crate::project::Project;
use crate::text::number_text;
use crate::token::{plain, source, split, unbraced, Cat, Pos, Reader, Tok, Token, MAX_NAME};
use crate::{Limits, Report};

#[derive(Debug, Clone, PartialEq, Eq)]
enum Arg {
    Must,
    /// `[...]` with a default; None is xparse's "no value". xparse has other delimiters too.
    Opt(char, char, Option<Vec<Token>>),
    /// `*`, or another mark of xparse's.
    Mark(char),
    /// Everything up to these tokens (`\def\x#1;{...}`).
    Until(Vec<Token>),
}

impl PartialEq for Token {
    fn eq(&self, o: &Token) -> bool {
        self.tok == o.tok || self.is_space() && o.is_space()
    }
}
impl Eq for Token {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Macro {
    /// Tokens that must follow the name (`\def\x(#1){...}`).
    prefix: Vec<Token>,
    args: Vec<Arg>,
    body: Vec<Token>,
}

#[derive(Debug, Clone)]
enum Meaning {
    Macro(Rc<Macro>),
    /// `\let`: LaTeX's own command of this name, or a character.
    Own(Token),
}

#[derive(Debug, Clone)]
struct Env {
    begin: Rc<Macro>,
    end: Vec<Token>,
}

/// An operator from `\DeclareMathOperator`.
#[derive(Debug, Clone)]
pub struct Operator {
    pub name: String,
    pub text: Vec<Token>,
    pub limits: bool,
}

#[derive(Debug, Clone)]
pub struct Theorem {
    pub title: Vec<Token>,
    /// The environment whose counter this one shares.
    pub shares: Option<String>,
    pub within: Option<String>,
    pub numbered: bool,
    /// From `\theoremstyle`.
    pub style: String,
}

#[derive(Clone)]
pub struct Expander<'a> {
    pub r: Reader,
    pub project: &'a Project,
    pub report: Report,
    pub limits: Limits,
    start: Instant,
    pub expansions: u64,
    /// Set once a limit is hit; from then on the input is at its end.
    pub over: Option<&'static str>,
    macros: HashMap<Rc<str>, Meaning>,
    /// The macros of prelude.tex, for the names the document leaves alone.
    prelude: HashMap<Rc<str>, Meaning>,
    envs: HashMap<Rc<str>, Env>,
    flags: HashMap<String, bool>,
    /// What to restore at the end of each open group.
    undo: Vec<HashMap<Rc<str>, Option<Meaning>>>,
    /// `\global` was read: the next definition outlives its group.
    global: bool,
    pub operators: HashMap<String, Operator>,
    /// The author's environments for code, which are read as written.
    pub verbatim: HashSet<String>,
    pub theorems: HashMap<String, Theorem>,
    theorem_style: String,
    pub counters_within: HashMap<String, String>,
    pub packages: HashSet<String>,
    pub page: Page,
    loaded: HashSet<String>,
    /// Reading a package's file: only plain definitions count.
    pub in_package: bool,
    /// Reading the name in `\csname...\endcsname`.
    in_csname: bool,
    /// Reading what `\if` compares, where `\relax` counts.
    in_if: bool,
    pub math: bool,
    /// The parser can make a file of what an `\input` holds here.
    pub marks: bool,
    /// Depth of nested expansion of names and tests.
    depth: u32,
    /// Conditionals and names being read inside one another.
    nested: u32,
}

const ENDLESS: &str = "The document's macros expand without end";
const MAX_NESTED: u32 = 100;

impl<'a> Expander<'a> {
    pub fn new(project: &'a Project, limits: Limits, start: Instant) -> Expander<'a> {
        let flags = HashMap::from([("@twocolumn".to_owned(), false)]);
        let mut x = Expander {
            r: Reader::default(),
            project,
            report: Report::default(),
            limits,
            start,
            expansions: 0,
            over: None,
            macros: HashMap::new(),
            prelude: HashMap::new(),
            envs: HashMap::new(),
            flags,
            undo: Vec::new(),
            global: false,
            operators: HashMap::new(),
            verbatim: HashSet::new(),
            theorems: HashMap::new(),
            theorem_style: "plain".into(),
            counters_within: HashMap::new(),
            packages: HashSet::new(),
            page: Page::default(),
            loaded: HashSet::new(),
            in_package: false,
            in_csname: false,
            in_if: false,
            math: false,
            marks: false,
            depth: 0,
            nested: 0,
        };
        x.r.push_file(u16::MAX, include_str!("prelude.tex").into());
        while x.next().is_some() {}
        x.prelude = std::mem::take(&mut x.macros);
        // They mean LaTeX's own commands, whatever the document calls by those names.
        for m in x.prelude.values_mut() {
            if let Meaning::Macro(m) = m {
                Rc::make_mut(m).body.iter_mut().for_each(|t| t.own = true);
            }
        }
        x.r = Reader::default();
        x
    }

    fn check(&mut self) -> bool {
        if self.over.is_some() {
            return false;
        }
        let why = if self.r.read > self.limits.tokens {
            "The document is too large to convert"
        } else if self.r.waiting > self.limits.waiting || self.expansions > self.limits.expansions {
            ENDLESS
        } else if self.r.read.is_multiple_of(1024) && self.late() {
            crate::TOO_LONG
        } else {
            return true;
        };
        self.stop(why);
        false
    }

    /// For what is copied without being read again: counts as `n` more tokens.
    pub fn count(&mut self, n: u64) {
        self.r.read += n;
        self.check();
    }

    pub fn late(&self) -> bool {
        self.start.elapsed() > self.limits.time
    }

    pub fn stop(&mut self, why: &'static str) {
        self.over = Some(why);
        self.r.clear();
    }

    /// The next token as written.
    pub fn raw(&mut self) -> Option<Token> {
        if !self.check() {
            return None;
        }
        self.r.raw()
    }

    /// The next token as written, unless the list being read ends here.
    fn token(&mut self) -> Option<Token> {
        let t = self.raw();
        self.unless_end(t)
    }

    fn unless_end(&mut self, t: Option<Token>) -> Option<Token> {
        let t = t?;
        if t.tok == Tok::Stop {
            self.r.push(t);
            return None;
        }
        Some(t)
    }

    fn char(&mut self) -> Option<char> {
        match self.token()?.tok {
            Tok::Ch(c, _) => Some(c),
            _ => None,
        }
    }

    /// The name of the command that comes next.
    fn command(&mut self) -> Option<Rc<str>> {
        match self.token()?.tok {
            Tok::Cs(n) => Some(n),
            _ => None,
        }
    }

    pub fn open_group(&mut self) {
        self.undo.push(HashMap::new());
    }

    pub fn close_group(&mut self) {
        for (name, old) in self.undo.pop().unwrap_or_default() {
            match old {
                Some(m) => self.macros.insert(name, m),
                None => self.macros.remove(&name),
            };
        }
    }

    fn set(&mut self, name: Rc<str>, m: Meaning, global: bool) {
        let old = self.macros.insert(name.clone(), m);
        if global {
            self.undo.iter_mut().for_each(|u| drop(u.remove(&name)));
        } else if let Some(u) = self.undo.last_mut() {
            u.entry(name).or_insert(old);
        }
    }

    fn macro_of(&self, name: &str) -> Option<&Meaning> {
        self.macros.get(name).or_else(|| self.prelude.get(name).filter(|_| !self.operators.contains_key(name)))
    }

    fn may_define(&self, name: &str, body: &[Token]) -> bool {
        if names::is("own", name) {
            return false;
        }
        if !self.in_package {
            return true;
        }
        // A package's internals work on TeX's own registers, which mean nothing here.
        !name.contains('@')
            && !names::known_command(name)
            && !body.iter().any(|t| matches!(&t.tok, Tok::Cs(n) if n.contains('@') || names::is("primitive", n)))
    }

    /// The body of the author's macro `name` when it takes no arguments.
    pub fn body_of(&self, name: &str) -> Option<&[Token]> {
        match self.macros.get(name)? {
            Meaning::Macro(m) if m.args.is_empty() => Some(&m.body),
            _ => None,
        }
    }

    pub fn is_macro(&self, name: &str) -> bool {
        self.macros.contains_key(name)
    }

    pub fn skip_spaces(&mut self) {
        while let Some(t) = self.raw() {
            if !t.is_space() {
                self.r.push(t);
                return;
            }
        }
    }

    /// The next token after spaces when `want` holds for it; otherwise nothing is consumed.
    pub fn next_if(&mut self, want: impl Fn(&Token) -> bool) -> Option<Token> {
        let mut read = Vec::new();
        while let Some(t) = self.raw() {
            if !t.is_space() && want(&t) {
                return Some(t);
            }
            let space = t.is_space();
            read.push(t);
            if !space {
                break;
            }
        }
        self.r.push_all(&read);
        None
    }

    pub fn star(&mut self) -> bool {
        self.eat_ch('*')
    }

    /// Consumes `c` when it is the next token after spaces.
    pub fn eat_ch(&mut self, c: char) -> bool {
        self.next_if(|t| t.is_ch(c)).is_some()
    }

    /// One of TeX's keywords, such as `plus` or `pt`, when it comes next after spaces.
    pub fn keyword(&mut self, words: &[&'static str]) -> Option<&'static str> {
        let mut read: Vec<Token> = Vec::new();
        let mut s = String::new();
        while s.len() < 6 {
            let Some(t) = self.raw() else { break };
            read.push(t);
            match read[read.len() - 1].tok {
                Tok::Ch(c, Cat::Letter) => s.push(c),
                Tok::Ch(_, Cat::Space) if s.is_empty() => {}
                _ => break,
            }
        }
        let found = words.iter().find(|w| s.starts_with(**w)).copied();
        let spaces = read.iter().take_while(|t| t.is_space()).count();
        self.r.push_all(&read[found.map_or(0, |w| spaces + w.len())..]);
        found
    }

    /// The tokens up to the brace that closes the group just opened. Empty at the end of input, with
    /// what was read put back.
    fn group_rest(&mut self) -> Vec<Token> {
        self.up_to(false, |_, depth| depth < 0).unwrap_or_default()
    }

    /// The tokens up to the one with which `end` holds; that one is consumed too. None when the
    /// input, the group around it or (with `par`) the paragraph ends first, with what was read put back.
    fn up_to(&mut self, par: bool, end: impl Fn(&[Token], i32) -> bool) -> Option<Vec<Token>> {
        let mut out = Vec::new();
        let mut depth = 0;
        while let Some(t) = self.raw() {
            depth += t.nest();
            let stop = depth < 0 || t.tok == Tok::Stop || par && t.is_cs("par");
            out.push(t);
            if end(&out, depth) {
                out.pop();
                return Some(out);
            }
            if stop {
                break;
            }
        }
        if self.over.is_none() {
            self.r.push_all(&out);
        }
        None
    }

    /// A required argument: a group's tokens or one token. Empty when there is none.
    pub fn arg(&mut self) -> Vec<Token> {
        self.skip_spaces();
        match self.raw() {
            Some(t) if t.cat() == Some(Cat::Open) => self.group_rest(),
            Some(t) if t.cat() == Some(Cat::Close) || t.tok == Tok::Stop || t.is_cs("par") => {
                self.r.push(t);
                Vec::new()
            }
            Some(t) => vec![t],
            None => Vec::new(),
        }
    }

    /// The group's tokens when a group comes next.
    pub fn group(&mut self) -> Option<Vec<Token>> {
        self.next_if(|t| t.nest() > 0).map(|_| self.group_rest())
    }

    /// `[...]`, or None with nothing consumed.
    pub fn opt(&mut self) -> Option<Vec<Token>> {
        self.between('[', ']')
    }

    pub fn between(&mut self, open: char, close: char) -> Option<Vec<Token>> {
        let first = self.next_if(|t| t.is_ch(open))?;
        let found = self.up_to(true, |v, depth| depth == 0 && v[v.len() - 1].is_ch(close));
        if found.is_none() {
            self.r.push(first);
        }
        found
    }

    /// The argument as a name: macros in it are expanded, commands dropped.
    pub fn name_arg(&mut self) -> String {
        let a = self.arg();
        plain(&self.expand_list(a))
    }

    /// `tokens` with the author's macros expanded.
    pub fn expand_list(&mut self, tokens: Vec<Token>) -> Vec<Token> {
        let has_macro = tokens
            .iter()
            .any(|t| matches!(&t.tok, Tok::Cs(n) if self.macros.contains_key(n) || &**n == "csname" || &**n == "noexpand"));
        if !has_macro || self.depth > 20 {
            return tokens;
        }
        self.depth += 1;
        self.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.r.push_all(&tokens);
        let mut out = Vec::new();
        while let Some(t) = self.next() {
            if t.tok == Tok::Stop {
                break;
            }
            out.push(t);
        }
        self.depth -= 1;
        out
    }

    /// Whether `t` is TeX's own command `name`, or has been made the same with `\let`.
    fn is_own(&self, t: &Token, name: &str) -> bool {
        match self.meaning_of(t) {
            Some(Meaning::Own(o)) => o.is_cs(name),
            Some(_) => false,
            None => t.is_cs(name),
        }
    }

    /// Puts back what `t`, just read, stands for, expanded one step.
    fn expand_once(&mut self, t: Token) {
        match self.meaning_of(&t) {
            Some(Meaning::Macro(m)) => {
                self.expansions += 1;
                let body = self.fill(&m);
                self.r.push_all(&body);
            }
            _ if self.is_own(&t, "csname") => {
                let n = self.csname();
                self.r.push(Token::new(Tok::Cs(n), t.pos));
            }
            // The end of a branch: what follows the conditional is read next.
            _ if self.is_own(&t, "else") || self.is_own(&t, "or") => drop(self.skip_branch(false)),
            _ if self.is_own(&t, "fi") => {}
            _ => self.r.push(t),
        }
    }

    /// `list` with its first token expanded one step, as `\@for` does.
    fn list_once(&mut self, list: &[Token]) -> Vec<Token> {
        self.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.r.push_all(list);
        if let Some(t) = self.token() {
            self.expand_once(t);
        }
        std::iter::from_fn(|| self.raw().filter(|t| t.tok != Tok::Stop)).collect()
    }

    /// Puts back a loop, written out: `before{item}after` for each item.
    fn repeat(&mut self, items: &[&[Token]], before: &[Token], after: &[Token]) {
        if matches!(items, [[]]) {
            return;
        }
        let brace = |c, k| Token::new(Tok::Ch(c, k), Pos::NONE);
        let mut out = Vec::new();
        for item in items {
            out.extend_from_slice(before);
            out.push(brace('{', Cat::Open));
            out.extend_from_slice(if item.first().is_some_and(|t| t.nest() > 0) { unbraced(item) } else { item });
            out.push(brace('}', Cat::Close));
            out.extend_from_slice(after);
            self.expansions += 1;
            if out.len() > self.limits.waiting {
                return self.stop(ENDLESS);
            }
        }
        self.r.push_all(&out);
    }

    /// A command name for a definition: `\name` or `{\name}`.
    fn target(&mut self) -> Option<Rc<str>> {
        let a = self.arg();
        a.iter().find_map(|t| match &t.tok {
            Tok::Cs(n) => Some(n.clone()),
            Tok::Ch('~', Cat::Tie) => Some("~".into()),
            _ => None,
        })
    }

    /// The arguments of `\newcommand` and its like, or of `\NewDocumentCommand` and its like.
    fn args_for(&mut self, name: &str) -> Vec<Arg> {
        if !name.contains("Document") {
            let n = self.opt().map_or(0, |t| plain(&t).parse().unwrap_or(0)).min(9);
            let mut args = vec![Arg::Must; n];
            if let (Some(first), Some(d)) = (args.first_mut(), self.opt()) {
                *first = Arg::Opt('[', ']', Some(d));
            }
            return args;
        }
        let spec = self.arg();
        self.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.r.push_all(&spec);
        let mut args = Vec::new();
        while let Some(t) = self.raw().filter(|t| t.tok != Tok::Stop) {
            let Tok::Ch(c, _) = t.tok else { continue };
            match c {
                'm' => args.push(Arg::Must),
                'o' => args.push(Arg::Opt('[', ']', None)),
                'O' => args.push(Arg::Opt('[', ']', Some(self.arg()))),
                's' => args.push(Arg::Mark('*')),
                't' => args.extend(self.char().map(Arg::Mark)),
                'd' | 'D' | 'r' | 'R' => {
                    let (Some(open), Some(close)) = (self.char(), self.char()) else { break };
                    let default = c.is_uppercase().then(|| self.arg());
                    args.push(Arg::Opt(open, close, default));
                }
                '>' => drop(self.arg()),
                _ => {}
            }
        }
        args.truncate(9);
        args
    }

    /// Defines `n` unless it is one of the names whose meaning is LaTeX's own here.
    fn define(&mut self, n: Rc<str>, prefix: Vec<Token>, args: Vec<Arg>, body: Vec<Token>, global: bool) {
        if self.may_define(&n, &body) {
            self.set(n, Meaning::Macro(Rc::new(Macro { prefix, args, body })), global);
        }
    }

    /// `\def`'s parameter text, up to the brace that opens the body.
    fn def_args(&mut self) -> (Vec<Token>, Vec<Arg>) {
        let mut prefix = Vec::new();
        let mut args: Vec<Arg> = Vec::new();
        while let Some(t) = self.raw() {
            if t.cat() == Some(Cat::Open) || t.tok == Tok::Stop {
                self.r.push(t);
                break;
            }
            if t.cat() == Some(Cat::Param) {
                match self.raw() {
                    Some(d) if d.cat() == Some(Cat::Open) => {
                        self.r.push(d);
                        break;
                    }
                    _ => args.push(Arg::Until(Vec::new())),
                }
                continue;
            }
            match args.last_mut() {
                Some(Arg::Until(v)) => v.push(t),
                _ => prefix.push(t),
            }
            if prefix.len() > 1000 || args.len() > 9 {
                break;
            }
        }
        for a in &mut args {
            if *a == Arg::Until(Vec::new()) {
                *a = Arg::Must;
            }
        }
        while prefix.last().is_some_and(Token::is_space) {
            prefix.pop();
        }
        (prefix, args)
    }

    /// Reads a macro's arguments and gives its body with them filled in.
    fn fill(&mut self, m: &Macro) -> Vec<Token> {
        for p in &m.prefix {
            match self.raw() {
                Some(t) if t == *p => {}
                Some(t) => {
                    self.r.push(t);
                    break;
                }
                None => break,
            }
        }
        let mut vals: Vec<Vec<Token>> = Vec::with_capacity(m.args.len());
        for a in &m.args {
            vals.push(match a {
                Arg::Must => self.arg(),
                Arg::Opt(open, close, d) => {
                    self.between(*open, *close).or_else(|| d.clone()).unwrap_or_else(|| vec![Token::cs("NoValue")])
                }
                Arg::Mark(c) => vec![Token::cs(if self.eat_ch(*c) { "BooleanTrue" } else { "BooleanFalse" })],
                Arg::Until(end) => self.until(end),
            });
        }
        if vals.is_empty() && !m.body.iter().any(|t| t.cat() == Some(Cat::Param)) {
            return m.body.clone();
        }
        let mut out = Vec::with_capacity(m.body.len());
        let mut i = 0;
        while i < m.body.len() {
            let t = &m.body[i];
            if t.cat() == Some(Cat::Param) {
                match m.body.get(i + 1).map(|t| &t.tok) {
                    Some(Tok::Ch(d @ '1'..='9', _)) => {
                        if let Some(v) = vals.get(*d as usize - '1' as usize) {
                            out.extend(v.iter().cloned());
                        }
                        if out.len() > self.limits.waiting {
                            self.stop(ENDLESS);
                            return Vec::new();
                        }
                        i += 2;
                        continue;
                    }
                    Some(Tok::Ch('#', Cat::Param)) => {
                        out.push(t.clone());
                        i += 2;
                        continue;
                    }
                    _ => {}
                }
            }
            out.push(t.clone());
            i += 1;
        }
        out
    }

    /// An argument that ends at the tokens `end`; empty, with nothing taken, when they don't come.
    fn until(&mut self, end: &[Token]) -> Vec<Token> {
        let Some(v) = self.up_to(false, |v, depth| depth == 0 && v.ends_with(end)) else { return Vec::new() };
        unbraced(&v[..v.len() + 1 - end.len()]).to_vec()
    }

    /// Skips the branch of a conditional not taken: to `\fi`, or to `\else` or `\or` when `to_else`.
    /// True when it was `\or`.
    fn skip_branch(&mut self, to_else: bool) -> bool {
        let mut depth = 0;
        while let Some(t) = self.token() {
            let Tok::Cs(n) = &t.tok else { continue };
            if self.is_if(n) {
                depth += 1;
            } else if &**n == "fi" {
                if depth == 0 {
                    return false;
                }
                depth -= 1;
            } else if (&**n == "else" || &**n == "or") && depth == 0 && to_else {
                return &**n == "or";
            }
        }
        false
    }

    pub fn number(&mut self) -> i64 {
        self.known_number().unwrap_or(0)
    }

    /// The next number; None when it is a register, whose value isn't known.
    fn known_number(&mut self) -> Option<i64> {
        let mut s = String::new();
        let mut base = 10;
        self.skip_spaces();
        while let Some(t) = self.next() {
            match t.tok {
                // A code in hexadecimal or octal, or of the character that follows.
                Tok::Ch('"', _) if s.is_empty() && base == 10 => base = 16,
                Tok::Ch('\'', _) if s.is_empty() && base == 10 => base = 8,
                Tok::Ch('`', _) if s.is_empty() && base == 10 => {
                    let c = match self.raw()?.tok {
                        Tok::Ch(c, _) => c,
                        Tok::Cs(n) => n.chars().next()?,
                        _ => return None,
                    };
                    return Some(i64::from(u32::from(c)));
                }
                Tok::Ch(c, _) if base == 16 && c.is_ascii_hexdigit() => s.push(c),
                Tok::Ch(c, Cat::Other) if c.is_ascii_digit() || (c == '-' && s.is_empty()) => s.push(c),
                Tok::Ch(_, Cat::Space) => break,
                Tok::Cs(ref n) if s.is_empty() && !matches!(&**n, "relax" | "par") => {
                    if matches!(&**n, "value" | "c") {
                        self.arg();
                    }
                    return None;
                }
                Tok::Cs(ref n) if &**n == "relax" => break,
                _ => {
                    self.r.push(t);
                    break;
                }
            }
        }
        Some(i64::from_str_radix(&s, base).unwrap_or(0))
    }

    fn meaning_of(&self, t: &Token) -> Option<Meaning> {
        match &t.tok {
            Tok::Cs(n) if !t.own => self.macro_of(n).cloned(),
            _ => None,
        }
    }

    fn same_meaning(&self, a: &Token, b: &Token) -> bool {
        match (self.meaning_of(a), self.meaning_of(b)) {
            (Some(Meaning::Macro(x)), Some(Meaning::Macro(y))) => x == y,
            (Some(Meaning::Own(x)), Some(Meaning::Own(y))) => x == y,
            (Some(Meaning::Own(x)), None) => x == *b,
            (None, Some(Meaning::Own(y))) => y == *a,
            (None, None) => {
                // Two commands nobody defined mean the same (`\ifx\x\undefined`).
                let unknown = |t: &Token| matches!(&t.tok, Tok::Cs(n) if !names::known_command(n));
                a == b || (unknown(a) && unknown(b))
            }
            _ => false,
        }
    }

    fn test(&mut self, name: &str) -> bool {
        match name {
            "iftrue" | "ifpdf" | "ifPDFTeX" | "ifpdftex" => true,
            "ifmmode" => self.math,
            "ifx" => match (self.token(), self.token()) {
                (Some(a), Some(b)) => self.same_meaning(&a, &b),
                _ => false,
            },
            "if" | "ifcat" => {
                let was = std::mem::replace(&mut self.in_if, true);
                let mut side = || {
                    let t = self.next();
                    self.unless_end(t)
                };
                let (a, b) = (side(), side());
                self.in_if = was;
                let command = |t: &Option<Token>| matches!(t, Some(Token { tok: Tok::Cs(_), .. }));
                a.is_some() && a == b || command(&a) && command(&b)
            }
            "ifnum" | "ifdim" => {
                let side = |x: &mut Self| {
                    let n = x.number();
                    if name == "ifdim" {
                        x.keyword(&["pt", "em", "ex", "cm", "mm", "in", "bp", "pc", "sp"]);
                    }
                    n
                };
                let a = side(self);
                let op = self.next();
                let op = self.unless_end(op);
                let b = side(self);
                match op.map(|t| t.tok) {
                    Some(Tok::Ch('<', _)) => a < b,
                    Some(Tok::Ch('>', _)) => a > b,
                    _ => a == b,
                }
            }
            "ifodd" => self.number() % 2 != 0,
            "ifdefined" => self.command().is_none_or(|n| !self.undefined(&n)),
            "ifcsname" => {
                let n = self.csname();
                self.macros.contains_key(&*n)
            }
            "ifvoid" | "ifhbox" | "ifvbox" | "ifeof" => {
                self.raw();
                false
            }
            "iffalse" => false,
            _ => name.strip_prefix("if").is_some_and(|f| self.flag(f)),
        }
    }

    fn csname(&mut self) -> Rc<str> {
        let mut s = String::new();
        let was = std::mem::replace(&mut self.in_csname, true);
        while let Some(t) = self.next() {
            match &t.tok {
                Tok::Cs(n) if &**n == "endcsname" => break,
                Tok::Ch(c, _) => s.push(*c),
                Tok::Stop => {
                    self.r.push(t);
                    break;
                }
                _ => {}
            }
            if s.len() > MAX_NAME {
                break;
            }
        }
        self.in_csname = was;
        self.r.name(&s)
    }

    /// The test of `\ifthenelse`: `\equal{a}{b}`, `\boolean{x}`, `\isundefined\x`, `\NOT` one of them.
    fn ifthen_test(&mut self, test: &[Token]) -> bool {
        let mut test = unbraced(test);
        let mut yes = true;
        while let Some(t) = test.first().filter(|t| t.is_cs("not") || t.is_cs("NOT") || t.is_space()) {
            yes ^= !t.is_space();
            test = &test[1..];
        }
        let Some(Tok::Cs(n)) = test.first().map(|t| t.tok.clone()) else { return false };
        self.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.r.push_all(&test[1..]);
        let v = match &*n {
            "equal" => self.name_arg() == self.name_arg(),
            "boolean" => {
                let f = self.name_arg();
                self.flag(&f)
            }
            "isundefined" => self.target().is_none_or(|n| self.undefined(&n)),
            _ => !yes,
        };
        while self.raw().is_some_and(|t| t.tok != Tok::Stop) {}
        v == yes
    }

    /// Whether `name` starts a conditional: one of TeX's, or of the author's `\newif`.
    fn is_if(&self, name: &str) -> bool {
        names::is("if", name) || name.strip_prefix("if").is_some_and(|f| self.flags.contains_key(f))
    }

    fn flag(&self, name: &str) -> bool {
        self.flags.get(name).copied().unwrap_or(false)
    }

    fn undefined(&self, name: &str) -> bool {
        !self.macros.contains_key(name) && !names::known_command(name)
    }

    /// The characters up to the next space or command.
    fn word(&mut self) -> String {
        self.skip_spaces();
        let mut s = String::new();
        while let Some(t) = self.raw() {
            match t.tok {
                Tok::Ch(c, Cat::Letter | Cat::Other | Cat::Sub) => s.push(c),
                _ => {
                    self.r.push(t);
                    break;
                }
            }
        }
        s
    }

    /// Reads the branches of `name` and keeps one. `\IfValueT` and its like have only one.
    fn pick(&mut self, name: &str, yes: bool) {
        let one = |end| name.starts_with("If") && name.ends_with(end) && !name.ends_with("TF");
        let a = if one('F') { Vec::new() } else { self.arg() };
        let b = if one('T') { Vec::new() } else { self.arg() };
        self.r.push_all(if yes { &a } else { &b });
    }

    /// The next token for the parser.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Option<Token> {
        loop {
            let t = self.raw()?;
            let Tok::Cs(name) = &t.tok else {
                if matches!(t.tok, Tok::File(_)) && !self.marks {
                    continue;
                }
                return Some(t);
            };
            let name = name.clone();
            if &*name == "noexpand" {
                return self.token();
            }
            if !t.own {
                match self.macro_of(&name) {
                    Some(Meaning::Macro(m)) => {
                        let m = m.clone();
                        self.expansions += 1;
                        let body = self.fill(&m);
                        self.r.push_all(&body);
                        continue;
                    }
                    Some(Meaning::Own(o)) => {
                        let mut o = o.clone();
                        o.pos = t.pos;
                        o.own = true;
                        self.expansions += 1;
                        self.r.push(o);
                        // Falls through to the primitives below on the next round.
                        continue;
                    }
                    None => {}
                }
            }
            self.nested += 1;
            if self.nested > MAX_NESTED {
                self.stop("The document's macros are nested too deeply");
            }
            let done = self.primitive(&name, &t);
            self.nested -= 1;
            if !matches!(&*name, "global" | "long" | "protected" | "outer" | "relax") {
                self.global = false;
            }
            if !done {
                return Some(match &*name {
                    "begin" | "end" => {
                        let n = self.name_arg();
                        let n = self.r.name(&n);
                        if &*name == "begin" {
                            if let Some(e) = self.envs.get(&n).cloned() {
                                self.expansions += 1;
                                let body = self.fill(&e.begin);
                                self.r.push_all(&body);
                                self.r.push(Token::cs("begingroup"));
                                continue;
                            }
                            Token::new(Tok::Begin(n), t.pos)
                        } else {
                            if let Some(e) = self.envs.get(&n) {
                                let end = e.end.clone();
                                self.r.push(Token::cs("endgroup"));
                                self.r.push_all(&end);
                                continue;
                            }
                            Token::new(Tok::End(n), t.pos)
                        }
                    }
                    _ => t,
                });
            }
        }
    }

    /// Runs `name` when it is a definition, a conditional or another command that only changes what
    /// is read next. False leaves it to the parser.
    fn primitive(&mut self, name: &str, t: &Token) -> bool {
        match name {
            "newcommand"
            | "renewcommand"
            | "providecommand"
            | "DeclareRobustCommand"
            | "newrobustcmd"
            | "renewrobustcmd"
            | "algnewcommand"
            | "algrenewcommand"
            | "NewDocumentCommand"
            | "RenewDocumentCommand"
            | "ProvideDocumentCommand"
            | "DeclareDocumentCommand" => {
                self.star();
                let target = self.target();
                let args = self.args_for(name);
                let body = self.arg();
                let keep = |n: &str| {
                    name.to_lowercase().starts_with("provide") && (self.macros.contains_key(n) || names::known_command(n))
                };
                if let Some(n) = target.filter(|n| !keep(n)) {
                    self.define(n, Vec::new(), args, body, true);
                }
            }
            "def" | "gdef" | "edef" | "xdef" => {
                let global = std::mem::take(&mut self.global) || matches!(name, "gdef" | "xdef");
                let Some(n) = self.command() else { return true };
                let (prefix, args) = self.def_args();
                let mut body = self.arg();
                if matches!(name, "edef" | "xdef") {
                    body = self.expand_list(body);
                }
                self.define(n, prefix, args, body, global);
            }
            // The command after the name does the reading.
            "futurelet" => drop(self.command()),
            "let" => {
                let global = std::mem::take(&mut self.global);
                let Some(n) = self.command() else { return true };
                self.eat_ch('=');
                let Some(to) = self.token() else { return true };
                if self.may_define(&n, std::slice::from_ref(&to)) && !(self.in_package && matches!(to.tok, Tok::Cs(_))) {
                    let m = match &to.tok {
                        Tok::Cs(o) if !to.own => match self.macro_of(o) {
                            Some(m) => m.clone(),
                            None => Meaning::Own(to),
                        },
                        _ => Meaning::Own(to),
                    };
                    self.set(n, m, global);
                }
            }
            "global" => self.global = true,
            "relax" if self.in_if => return false,
            "long" | "protected" | "outer" | "relax" | "unexpanded" | "protect" | "expandonce" => {}
            "newenvironment"
            | "renewenvironment"
            | "NewDocumentEnvironment"
            | "RenewDocumentEnvironment"
            | "DeclareDocumentEnvironment" => {
                self.star();
                let n = self.name_arg();
                let args = self.args_for(name);
                let (begin, end) = (self.arg(), self.arg());
                self.define_env(n, args, begin, end);
            }
            "DeclareMathOperator" => {
                let limits = self.star();
                let target = self.target();
                let text = self.arg();
                if let Some(n) = target {
                    self.macros.remove(&n);
                    self.operators.insert(n.to_string(), Operator { name: n.to_string(), text, limits });
                }
            }
            "DeclarePairedDelimiter" => {
                if let Some(n) = self.target() {
                    let mut body = vec![Token::cs("left")];
                    body.extend(self.arg());
                    body.extend([Token::new(Tok::Ch('#', Cat::Param), Pos::NONE), Token::other('3'), Token::cs("right")]);
                    body.extend(self.arg());
                    self.define(n, Vec::new(), vec![Arg::Mark('*'), Arg::Opt('[', ']', Some(Vec::new())), Arg::Must], body, true);
                }
            }
            "newtheorem" | "spnewtheorem" | "newproclaim" | "newdefinition" | "newremark" | "newproof" => {
                // Each is a function and a counter, and Typst is slow with thousands of counters.
                self.count(2000);
                let star = self.star();
                let n = self.name_arg();
                let shares = self.opt().map(|t| plain(&t));
                let title = self.arg();
                let within = self.opt().map(|t| plain(&t));
                if name == "spnewtheorem" {
                    self.arg();
                    self.arg();
                }
                let star = star || name == "newproof";
                let style = if matches!(name, "newdefinition" | "newremark" | "newproof") {
                    "definition".into()
                } else {
                    self.theorem_style.clone()
                };
                if !(self.in_package && self.theorems.contains_key(&n)) {
                    self.envs.remove(&*n);
                    self.theorems.insert(n, Theorem { title, shares, within, numbered: !star, style });
                }
            }
            "lstnewenvironment" | "DefineVerbatimEnvironment" => {
                let n = self.name_arg();
                self.opt();
                self.opt();
                self.arg();
                self.arg();
                self.verbatim.insert(n);
            }
            "declaretheorem" => {
                let o = self.opt().unwrap_or_default();
                let n = self.name_arg();
                let o = self.opt().unwrap_or(o);
                let mut th = Theorem { title: Vec::new(), shares: None, within: None, numbered: true, style: "plain".into() };
                for (k, v) in key_values(&o) {
                    match k.as_str() {
                        "name" | "title" => th.title = v,
                        "sibling" | "sharenumber" | "numberlike" | "sharecounter" => th.shares = Some(plain(&v)),
                        "within" | "parent" | "numberwithin" => th.within = Some(plain(&v)),
                        "numbered" => th.numbered = plain(&v) != "no",
                        "style" => th.style = plain(&v),
                        _ => {}
                    }
                }
                if th.title.is_empty() {
                    let mut c = n.chars();
                    let first = c.next().map(|c| c.to_uppercase().to_string()).unwrap_or_default();
                    th.title = first.chars().chain(c).map(Token::other).collect();
                }
                self.theorems.insert(n, th);
            }
            // `\newfont{\bb}{msbm10}`, `\font\bb=msbm10 at 12pt`: only the alphabets matter.
            "newfont" | "font" => {
                let target = self.target();
                self.eat_ch('=');
                let file = if name == "font" { self.word() } else { self.name_arg() };
                if self.keyword(&["at", "scaled"]).is_some() {
                    self.word();
                }
                let alphabet = [("msb", "blackboard@"), ("euf", "fraktur@")].iter().find(|(f, _)| file.contains(f));
                if let Some(n) = target {
                    self.define(n, Vec::new(), Vec::new(), alphabet.map(|(_, a)| Token::cs(a)).into_iter().collect(), true);
                }
            }
            // Cut short, because every theorem has its own copy.
            "theoremstyle" => self.theorem_style = self.name_arg().chars().take(40).collect(),
            "numberwithin" | "counterwithin" | "@addtoreset" => {
                self.star();
                self.opt();
                let (a, b) = (self.name_arg(), self.name_arg());
                self.counters_within.insert(a, b);
            }
            "newif" => {
                if let Some(f) = self.command().as_deref().and_then(|n| n.strip_prefix("if")) {
                    self.flags.insert(f.to_owned(), false);
                }
            }
            "newboolean" | "provideboolean" | "newbool" | "newtoggle" | "providebool" | "providetoggle" | "togglefalse"
            | "boolfalse" => {
                let n = self.name_arg();
                self.flags.insert(n, false);
            }
            "toggletrue" | "booltrue" => {
                let n = self.name_arg();
                self.flags.insert(n, true);
            }
            "setboolean" | "setbool" => {
                let (n, v) = (self.name_arg(), self.name_arg());
                self.flags.insert(n, v == "true");
            }
            "iftoggle" | "ifbool" | "ifthenelse" | "ifstrempty" | "ifblank" | "IfNoValueTF" | "IfNoValueT" | "IfNoValueF"
            | "IfValueTF" | "IfValueT" | "IfValueF" | "IfBooleanTF" | "IfBooleanT" | "IfBooleanF" | "@ifundefined"
            | "IfFileExists" => {
                let a = self.arg();
                let yes = match name {
                    "ifthenelse" => self.ifthen_test(&a),
                    "ifstrempty" | "ifblank" => a.iter().all(Token::is_space),
                    _ if name.starts_with("IfNoValue") => a.iter().any(|t| t.is_cs("NoValue")),
                    _ if name.starts_with("IfValue") => !a.iter().any(|t| t.is_cs("NoValue")),
                    _ if name.starts_with("IfBoolean") => a.iter().any(|t| t.is_cs("BooleanTrue")),
                    "@ifundefined" => self.undefined(&plain(&a)),
                    "IfFileExists" => self.find(&plain(&a), &["tex", "sty"]).is_some(),
                    _ => self.flag(&plain(&a)),
                };
                self.pick(name, yes);
            }
            "@ifnextchar" => {
                let c = self.arg();
                let (a, b) = (self.arg(), self.arg());
                self.skip_spaces();
                let n = self.raw();
                let yes = n.is_some() && n.as_ref() == c.first();
                if let Some(n) = n {
                    self.r.push(n);
                }
                self.r.push_all(if yes { &a } else { &b });
            }
            "@ifstar" => {
                let (a, b) = (self.arg(), self.arg());
                let star = self.star();
                self.r.push_all(if star { &a } else { &b });
            }
            "makeatletter" => self.r.at_letter = true,
            "makeatother" => self.r.at_letter = false,
            "csname" => {
                let n = self.csname();
                if !n.is_empty() {
                    self.r.push(Token::new(Tok::Cs(n), t.pos));
                }
            }
            "endcsname" if !self.in_csname => {}
            "number" | "romannumeral" => {
                let Some(n) = self.known_number() else { return false };
                let text = if name == "number" { n.to_string() } else { number_text("i", usize::try_from(n).unwrap_or(0)) };
                self.r.push_all(&text.chars().map(Token::other).collect::<Vec<_>>());
            }
            "detokenize" => {
                let text = source(&self.arg());
                self.r.push_all(&text.chars().map(Token::other).collect::<Vec<_>>());
            }
            "expandafter" => {
                // In a chain, `\expandafter\a\expandafter\b\c`, each waits with one token.
                let mut firsts = Vec::new();
                while let Some(first) = self.token() {
                    firsts.push(first);
                    match self.token() {
                        Some(t) if self.is_own(&t, "expandafter") => {}
                        second => {
                            second.into_iter().for_each(|t| self.expand_once(t));
                            break;
                        }
                    }
                }
                firsts.into_iter().rev().for_each(|t| self.r.push(t));
            }
            "@for" | "@tfor" => {
                let var = self.until(&[Token::other(':'), Token::other('=')]);
                let list = self.until(&[Token::cs("do")]);
                let body = self.arg();
                let Some(var) = var.into_iter().find(|t| matches!(t.tok, Tok::Cs(_))) else { return true };
                let set = [Token::cs("@for@item"), var];
                if name == "@for" {
                    let list = self.list_once(&list);
                    self.repeat(&split(&list, |t| t.is_ch(',')), &set, &body);
                } else {
                    // Its items are tokens and groups.
                    let mut depth = 0;
                    let whole = |t: &Token| {
                        depth += t.nest();
                        depth == 0
                    };
                    let items: Vec<&[Token]> = list.split_inclusive(whole).filter(|v| !v[0].is_space()).collect();
                    self.r.push(Token::cs("@tfor@end"));
                    self.repeat(&items, &set, &body);
                }
            }
            // Not `\def`, which leaves some names their own meaning.
            "@for@item" => {
                let Some(n) = self.command() else { return true };
                let body = self.arg();
                self.set(n, Meaning::Macro(Rc::new(Macro { prefix: Vec::new(), args: Vec::new(), body })), false);
            }
            "@break@tfor" => drop(self.until(&[Token::cs("@tfor@end")])),
            "@tfor@end" => {}
            "forcsvlist" | "docsvlist" => {
                let each = if name == "docsvlist" { vec![Token::cs("do")] } else { self.arg() };
                let list = self.arg();
                let items = split(&list, |t| t.is_ch(',')).into_iter();
                let items = items.map(|v| &v[v.iter().take_while(|t| t.is_space()).count()..]).filter(|v| !v.is_empty());
                self.repeat(&items.collect::<Vec<_>>(), &each, &[]);
            }
            "input" | "include" | "subfile" | "subfileinclude" | "@input" => self.input(t),
            "import" | "subimport" => {
                self.star();
                let dir = self.name_arg();
                let f = self.name_arg();
                self.open(&format!("{}/{f}", dir.trim_end_matches('/')), t);
            }
            "endinput" => self.r.end_file(),
            "usepackage" | "RequirePackage" => {
                let given = self.opt().unwrap_or_default();
                let opts = plain(&given);
                let names = self.name_arg();
                self.opt();
                for n in names.split(',').map(str::trim).filter(|n| !n.is_empty()) {
                    self.packages.insert(n.to_owned());
                    // The other options only change looks.
                    if n == "natbib" && ["numbers", "super"].iter().any(|o| opts.contains(o)) {
                        self.packages.insert("numbers".into());
                    }
                    if n == "glossaries" && opts.split(',').any(|o| matches!(o.trim(), "smallcaps" | "smallcaps=true")) {
                        self.packages.insert("smallcaps".into());
                    }
                    let page = self.page.clone();
                    self.load(n, "sty");
                    self.page_package(n, &given, page);
                }
            }
            "else" | "or" => drop(self.skip_branch(false)),
            "fi" => {}
            "ifcase" => {
                // A negative number never gets to 0 and ends at \else.
                let mut n = self.number().max(-1);
                while n != 0 && self.skip_branch(true) {
                    n -= 1;
                }
            }
            _ if self.is_if(name) => {
                if !self.test(name) {
                    self.skip_branch(true);
                }
            }
            // `\footrue` and `\foofalse` of a `\newif\iffoo`.
            _ => {
                let v = name.ends_with("true");
                let Some(f) = name.strip_suffix(if v { "true" } else { "false" }) else { return false };
                let Some(x) = self.flags.get_mut(f) else { return false };
                *x = v;
            }
        }
        true
    }

    fn define_env(&mut self, n: String, args: Vec<Arg>, begin: Vec<Token>, end: Vec<Token>) {
        let known = names::known_environment(&n);
        if n.is_empty()
            || known
            || self.in_package
                && begin.iter().any(|t| matches!(&t.tok, Tok::Cs(n) if n.contains('@') || names::is("primitive", n)))
        {
            return;
        }
        self.theorems.remove(&n);
        let n = self.r.name(&n);
        self.envs.insert(n, Env { begin: Rc::new(Macro { prefix: Vec::new(), args, body: begin }), end });
    }

    fn input(&mut self, t: &Token) {
        // `\input name` without braces is plain TeX's form.
        let f = match self.group() {
            Some(g) => plain(&self.expand_list(g)),
            None => self.word(),
        };
        self.open(f.trim_matches('"'), t);
    }

    /// The folder of the file being read, where the files of a `subfiles` part are.
    pub fn folder(&self) -> &str {
        self.r.here().and_then(|id| self.project.path(id).rsplit_once('/')).map_or("", |(dir, _)| dir)
    }

    pub fn find(&self, name: &str, exts: &[&str]) -> Option<u16> {
        self.project.find(name, exts).or_else(|| self.project.find_in(self.folder(), name, exts))
    }

    fn open(&mut self, f: &str, t: &Token) {
        if self.r.open_files >= self.limits.files_deep {
            self.report.add("input", format!("`{f}` was not read: files are nested too deeply"), t.pos);
            return;
        }
        match self.find(f, &["tex", "ltx", "latex", "bbl", "pdf_tex", "pgf", "tikz"]) {
            // A `.bib`, which `Project::new` doesn't count.
            Some(id) if self.project.is_text(id) && self.project.bytes(id).len() > self.limits.text_bytes => {
                self.stop("The LaTeX source is too large to convert");
            }
            Some(id) if self.project.is_text(id) => {
                let mark = |start| Token::new(Tok::File(start), Pos { file: id, at: 0 });
                let whole = self.marks && self.project.typ(id).is_some();
                if whole {
                    self.r.push(mark(false));
                }
                self.r.push_file(id, self.project.text(id));
                if whole {
                    self.r.push(mark(true));
                }
            }
            _ => {
                // What a package looks for says nothing about the paper.
                if !self.in_package {
                    self.report.add("input", format!("`{f}` is not among the uploaded files"), t.pos);
                }
                let mut v = vec![Token::cs("unconverted@file"), Token::new(Tok::Ch('{', Cat::Open), Pos::NONE)];
                v.extend(f.chars().map(Token::other));
                v.push(Token::new(Tok::Ch('}', Cat::Close), Pos::NONE));
                self.r.push_all(&v);
            }
        }
    }

    /// Reads the plain definitions and the page's sizes of a package or class that came with the project.
    pub fn load(&mut self, n: &str, ext: &str) {
        let Some(id) = self.project.find(n, &[ext]) else { return };
        if !self.project.is_text(id) || !self.loaded.insert(format!("{n}.{ext}")) || self.loaded.len() > 50 {
            return;
        }
        let (at, was) = (self.r.at_letter, self.in_package);
        self.r.at_letter = true;
        self.in_package = true;
        self.r.push(Token::new(Tok::Stop, Pos::NONE));
        self.r.push_file(id, self.project.text(id));
        let (mut ifs, unsure) = (0_u32, self.page.unsure);
        while let Some(t) = self.raw() {
            match &t.tok {
                Tok::Stop => break,
                Tok::Cs(n) => {
                    let n = n.clone();
                    self.page.unsure = unsure || ifs > 0;
                    match &*n {
                        "fi" => ifs = ifs.saturating_sub(1),
                        "DeclareOption" => {
                            if !self.star() {
                                self.arg();
                            }
                            self.arg();
                        }
                        // `\ifthenelse{` and the like have no `\fi`.
                        _ if n.starts_with("if") => match self.next_if(|t| t.nest() > 0) {
                            Some(t) => self.r.push(t),
                            None => ifs += 1,
                        },
                        _ if names::is("definition", &n) => drop(self.primitive(&n, &t)),
                        _ => drop(self.set_page(&n)),
                    }
                }
                _ => {}
            }
        }
        self.page.unsure = unsure;
        self.r.at_letter = at;
        self.in_package = was;
    }
}

/// `key=value, key` as pairs.
pub fn key_values(tokens: &[Token]) -> Vec<(String, Vec<Token>)> {
    split(tokens, |t| t.is_ch(','))
        .into_iter()
        .map(|kv| {
            let key = split(kv, |t| t.is_ch('='))[0];
            (plain(key), unbraced(kv.get(key.len() + 1..).unwrap_or_default()).to_vec())
        })
        .filter(|(k, _)| !k.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What the parser is given for a document that is only `tex`, or the limit it ran into.
    fn expanded(tex: &str, more: &[(&str, &str)]) -> Result<String, &'static str> {
        let mut files = vec![("main.tex".to_owned(), tex.as_bytes().to_vec())];
        files.extend(more.iter().map(|(p, s)| ((*p).to_owned(), s.as_bytes().to_vec())));
        let project = Project::new(files, Limits::default().text_bytes).unwrap();
        let mut x = Expander::new(&project, Limits::default(), Instant::now());
        x.r.push_file(0, project.text(0));
        let all: Vec<Token> = std::iter::from_fn(|| x.next()).collect();
        x.over.map_or(Ok(source(&all).trim().to_owned()), Err)
    }

    #[test]
    fn macros_and_conditionals() {
        for (tex, want) in [
            ("\\newcommand{\\a}[2][x]{#2#1}\\a{b}\\a[c]{d}", "bxdc"),
            ("\\def\\a#1.{<#1>}\\a bc.d", "<bc>d"),
            ("\\def\\a#1{\\def\\b##1{#1##1}}\\a{x}\\b{y}", "xy"),
            ("\\NewDocumentCommand{\\a}{t+ D<>{z} m}{#2#3\\IfBooleanT{#1}{!}}\\a+<x>{y}\\a{y}", "xy!zy"),
            ("\\def\\f#1{\\if\\relax\\detokenize{#1}\\relax none\\else some\\fi}\\f{}, \\f{q}", "none, some"),
            ("\\ifcase-9223372036854775808 a\\or b\\else c\\fi", "c"),
            ("\\edef\\a{\\noexpand\\def\\noexpand\\b{c}}\\a\\b", "c"),
            ("{\\def\\a{in}\\a}\\def\\a{out}\\a", "{in}out"),
            ("\\def\\a{1}\\let\\b\\a\\def\\a{2}\\b\\a", "12"),
            ("\\newif\\ifdone\\donetrue\\ifdone yes\\else no\\fi", "yes"),
            ("\\ifnum 3>2 a\\else b\\fi\\iffalse c\\iftrue d\\fi\\fi e", "ae"),
            ("\\expandafter\\def\\csname a b\\endcsname{c}\\csname a b\\endcsname", "c"),
            ("\\NewDocumentCommand{\\a}{s m o}{\\IfBooleanTF{#1}{star}{plain}#2}\\a*{x}\\a{y}", "starxplainy"),
            ("\\def\\f#1{\\if\\relax#1\\relax none\\else some\\fi}\\f{}, \\f{q}", "none, some"),
            ("\\def\\a{}\\ifx\\a\\empty yes\\else no\\fi", "yes"),
            ("\\def\\a{1}\\edef\\b{\\a}\\edef\\a{\\a2}\\def\\c{\\a\\b}\\c", "121"),
            ("\\let\\binom\\dbinom\\binom", "\\binom"),
            ("\\def\\a#1{\\ifcase#1 zero\\or one\\or two\\else more\\fi}\\a0\\a1\\a2\\a3", "zeroonetwomore"),
            ("\\def\\f#1{<#1>}\\iftrue\\expandafter\\f\\else\\fi{x}", "<x>"),
            ("\\ifdim 0pt=0pt yes\\fi", "yes"),
            ("\\NewDocumentCommand{\\a}{>{\\TrimSpaces}m d<> m}{#1#3\\IfValueT{#2}{!}}\\a{x}{y}", "xy"),
            ("\\newcommand{\\a}{1}\\ProvideDocumentCommand{\\a}{}{2}\\a", "1"),
            ("a% comment\nb\n\nc", "ab\n\nc"),
            ("\\def\\f#1{<#1>}\\def\\x{q}\\expandafter\\expandafter\\csname f\\endcsname\\expandafter{\\x}", "<q>"),
            ("\\def\\go#1{\\ifx\\go#1\\else<#1>\\expandafter\\go\\fi}\\go a{bc}d\\go.", "<a><bc><d>."),
            ("\\makeatletter\\def\\l{a, b,,{c,d}}\\@for \\x := \\l\\do{<\\x>}.", "<a>< b><><c,d>."),
            ("\\makeatletter\\@for\\x:=\\do{<\\x>}\\@for\\x:=\\empty\\do{<\\x>}.", "."),
            ("\\makeatletter\\@for\\x:=a,b\\do{\\@tfor\\y:=1 {23}\\do{\\x\\y,}}", "a1,a23,b1,b23,"),
            ("\\def\\f#1#2{<#1#2>}\\forcsvlist{\\f x}{a, b,,c}\\def\\do#1{(#1)}\\docsvlist{a, {b,c}}", "<xa><xb><xc>(a)(b,c)"),
            ("\\let\\ea\\expandafter\\def\\f#1{<#1>}\\def\\x{abc}\\ea\\f\\ea{\\x}\\ea\\ea\\ea\\f\\ea\\ea\\ea{\\x}", "<abc><abc>"),
            ("\\makeatletter\\@for\\label:=a,b\\do{(\\label)}", "(a)(b)"),
            ("\\makeatletter\\@tfor\\x:=abc\\do{\\if b\\x\\@break@tfor\\fi(\\x)}.", "(a)."),
        ] {
            assert_eq!(expanded(tex, &[]).as_deref(), Ok(want), "{tex}");
        }
    }

    #[test]
    fn files() {
        let more = [("sec/one.tex", "one\\input{sec/two}"), ("sec/two.tex", "two")];
        assert_eq!(expanded("\\input{sec/one}", &more).as_deref(), Ok("onetwo"));
        // A file that reads itself is read a fixed number of times.
        assert!(expanded("x\\input{main}", &[]).unwrap().matches('x').count() < 100);
        assert!(!expanded("\\input{/etc/passwd}\\input{../../etc/passwd}", &[]).unwrap().contains("root"));
    }

    #[test]
    fn groups() {
        let project = Project::new(Vec::new(), 0).unwrap();
        for (inside, after) in [
            ("\\def\\a{1}", "0"),
            ("\\global\\def\\a{1}", "1"),
            ("\\def\\a{1}\\gdef\\a{2}", "2"),
            ("\\gdef\\a{1}\\def\\a{2}", "1"),
            ("\\global\\makeatother\\def\\a{1}", "0"),
        ] {
            let mut x = Expander::new(&project, Limits::default(), Instant::now());
            x.r.push_file(0, "\\def\\a{0}".into());
            assert!(x.next().is_none());
            x.open_group();
            x.r.push_file(0, inside.into());
            assert!(x.next().is_none());
            x.close_group();
            x.r.push_file(0, "\\a".into());
            assert_eq!(x.next().map(|t| t.tok), Some(Tok::Ch(after.chars().next().unwrap(), Cat::Other)), "{inside}");
        }
    }

    #[test]
    fn runaway_macros_stop() {
        for tex in
            ["\\def\\a{\\a}\\a", "\\def\\a{x\\a\\a}\\a", "\\def\\a#1{\\a{#1#1}}\\a{x}", "\\edef\\a{\\a\\a}\\def\\b{\\b\\a}\\b"]
        {
            assert!(expanded(tex, &[]).is_err(), "{tex}");
        }
        for open in ["\\ifnum", "\\csname ", "\\if", "\\ifcase", "\\ifdim"] {
            let most = Limits::default().text_bytes / open.len();
            assert!(expanded(&open.repeat(most), &[]).is_err(), "{open}");
        }
        assert!(expanded("\\def\\a{\\ifnum\\a}\\a", &[]).is_err());
        // Loops: over a huge list, and over one that they grow.
        let huge = format!("\\makeatletter\\@for\\x:={}\\do{{\\x\\x}}", "a,".repeat(600_000));
        let grows = "\\makeatletter\\def\\l{a,b}\\def\\go{\\@for\\x:=\\l\\do{\\edef\\l{\\l,\\l}\\go}}\\go";
        assert_eq!((expanded(&huge, &[]), expanded(grows, &[])), (Err(ENDLESS), Err(ENDLESS)));
        // A long chain ends, and without a call for each link.
        assert!(expanded(&"\\expandafter\\a".repeat(250_000), &[]).is_ok());
        // Bodies and arguments that multiply.
        assert!(expanded(&format!("\\def\\a#1{{{}}}\\a{{{}}}", "#1".repeat(20_000), "x".repeat(20_000)), &[]).is_err());
        let names = format!("\\def\\a#1{{\\detokenize{{{}}}}}\\a{{\\{}}}", "#1".repeat(20_000), "x".repeat(1 << 20));
        assert!(expanded(&names, &[]).is_err());
    }
}
