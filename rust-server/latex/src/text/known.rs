//! Tables of LaTeX's commands, colours, lengths and accents.

use super::*;

/// A color Typst knows by the same name.
pub fn color(name: &str) -> Option<String> {
    let n = name.split('!').next().unwrap_or("").trim().to_ascii_lowercase();
    let c = match n.as_str() {
        "red" | "blue" | "green" | "black" | "white" | "gray" | "orange" | "purple" | "yellow" | "teal" | "olive" | "lime"
        | "navy" | "maroon" | "silver" | "aqua" => n.as_str(),
        "grey" | "darkgray" | "darkgrey" => "gray",
        "lightgray" | "lightgrey" => "silver",
        "magenta" => "fuchsia",
        "cyan" => "aqua",
        "violet" => "purple",
        "brown" => "maroon",
        "darkblue" | "navyblue" | "midnightblue" => "navy",
        "darkgreen" | "forestgreen" => "olive",
        "darkred" => "maroon",
        _ => return None,
    };
    // `gray!20` is a light tint.
    match name.split('!').nth(1).and_then(|p| p.trim().parse::<u32>().ok()) {
        Some(p) if p < 100 && name.matches('!').count() == 1 => Some(format!("{c}.lighten({}%)", 100 - p)),
        _ if c == "black" => None,
        _ => Some(c.to_owned()),
    }
}

pub(super) fn number(s: &str) -> Option<(f64, &str)> {
    let s = s.trim();
    let n = s.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+')).unwrap_or(s.len());
    let v = if n == 0 { 1.0 } else { s[..n].parse::<f64>().ok()? };
    (v.is_finite() && v.abs() < 10_000.0).then(|| (v, s[n..].trim()))
}

pub(super) fn show(v: f64) -> String {
    let s = format!("{v:.3}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" || s.is_empty() {
        "0".into()
    } else {
        s.to_owned()
    }
}

/// A TeX length in Typst: `2cm`, `1.5em`.
pub fn length(s: &str) -> Option<String> {
    let (v, unit) = number(s)?;
    let unit = unit.trim_start_matches("true").trim();
    let (v, unit) = match unit.get(..2)? {
        "cm" => (v, "cm"),
        "mm" => (v, "mm"),
        "in" => (v, "in"),
        "pt" | "bp" => (v, "pt"),
        "em" => (v, "em"),
        "ex" => (v * 0.45, "em"),
        "pc" => (v * 12.0, "pt"),
        "mu" => (v / 18.0, "em"),
        _ => return None,
    };
    Some(format!("{}{unit}", show(v)))
}

/// A length that may be a share of the text width: `0.5\textwidth` is `50%`.
pub fn length_of(t: &[Token]) -> Option<String> {
    for x in t {
        if let Tok::Cs(n) = &x.tok {
            if matches!(&**n, "textwidth" | "linewidth" | "columnwidth" | "hsize" | "paperwidth") {
                let (v, _) = number(&plain(t))?;
                return (v > 0.0).then(|| format!("{}%", show((v * 100.0).min(100.0))));
            }
            return None;
        }
    }
    length(&plain(t)).filter(|l| !l.starts_with('-') && !l.starts_with("0c") && !l.starts_with("0p"))
}

pub(super) const ACCENTS: &[(char, &str, &str)] = &[
    ('`', "AEIOUaeiouNnWwYy", "ÀÈÌÒÙàèìòùǸǹẀẁỲỳ"),
    ('\'', "AEIOUYaeiouyCcLlNnRrSsZzGg", "ÁÉÍÓÚÝáéíóúýĆćĹĺŃńŔŕŚśŹźǴǵ"),
    ('^', "AEIOUaeiouCcGgHhJjSsWwYy", "ÂÊÎÔÛâêîôûĈĉĜĝĤĥĴĵŜŝŴŵŶŷ"),
    ('"', "AEIOUaeiouyY", "ÄËÏÖÜäëïöüÿŸ"),
    ('~', "ANOanoIiUu", "ÃÑÕãñõĨĩŨũ"),
    ('=', "AEIOUaeiou", "ĀĒĪŌŪāēīōū"),
    ('.', "CcEeGgIZzAaOo", "ĊċĖėĠġİŻżȦȧȮȯ"),
    ('u', "AaEeGgIiOoUu", "ĂăĔĕĞğĬĭŎŏŬŭ"),
    ('v', "CcDdEeNnRrSsTtZzGgAaIiOoUu", "ČčĎďĚěŇňŘřŠšŤťŽžǦǧǍǎǏǐǑǒǓǔ"),
    ('H', "OoUu", "ŐőŰű"),
    ('c', "CcSsTtGgKkLlNnRr", "ÇçŞşŢţĢģĶķĻļŅņŖŗ"),
    ('k', "AaEeIiUu", "ĄąĘęĮįŲų"),
    ('r', "AaUu", "ÅåŮů"),
    ('d', "AaEeIiOoUuSsTtDdHh", "ẠạẸẹỊịỌọỤụṢṣṬṭḌḍḤḥ"),
    ('b', "", ""),
    ('t', "", ""),
];

pub fn accent(mark: char, letter: &str) -> String {
    let mut c = letter.chars();
    let Some(first) = c.next() else {
        return match mark {
            '^' | '~' => mark.to_string(),
            _ => String::new(),
        };
    };
    let rest: String = c.collect();
    let first = match first {
        'ı' => 'i',
        'ȷ' => 'j',
        f => f,
    };
    if let Some((_, from, to)) = ACCENTS.iter().find(|a| a.0 == mark) {
        if let Some(i) = from.chars().position(|c| c == first) {
            return to.chars().nth(i).into_iter().chain(rest.chars()).collect();
        }
    }
    let combining = match mark {
        '`' => '\u{300}',
        '\'' => '\u{301}',
        '^' => '\u{302}',
        '"' => '\u{308}',
        '~' => '\u{303}',
        '=' => '\u{304}',
        '.' => '\u{307}',
        'u' => '\u{306}',
        'v' => '\u{30c}',
        'H' => '\u{30b}',
        'c' => '\u{327}',
        'k' => '\u{328}',
        'r' => '\u{30a}',
        'd' => '\u{323}',
        'b' => '\u{331}',
        _ => return format!("{first}{rest}"),
    };
    format!("{first}{combining}{rest}")
}

/// The number `n` in a Typst pattern with one counter.
pub fn number_text(pattern: &str, n: usize) -> String {
    let roman = |mut n: usize| {
        let mut s = String::new();
        for (v, r) in [
            (1000, "m"),
            (900, "cm"),
            (500, "d"),
            (400, "cd"),
            (100, "c"),
            (90, "xc"),
            (50, "l"),
            (40, "xl"),
            (10, "x"),
            (9, "ix"),
            (5, "v"),
            (4, "iv"),
            (1, "i"),
        ] {
            while n >= v && s.len() < 40 {
                s.push_str(r);
                n -= v;
            }
        }
        s
    };
    let letter = |n: usize| ((b'a' + ((n.max(1) - 1) % 26) as u8) as char).to_string();
    pattern
        .chars()
        .map(|c| match c {
            '1' => n.to_string(),
            'a' => letter(n),
            'A' => letter(n).to_uppercase(),
            'i' => roman(n),
            'I' => roman(n).to_uppercase(),
            c => c.to_string(),
        })
        .collect()
}

/// Formulas in a listing (`mathescape`) as plain characters, for code can't hold a formula.
pub(super) fn listing_math(text: &str) -> String {
    let mut out = String::new();
    for (i, part) in text.split('$').enumerate() {
        if i % 2 == 0 || part.contains('\n') {
            out.push_str(part);
            continue;
        }
        let mut rest = part;
        while let Some(c) = rest.chars().next() {
            rest = &rest[c.len_utf8()..];
            if c == '\\' {
                let n = rest
                    .find(|c: char| !c.is_ascii_alphabetic())
                    .unwrap_or(rest.len())
                    .max(usize::from(rest.starts_with(|c: char| c.is_ascii())));
                let (name, tail) = rest.split_at(n);
                let sign = match name {
                    "ldots" | "dots" | "cdots" => "…",
                    "leq" | "le" => "≤",
                    "geq" | "ge" => "≥",
                    "neq" | "ne" => "≠",
                    "to" | "rightarrow" => "→",
                    "leftarrow" | "gets" => "←",
                    "Rightarrow" => "⇒",
                    "in" => "∈",
                    "land" | "wedge" => "∧",
                    "lor" | "vee" => "∨",
                    "neg" | "lnot" => "¬",
                    "times" => "×",
                    "cdot" => "·",
                    "alpha" => "α",
                    "beta" => "β",
                    "gamma" => "γ",
                    "delta" => "δ",
                    "epsilon" | "varepsilon" => "ε",
                    "lambda" => "λ",
                    "sigma" => "σ",
                    "tau" => "τ",
                    "pi" => "π",
                    "mathit" | "mathrm" | "mathsf" | "mathtt" | "mathbf" | "text" | "textit" | "," | ";" => "",
                    name => name,
                };
                out.push_str(sign);
                rest = tail;
            } else if !matches!(c, '{' | '}') {
                out.push(c);
            }
        }
    }
    out
}

/// Why Typst can't show this file, if it can't, and how many pages it has if it is a PDF that says so.
pub(super) fn look_at_image(path: &str, b: &[u8]) -> (Option<String>, Option<usize>) {
    (image_problem(path, b), pdf_pages(b))
}

/// The largest count in the page tree. None when that is inside a compressed part.
fn pdf_pages(mut b: &[u8]) -> Option<usize> {
    let find = |b: &[u8], s: &[u8]| b.windows(s.len()).position(|w| w == s);
    let mut most = None;
    while let Some(end) = find(b, b"endobj") {
        let object = &b[..end];
        b = &b[end + 6..];
        // Outlines have counts too.
        if let (Some(_), Some(i)) = (find(object, b"/Pages"), find(object, b"/Count")) {
            let digits = object[i + 6..].iter().skip_while(|c| **c == b' ').take_while(|c| c.is_ascii_digit()).take(6);
            most = most.max(digits.map(|c| *c as char).collect::<String>().parse::<usize>().ok());
        }
    }
    most.filter(|n| *n > 0)
}

/// Why Typst can't show this file, if it can't.
fn image_problem(path: &str, b: &[u8]) -> Option<String> {
    let e = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let head = &b[..b.len().min(1024)];
    let has = |p: &[u8]| head.windows(p.len()).any(|w| w == p);
    let ok = match e.as_str() {
        "pdf" => {
            if b.windows(8).any(|w| w == b"/Encrypt") {
                return Some("the PDF is encrypted".into());
            }
            has(b"%PDF-") && b.windows(5).rev().take(4096).any(|w| w == b"%%EOF")
        }
        "png" => b.starts_with(b"\x89PNG\r\n\x1a\n") && b.windows(4).rev().take(64).any(|w| w == b"IEND"),
        "jpg" | "jpeg" => b.starts_with(&[0xFF, 0xD8, 0xFF]) && b.windows(2).rev().take(4096).any(|w| w == [0xFF, 0xD9]),
        "gif" => b.starts_with(b"GIF8"),
        "webp" => b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP"),
        "svg" => {
            // A picture inside the picture that is a file of its own.
            let s = String::from_utf8_lossy(b);
            if s.split("<image")
                .skip(1)
                .any(|i| i.split_once("href=").is_some_and(|(_, u)| !u.trim_start_matches(['"', '\'']).starts_with("data:")))
            {
                return Some("it shows an image from another file".into());
            }
            s.contains("<svg")
        }
        _ => return Some(format!("Typst has no support for .{e} files; convert it to PDF or PNG")),
    };
    (!ok).then(|| format!("it is not a valid .{e} file"))
}
