//! LaTeX's symbols and what Typst calls them, from symbols.txt.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use Kind::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Ord,
    /// Relations and binary operators.
    Rel,
    /// Sums, integrals and named operators, whose scripts may go above and below.
    Large,
    Open,
    Close,
    Bar,
    Space,
}

type Table = BTreeMap<&'static str, (&'static str, Kind)>;

pub static SYMBOLS: LazyLock<Table> = LazyLock::new(|| {
    let mut out = Table::new();
    for (section, words) in sections(include_str!("symbols.txt")) {
        let kind = match section {
            "Rel" => Rel,
            "Large" => Large,
            "Open" => Open,
            "Close" => Close,
            "Bar" => Bar,
            "Space" => Space,
            _ => Ord,
        };
        out.extend(
            words.map(|w| w.split_once('=').filter(|(n, _)| !n.is_empty()).unwrap_or((w, w))).map(|(n, t)| (n, (t, kind))),
        );
    }
    out
});

pub fn symbol(name: &str) -> Option<(&'static str, Kind)> {
    SYMBOLS.get(if name == " " { "space" } else { name }).copied()
}

/// The sections of a word list: `: name`, then lines of words. `# ` starts a comment.
pub fn sections(s: &'static str) -> impl Iterator<Item = (&'static str, impl Iterator<Item = &'static str>)> {
    s.split("\n: ").skip(1).map(|p| {
        let (name, words) = p.split_once('\n').unwrap_or((p, ""));
        (name, words.lines().filter(|l| !l.starts_with("# ")).flat_map(str::split_whitespace))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `tests/symbols.typ` uses every name; `UPDATE=1 cargo test` rewrites it.
    #[test]
    fn table() {
        let mut s =
            String::from("// Every symbol the converter writes. Made from src/symbols.txt; tests/compile.sh compiles it.\n");
        for (typst, kind) in SYMBOLS.values() {
            // Brackets alone need a partner or an escape, which the writer sees to.
            s.push_str(&match kind {
                Kind::Open | Kind::Close if !typst.starts_with('\\') && typst.chars().count() == 1 => format!("$\\{typst}$\n"),
                _ => format!("$a {typst} b$\n"),
            });
        }
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/symbols.typ");
        if std::env::var_os("UPDATE").is_some() {
            std::fs::write(path, &s).unwrap();
        }
        assert!(
            std::fs::read_to_string(path).unwrap_or_default() == s,
            "tests/symbols.typ is out of date: run UPDATE=1 cargo test"
        );
    }
}
