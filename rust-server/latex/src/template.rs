//! `template.typ`, made of the parts the document uses. A line `//? name` starts a part for the
//! writer to ask for, `//? if text` one that is needed when the document has that text in it.

use std::collections::HashSet;

const SOURCE: &str = include_str!("template.typ");

/// What the parts are filled in with.
#[derive(Default)]
pub struct Fill {
    pub headings: &'static str,
    pub equation: &'static str,
    /// Selects every theorem-like block.
    pub theorems: String,
    /// Counters that restart with each section, as Typst selectors.
    pub resets: Vec<String>,
}

pub fn build(uses: &HashSet<&str>, has: impl Fn(&str) -> bool, fill: &Fill) -> String {
    let mut out = String::new();
    let mut on = false;
    for line in SOURCE.lines() {
        if let Some(part) = line.strip_prefix("//? ") {
            on = part == "always" || uses.contains(part) || part.strip_prefix("if ").is_some_and(&has);
        } else if on {
            out.push_str(line);
            out.push('\n');
        }
    }
    let resets: Vec<String> = fill.resets.iter().map(|r| format!("    counter({r}).update(0)")).collect();
    out.replace("{HEADINGS}", fill.headings)
        .replace("{EQUATION}", fill.equation)
        .replace("{THEOREMS}", &fill.theorems)
        .replace("{RESETS}", &resets.join("\n"))
}
