//! Line-ending styles of files on disk (N9, D-901, D-902; translated from
//! apps/server/src/lib/line-endings.ts @ d9c8aed). The app's text uses "\n"; a file keeps its own style.

use std::borrow::Cow;

/// A file's line-ending style (`Eol` in line-endings.ts).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Eol {
    Lf,
    Crlf,
}

/// line-endings.ts `detectEol`: `Crlf` when `text` has at least one "\r\n" and no fewer "\r\n"
/// than "\n" not preceded by "\r"; otherwise `Lf`. A lone "\r" is not counted.
pub fn detect_eol(text: &str) -> Eol {
    let (mut crlf, mut lf) = (0usize, 0usize);
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' {
            if i > 0 && bytes[i - 1] == b'\r' {
                crlf += 1;
            } else {
                lf += 1;
            }
        }
    }
    if crlf > 0 && crlf >= lf {
        Eol::Crlf
    } else {
        Eol::Lf
    }
}

/// line-endings.ts `normalizeEol`: every "\r\n", and every lone "\r", becomes "\n".
pub fn normalize_eol(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

/// line-endings.ts `applyEol`: `text` as it is written to a file of style `eol`.
/// `Lf`: `text` itself, unchanged (LF files are written exactly as before).
/// `Crlf`: normalize_eol(text), then every "\n" becomes "\r\n".
pub fn apply_eol(text: &str, eol: Eol) -> Cow<'_, str> {
    match eol {
        Eol::Lf => Cow::Borrowed(text),
        Eol::Crlf => Cow::Owned(normalize_eol(text).replace('\n', "\r\n")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect() {
        assert_eq!(detect_eol(""), Eol::Lf);
        assert_eq!(detect_eol("no newline"), Eol::Lf);
        assert_eq!(detect_eol("a\nb\n"), Eol::Lf);
        assert_eq!(detect_eol("a\r\nb\r\n"), Eol::Crlf);
        // ties go to CRLF; a majority of LF wins
        assert_eq!(detect_eol("a\r\nb\n"), Eol::Crlf);
        assert_eq!(detect_eol("a\r\nb\nc\n"), Eol::Lf);
        // a lone CR is not counted
        assert_eq!(detect_eol("a\rb\rc\r"), Eol::Lf);
        assert_eq!(detect_eol("a\r\rb\r\n"), Eol::Crlf);
        // "\r\n" at the very start
        assert_eq!(detect_eol("\r\n"), Eol::Crlf);
        assert_eq!(detect_eol("\n"), Eol::Lf);
    }

    #[test]
    fn normalize() {
        assert_eq!(normalize_eol("a\r\nb\rc\n\r\n\r\rd"), "a\nb\nc\n\n\n\nd");
        assert_eq!(normalize_eol("plain"), "plain");
        assert_eq!(normalize_eol("é\r\n"), "é\n");
    }

    #[test]
    fn apply() {
        // LF: unchanged, even a stray CR
        assert_eq!(apply_eol("a\r\nb\n", Eol::Lf), "a\r\nb\n");
        assert!(matches!(apply_eol("a\nb", Eol::Lf), Cow::Borrowed(_)));
        assert_eq!(apply_eol("a\nb\n", Eol::Crlf), "a\r\nb\r\n");
        // already CRLF or mixed: no doubled CR
        assert_eq!(apply_eol("a\r\nb\rc\n", Eol::Crlf), "a\r\nb\r\nc\r\n");
        assert_eq!(apply_eol("", Eol::Crlf), "");
    }
}
