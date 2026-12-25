//! Lists of LaTeX's names, from names.txt.

use std::collections::HashMap;
use std::sync::LazyLock;

use crate::symbols::{sections, symbol};

/// By list, what each name on it stands for: `name=value`, the word after the list's name, or the name.
static LISTS: LazyLock<HashMap<&str, HashMap<&str, &str>>> = LazyLock::new(|| {
    let mut out: HashMap<&str, HashMap<&str, &str>> = HashMap::new();
    for (section, words) in sections(include_str!("names.txt")) {
        let (list, all) = section.split_once(' ').unwrap_or((section, ""));
        let pairs = words.map(|w| match w.split_once('=') {
            Some((n, v)) if !n.is_empty() => (n, v),
            _ => (w, if section == list { w } else { all }),
        });
        out.entry(list).or_default().extend(pairs);
    }
    out
});

pub fn get(list: &str, name: &str) -> Option<&'static str> {
    LISTS.get(list)?.get(name).copied()
}

/// Whether `name` is on the list.
pub fn is(list: &str, name: &str) -> bool {
    get(list, name).is_some()
}

/// The arguments of a command that changes nothing the converter keeps.
pub fn skipped(name: &str) -> Option<&'static str> {
    get("skip", name)
}

pub fn known_command(name: &str) -> bool {
    is("known", name)
        || is("left-out", name)
        || symbol(name).is_some()
        || skipped(name).is_some()
        || (name.chars().count() == 1 && !name.starts_with(|c: char| c.is_alphabetic()))
}

pub fn known_environment(name: &str) -> bool {
    is("environment", name.trim_end_matches('*'))
}
