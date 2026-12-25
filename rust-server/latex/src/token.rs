//! TeX tokens and the reader that makes them from the project's files, one at a time.
//!
//! Tokens are made on demand, so `verbatim` can still read a file's raw characters. Everything the
//! author's macros expand to is pushed back onto the same stack the files are on.

use std::collections::HashMap;
use std::rc::Rc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cat {
    Open,
    Close,
    Math,
    Align,
    Param,
    Sup,
    Sub,
    Space,
    Letter,
    Other,
    Tie,
}

pub const MAX_NAME: usize = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Tok {
    /// A control sequence, without the backslash. A blank line is `par`.
    Cs(Rc<str>),
    Ch(char, Cat),
    /// `\begin{name}` and `\end{name}`, made by the expander.
    Begin(Rc<str>),
    End(Rc<str>),
    /// Where the text of an `\input` starts (true) and ends; `pos` says which file.
    File(bool),
    /// The end of a list of tokens that is parsed on its own.
    Stop,
}

/// Where a token was read: a file number and a byte offset.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Pos {
    pub file: u16,
    pub at: u32,
}

impl Pos {
    pub const NONE: Pos = Pos { file: u16::MAX, at: 0 };
}

#[derive(Debug, Clone)]
pub struct Token {
    pub tok: Tok,
    pub pos: Pos,
    /// Stands for LaTeX's own command even when the author has redefined the name (`\let`).
    pub own: bool,
}

impl Token {
    pub fn new(tok: Tok, pos: Pos) -> Token {
        Token { tok, pos, own: false }
    }
    pub fn cs(name: &str) -> Token {
        Token::new(Tok::Cs(name.into()), Pos::NONE)
    }
    pub fn other(c: char) -> Token {
        Token::new(Tok::Ch(c, if c.is_ascii_alphabetic() { Cat::Letter } else { Cat::Other }), Pos::NONE)
    }
    pub fn is_ch(&self, c: char) -> bool {
        matches!(self.tok, Tok::Ch(x, k) if x == c && k != Cat::Open && k != Cat::Close)
    }
    pub fn cat(&self) -> Option<Cat> {
        match self.tok {
            Tok::Ch(_, k) => Some(k),
            _ => None,
        }
    }
    /// What this token does to the depth of braces: 1, -1 or 0.
    pub fn nest(&self) -> i32 {
        match self.cat() {
            Some(Cat::Open) => 1,
            Some(Cat::Close) => -1,
            _ => 0,
        }
    }
    pub fn is_space(&self) -> bool {
        self.cat() == Some(Cat::Space)
    }
    pub fn is_cs(&self, name: &str) -> bool {
        matches!(&self.tok, Tok::Cs(n) if &**n == name)
    }
}

/// `v` without the spaces around it, and without its braces when it is one group.
pub fn unbraced(v: &[Token]) -> &[Token] {
    let space = |t: &&Token| t.is_space();
    let v = &v[v.iter().take_while(space).count()..];
    let v = &v[..v.len() - v.iter().rev().take_while(space).count()];
    let mut depth = 0;
    let first = v.iter().position(|t| {
        depth += t.nest();
        depth == 0
    });
    if v.len() > 1 && v[0].nest() == 1 && first == Some(v.len() - 1) {
        &v[1..v.len() - 1]
    } else {
        v
    }
}

/// `tokens` cut at the ones outside braces for which `at` holds.
pub fn split(tokens: &[Token], at: impl Fn(&Token) -> bool) -> Vec<&[Token]> {
    let mut depth = 0;
    let cut = |t: &Token| {
        depth += t.nest();
        depth == 0 && at(t)
    };
    tokens.split(cut).collect()
}

/// The tokens as LaTeX source.
pub fn source(tokens: &[Token]) -> String {
    let mut s = String::new();
    for (i, t) in tokens.iter().enumerate() {
        match &t.tok {
            Tok::Cs(n) if &**n == "par" => s.push_str("\n\n"),
            Tok::Cs(n) => {
                s.push('\\');
                s.push_str(n);
                let word = n.ends_with(|c: char| c.is_ascii_alphabetic());
                let next_letter = matches!(tokens.get(i + 1).map(|t| &t.tok), Some(Tok::Ch(c, _)) if c.is_ascii_alphabetic());
                if word && next_letter {
                    s.push(' ');
                }
            }
            Tok::Ch(c, _) => s.push(*c),
            Tok::Begin(n) => s.push_str(&format!("\\begin{{{n}}}")),
            Tok::End(n) => s.push_str(&format!("\\end{{{n}}}")),
            Tok::Stop | Tok::File(_) => {}
        }
    }
    s
}

/// The tokens' characters, for names and numbers: commands are left out.
pub fn plain(tokens: &[Token]) -> String {
    let mut s = String::new();
    for t in tokens {
        if let Tok::Ch(c, k) = t.tok {
            match k {
                Cat::Open | Cat::Close => {}
                Cat::Space => s.push(' '),
                _ => s.push(c),
            }
        } else if let Tok::Cs(n) = &t.tok {
            if n.len() == 1 && !n.starts_with(|c: char| c.is_ascii_alphabetic()) {
                s.push_str(n);
            }
        }
    }
    s.trim().to_owned()
}

#[derive(Clone)]
enum Src {
    File {
        id: u16,
        text: Rc<str>,
        at: usize,
        line_start: bool,
    },
    /// Tokens still to be read, last one first.
    Toks(Vec<Token>),
}

/// A stack of files and token lists.
#[derive(Clone, Default)]
pub struct Reader {
    stack: Vec<Src>,
    names: HashMap<String, Rc<str>>,
    /// `@` counts as a letter (`\makeatletter`).
    pub at_letter: bool,
    /// Tokens read so far; the limits are in terms of this.
    pub read: u64,
    /// Tokens waiting in token lists.
    pub waiting: usize,
    pub open_files: usize,
    /// Every file opened so far.
    pub opened: std::collections::HashSet<u16>,
}

impl Reader {
    /// The name of a command or an environment. It is cut at a length no real one has: a list of
    /// tokens is bounded by its count, so each must stay small as text too.
    pub fn name(&mut self, s: &str) -> Rc<str> {
        let s = s.char_indices().nth(MAX_NAME).map_or(s, |(end, _)| &s[..end]);
        if let Some(n) = self.names.get(s) {
            return n.clone();
        }
        let n: Rc<str> = s.into();
        self.names.insert(s.to_owned(), n.clone());
        n
    }

    pub fn push_file(&mut self, id: u16, text: Rc<str>) {
        self.open_files += 1;
        if id != Pos::NONE.file {
            self.opened.insert(id);
        }
        self.stack.push(Src::File { id, text, at: 0, line_start: true });
    }

    /// The file being read.
    pub fn here(&self) -> Option<u16> {
        let file = |s: &Src| if let Src::File { id, .. } = s { Some(*id) } else { None };
        self.stack.iter().rev().find_map(file).filter(|id| *id != Pos::NONE.file)
    }

    /// Drops every file and token still waiting.
    pub fn clear(&mut self) {
        self.stack.clear();
        self.waiting = 0;
        self.open_files = 0;
    }

    /// Ends the file being read.
    pub fn end_file(&mut self) {
        if let Some(i) = self.stack.iter().rposition(|s| matches!(s, Src::File { .. })) {
            for s in self.stack.drain(i..) {
                match s {
                    Src::Toks(v) => self.waiting -= v.len(),
                    Src::File { .. } => self.open_files -= 1,
                }
            }
        }
    }

    pub fn push(&mut self, t: Token) {
        self.waiting += 1;
        if let Some(Src::Toks(v)) = self.stack.last_mut() {
            v.push(t);
        } else {
            self.stack.push(Src::Toks(vec![t]));
        }
    }

    pub fn push_all(&mut self, ts: &[Token]) {
        if ts.is_empty() {
            return;
        }
        self.waiting += ts.len();
        if !matches!(self.stack.last(), Some(Src::Toks(_))) {
            self.stack.push(Src::Toks(Vec::with_capacity(ts.len())));
        }
        if let Some(Src::Toks(v)) = self.stack.last_mut() {
            v.extend(ts.iter().rev().cloned());
        }
    }

    /// The next token as written, with no expansion.
    pub fn raw(&mut self) -> Option<Token> {
        loop {
            match self.stack.last_mut()? {
                Src::Toks(v) => match v.pop() {
                    Some(t) => {
                        self.waiting -= 1;
                        self.read += 1;
                        return Some(t);
                    }
                    None => {
                        self.stack.pop();
                    }
                },
                Src::File { id, text, at, line_start } => {
                    let start = *at;
                    match lex(text, at, line_start, self.at_letter) {
                        Some(l) => {
                            self.read += 1;
                            let pos = Pos { file: *id, at: start as u32 };
                            let tok = match l {
                                Lexed::Ch(c, k) => Tok::Ch(c, k),
                                Lexed::Cs(a, b) => {
                                    let text = text.clone();
                                    Tok::Cs(self.name(&text[a..b]))
                                }
                                Lexed::Space => Tok::Cs(self.name(" ")),
                                Lexed::Par => Tok::Cs(self.name("par")),
                            };
                            return Some(Token::new(tok, pos));
                        }
                        None => {
                            self.stack.pop();
                            self.open_files -= 1;
                        }
                    }
                }
            }
        }
    }

    /// The innermost file being read.
    pub fn current(&self) -> Option<u16> {
        self.stack.iter().rev().find_map(|s| if let Src::File { id, .. } = s { Some(*id) } else { None })
    }

    /// The file being read, when the next token comes straight from it.
    fn file(&mut self) -> Option<&mut Src> {
        while matches!(self.stack.last(), Some(Src::Toks(v)) if v.is_empty()) {
            self.stack.pop();
        }
        // One character that was looked at and put back is read again.
        if let [.., Src::File { id, at, .. }, Src::Toks(v)] = &mut self.stack[..] {
            if let [Token { tok: Tok::Ch(c, _), pos, .. }] = v[..] {
                if pos.file == *id && pos.at as usize + c.len_utf8() == *at {
                    *at = pos.at as usize;
                    self.stack.pop();
                    self.waiting -= 1;
                }
            }
        }
        self.stack.last_mut()
    }

    /// Whether `c` comes next on this line.
    pub fn comes(&mut self, c: char) -> bool {
        match self.file() {
            Some(Src::File { text, at, .. }) => text[*at..].trim_start_matches(' ').starts_with(c),
            _ => true,
        }
    }

    /// The raw text of the file being read up to `end`, which is consumed too. None when the next
    /// token doesn't come straight from a file, or `end` isn't in it.
    pub fn raw_until(&mut self, end: &str) -> Option<String> {
        let Some(Src::File { text, at, line_start, .. }) = self.file() else { return None };
        let n = text[*at..].find(end)?;
        let body = text[*at..*at + n].to_owned();
        *at += n + end.len();
        *line_start = false;
        Some(body)
    }

    /// A group's raw text, when it comes straight from a file.
    pub fn raw_braced(&mut self) -> Option<String> {
        let Some(Src::File { text, at, line_start, .. }) = self.file() else { return None };
        let rest = &text[*at..];
        let body = rest.trim_start_matches([' ', '\n']).strip_prefix('{')?;
        let mut depth = 0;
        let mut skip = false;
        for (i, c) in body.char_indices() {
            match c {
                _ if skip => skip = false,
                '\\' => skip = true,
                '{' => depth += 1,
                '}' if depth == 0 => {
                    let s = body[..i].to_owned();
                    *at = text.len() - body.len() + i + 1;
                    *line_start = false;
                    return Some(s);
                }
                '}' => depth -= 1,
                _ => {}
            }
        }
        None
    }

    /// One raw character (the delimiter of `\verb`).
    pub fn raw_char(&mut self) -> Option<char> {
        let Some(Src::File { text, at, .. }) = self.file() else { return None };
        let c = text[*at..].chars().next()?;
        *at += c.len_utf8();
        Some(c)
    }
}

enum Lexed {
    Ch(char, Cat),
    Cs(usize, usize),
    Space,
    Par,
}

fn skip_blanks(b: &[u8], at: &mut usize) {
    while matches!(b.get(*at), Some(b' ' | b'\t')) {
        *at += 1;
    }
}

fn lex(text: &str, at: &mut usize, line_start: &mut bool, at_letter: bool) -> Option<Lexed> {
    let b = text.as_bytes();
    loop {
        if *line_start {
            skip_blanks(b, at);
            if b.get(*at) == Some(&b'\n') {
                while matches!(b.get(*at), Some(b' ' | b'\t' | b'\n')) {
                    *at += 1;
                }
                return Some(Lexed::Par);
            }
            *line_start = false;
        }
        let c = text[*at..].chars().next()?;
        match c {
            '\n' => {
                *at += 1;
                *line_start = true;
                let mark = *at;
                skip_blanks(b, at);
                if b.get(*at) == Some(&b'\n') {
                    continue; // a blank line: the branch above makes the paragraph break
                }
                *at = mark;
                return Some(Lexed::Ch('\n', Cat::Space));
            }
            ' ' | '\t' => {
                skip_blanks(b, at);
                if matches!(b.get(*at), Some(b'\n')) {
                    continue;
                }
                return Some(Lexed::Ch(' ', Cat::Space));
            }
            '%' => {
                while !matches!(b.get(*at), None | Some(b'\n')) {
                    *at += 1;
                }
                if *at < b.len() {
                    *at += 1;
                }
                *line_start = true;
            }
            '\\' => {
                *at += 1;
                let from = *at;
                let letter = |c: u8| c.is_ascii_alphabetic() || (at_letter && c == b'@');
                while b.get(*at).is_some_and(|&c| letter(c)) {
                    *at += 1;
                }
                if *at == from {
                    let Some(c) = text[from..].chars().next() else { return Some(Lexed::Space) };
                    if c == '\n' {
                        // The newline is left for the next call, so a blank line still ends a paragraph.
                        return Some(Lexed::Space);
                    }
                    *at += c.len_utf8();
                    if c == ' ' || c == '\t' {
                        return Some(Lexed::Space);
                    }
                    return Some(Lexed::Cs(from, *at));
                }
                let end = *at;
                skip_blanks(b, at);
                if b.get(*at) == Some(&b'\n') {
                    // One line end after a command is skipped; a blank line is not.
                    *at += 1;
                    *line_start = true;
                }
                return Some(Lexed::Cs(from, end));
            }
            _ => {
                *at += c.len_utf8();
                let k = match c {
                    '{' => Cat::Open,
                    '}' => Cat::Close,
                    '$' => Cat::Math,
                    '&' => Cat::Align,
                    '#' => Cat::Param,
                    '^' => Cat::Sup,
                    '_' => Cat::Sub,
                    '~' => Cat::Tie,
                    '\u{a0}' => return Some(Lexed::Ch('~', Cat::Tie)),
                    c if c.is_alphabetic() => Cat::Letter,
                    _ => Cat::Other,
                };
                return Some(Lexed::Ch(c, k));
            }
        }
    }
}
