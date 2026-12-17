//! Port of jsdiff 8.0.3 `createPatch(fileName, old, new, "", "", { context: 3 })`
//! (diff/base.js, diff/line.js, patch/create.js), so stored diffs are byte-identical to Node's
//! (D-028), with its CPU bounded as D-057/D-063 decide:
//! - a middle (after trimming the common prefix and suffix lines) over 256 KiB, counted in
//!   UTF-16 code units, gets Phase C's single whole-middle hunk (`trim`);
//! - otherwise jsdiff runs on the whole file with its 100 ms `timeout` option (Phase C's
//!   DIFF_TIMEOUT_MS, history.ts:8); a run that times out returns nothing in jsdiff, and Phase C
//!   then writes the whole-middle hunk, which is what this does too.

mod trim;

use std::time::{Duration, Instant};

const CONTEXT: usize = 3;
/// jsdiff's `timeout` as Phase C passes it (HI:8).
const DIFF_TIMEOUT: Duration = Duration::from_millis(100);

/// jsdiff line tokenizer: split on `\n` / `\r\n`, keep the line ending on each token,
/// drop empty tokens.
fn tokenize(value: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let b = value.as_bytes();
    for (i, &c) in b.iter().enumerate() {
        if c == b'\n' {
            out.push(&value[start..=i]);
            start = i + 1;
        }
    }
    if start < value.len() {
        out.push(&value[start..]);
    }
    out
}

use std::rc::Rc;

/// jsdiff's `lastComponent` linked list: nodes are freed once no live path reaches them.
struct Component {
    count: usize,
    added: bool,
    removed: bool,
    previous: Option<Rc<Component>>,
}

#[cfg(test)]
thread_local! {
    static LIVE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PEAK: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl Component {
    fn new(count: usize, added: bool, removed: bool, previous: Option<Rc<Component>>) -> Rc<Component> {
        #[cfg(test)]
        LIVE.with(|l| {
            l.set(l.get() + 1);
            PEAK.with(|p| p.set(p.get().max(l.get())));
        });
        Rc::new(Component { count, added, removed, previous })
    }
}

impl Drop for Component {
    fn drop(&mut self) {
        #[cfg(test)]
        LIVE.with(|l| l.set(l.get() - 1));
        // Iterative tail drop so long chains cannot overflow the stack.
        let mut next = self.previous.take();
        while let Some(rc) = next {
            match Rc::try_unwrap(rc) {
                Ok(mut c) => next = c.previous.take(),
                Err(_) => break,
            }
        }
    }
}

#[derive(Clone)]
struct Path {
    old_pos: i64,
    last: Option<Rc<Component>>,
}

fn add_to_path(path: &Path, added: bool, removed: bool, inc: i64) -> Path {
    let comp = match &path.last {
        Some(last) if last.added == added && last.removed == removed => {
            Component::new(last.count + 1, added, removed, last.previous.clone())
        }
        _ => Component::new(1, added, removed, path.last.clone()),
    };
    Path { old_pos: path.old_pos + inc, last: Some(comp) }
}

fn extract_common(base: &mut Path, new_t: &[&str], old_t: &[&str], diagonal: i64) -> i64 {
    let (new_len, old_len) = (new_t.len() as i64, old_t.len() as i64);
    let mut old_pos = base.old_pos;
    let mut new_pos = old_pos - diagonal;
    let mut common = 0;
    while new_pos + 1 < new_len && old_pos + 1 < old_len && old_t[(old_pos + 1) as usize] == new_t[(new_pos + 1) as usize] {
        new_pos += 1;
        old_pos += 1;
        common += 1;
    }
    if common > 0 {
        base.last = Some(Component::new(common, false, false, base.last.take()));
    }
    base.old_pos = old_pos;
    new_pos
}

fn finish(last: Option<Rc<Component>>) -> Vec<(usize, bool, bool)> {
    let mut v = Vec::new();
    let mut cur = last.as_deref();
    while let Some(c) = cur {
        v.push((c.count, c.added, c.removed));
        cur = c.previous.as_deref();
    }
    v.reverse();
    v
}

/// jsdiff's `bestPath`, indexed by diagonal and grown as the edit length grows
/// (jsdiff's sparse array), so memory follows the edit length, not the text length.
struct BestPaths {
    pos: Vec<Option<Path>>,
    neg: Vec<Option<Path>>,
}

impl BestPaths {
    fn slot(&mut self, d: i64) -> &mut Option<Path> {
        let (v, i) = if d >= 0 { (&mut self.pos, d as usize) } else { (&mut self.neg, (-d - 1) as usize) };
        if i >= v.len() {
            v.resize(i + 1, None);
        }
        &mut v[i]
    }
}

/// Components in order: (count, added, removed). `None` when `timeout` ran out first:
/// jsdiff checks its deadline before each edit length (base.js:131).
fn diff_lines(old_t: &[&str], new_t: &[&str], timeout: Duration) -> Option<Vec<(usize, bool, bool)>> {
    let deadline = Instant::now() + timeout;
    let (new_len, old_len) = (new_t.len() as i64, old_t.len() as i64);
    let mut best = BestPaths { pos: Vec::new(), neg: Vec::new() };

    let mut seed = Path { old_pos: -1, last: None };
    let new_pos = extract_common(&mut seed, new_t, old_t, 0);
    if seed.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
        return Some(finish(seed.last));
    }
    *best.slot(0) = Some(seed);

    let mut min_diag = i64::MIN / 4;
    let mut max_diag = i64::MAX / 4;
    let max_edit = new_len + old_len;
    let mut edit_length: i64 = 1;
    while edit_length <= max_edit && Instant::now() <= deadline {
        let mut d = std::cmp::max(min_diag, -edit_length);
        while d <= std::cmp::min(max_diag, edit_length) {
            let remove_path = best.slot(d - 1).take();
            let add_path = best.slot(d + 1).clone();
            let mut can_add = false;
            if let Some(a) = &add_path {
                let add_new_pos = a.old_pos - d;
                can_add = 0 <= add_new_pos && add_new_pos < new_len;
            }
            let can_remove = remove_path.as_ref().is_some_and(|r| r.old_pos + 1 < old_len);
            if !can_add && !can_remove {
                *best.slot(d) = None;
                d += 2;
                continue;
            }
            let mut base = if !can_remove
                || (can_add && remove_path.as_ref().unwrap().old_pos < add_path.as_ref().unwrap().old_pos)
            {
                add_to_path(add_path.as_ref().unwrap(), true, false, 0)
            } else {
                add_to_path(remove_path.as_ref().unwrap(), false, true, 1)
            };
            let new_pos = extract_common(&mut base, new_t, old_t, d);
            if base.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
                return Some(finish(base.last));
            }
            let base_old_pos = base.old_pos;
            *best.slot(d) = Some(base);
            if base_old_pos + 1 >= old_len {
                max_diag = std::cmp::min(max_diag, d - 1);
            }
            if new_pos + 1 >= new_len {
                min_diag = std::cmp::max(min_diag, d + 1);
            }
            d += 2;
        }
        edit_length += 1;
    }
    None
}

struct Hunk {
    old_start: i64,
    old_lines: i64,
    new_start: i64,
    new_lines: i64,
    lines: Vec<String>,
}

/// The four header lines createPatch writes before the hunks.
fn header(file_name: &str) -> String {
    format!("Index: {file_name}\n===================================================================\n--- {file_name}\t\n+++ {file_name}\t\n")
}

/// jsdiff `createPatch(file_name, old, new, "", "", { context: 3 })`, bounded as D-063 decides
/// (see the module doc).
pub fn create_patch(file_name: &str, old: &str, new: &str) -> String {
    create_patch_with_timeout(file_name, old, new, DIFF_TIMEOUT)
}

fn create_patch_with_timeout(file_name: &str, old: &str, new: &str, timeout: Duration) -> String {
    if old == new {
        return header(file_name);
    }
    let trim = trim::Trim::new(old, new);
    if trim.over() {
        return trim.whole_middle_patch(file_name);
    }
    jsdiff_patch(file_name, old, new, timeout).unwrap_or_else(|| trim.whole_middle_patch(file_name))
}

/// The full jsdiff createPatch, or `None` when its diff timed out.
fn jsdiff_patch(file_name: &str, old: &str, new: &str, timeout: Duration) -> Option<String> {
    // jsdiff's seed step takes the common token prefix as one common component; every
    // later step only moves along diagonals, which this shift leaves unchanged. So the
    // prefix is skipped here without tokenizing it: its tokens are the lines that end
    // before the first differing byte.
    let (ob, nb) = (old.as_bytes(), new.as_bytes());
    let first_diff = ob.iter().zip(nb).position(|(x, y)| x != y).unwrap_or(ob.len().min(nb.len()));
    let skip = ob[..first_diff].iter().rposition(|&c| c == b'\n').map_or(0, |i| i + 1);
    let prefix_t = tokenize(&old[..skip]);
    let old_t = tokenize(&old[skip..]);
    let new_t = tokenize(&new[skip..]);
    let mut comps = diff_lines(&old_t, &new_t, timeout)?;
    if !prefix_t.is_empty() {
        comps.insert(0, (prefix_t.len(), false, false));
    }

    // Component line lists (tokens already keep their line endings). `count` is the
    // component's length; `lines` holds all of them, except for the skipped prefix,
    // which only ever lends its last CONTEXT lines as context.
    struct Part<'a> {
        added: bool,
        removed: bool,
        count: usize,
        lines: &'a [&'a str],
    }
    let prefix_tail = &prefix_t[prefix_t.len().saturating_sub(CONTEXT)..];
    let (mut np, mut op) = (0usize, 0usize);
    let mut parts: Vec<Part> = Vec::new();
    for (i, (count, added, removed)) in comps.into_iter().enumerate() {
        if i == 0 && !prefix_t.is_empty() {
            parts.push(Part { added, removed, count, lines: prefix_tail });
        } else if !removed {
            parts.push(Part { added, removed, count, lines: &new_t[np..np + count] });
            np += count;
            if !added {
                op += count;
            }
        } else {
            parts.push(Part { added, removed, count, lines: &old_t[op..op + count] });
            op += count;
        }
    }
    parts.push(Part { added: false, removed: false, count: 0, lines: &[] });

    let ctx = CONTEXT;
    let mut hunks: Vec<Hunk> = Vec::new();
    let (mut old_range_start, mut new_range_start) = (0i64, 0i64);
    let mut cur: Vec<String> = Vec::new();
    let (mut old_line, mut new_line) = (1i64, 1i64);
    let n = parts.len();
    for i in 0..n {
        let part = &parts[i];
        let lines = part.lines;
        if part.added || part.removed {
            if old_range_start == 0 {
                old_range_start = old_line;
                new_range_start = new_line;
                if i > 0 {
                    let prev = parts[i - 1].lines;
                    let from = prev.len().saturating_sub(ctx);
                    cur = prev[from..].iter().map(|l| format!(" {l}")).collect();
                    old_range_start -= cur.len() as i64;
                    new_range_start -= cur.len() as i64;
                }
            }
            let sign = if part.added { '+' } else { '-' };
            for l in lines {
                cur.push(format!("{sign}{l}"));
            }
            if part.added {
                new_line += part.count as i64;
            } else {
                old_line += part.count as i64;
            }
        } else {
            if old_range_start != 0 {
                if part.count <= ctx * 2 && i + 2 < n {
                    for l in lines {
                        cur.push(format!(" {l}"));
                    }
                } else {
                    let size = part.count.min(ctx);
                    for l in &lines[..size] {
                        cur.push(format!(" {l}"));
                    }
                    hunks.push(Hunk {
                        old_start: old_range_start,
                        old_lines: old_line - old_range_start + size as i64,
                        new_start: new_range_start,
                        new_lines: new_line - new_range_start + size as i64,
                        lines: std::mem::take(&mut cur),
                    });
                    old_range_start = 0;
                    new_range_start = 0;
                }
            }
            old_line += part.count as i64;
            new_line += part.count as i64;
        }
    }

    let mut ret: Vec<String> = vec![
        format!("Index: {file_name}"),
        "===================================================================".to_string(),
        format!("--- {file_name}\t"),
        format!("+++ {file_name}\t"),
    ];
    for mut h in hunks {
        // Step 2: strip trailing "\n", flag lines without one.
        let mut lines: Vec<String> = Vec::with_capacity(h.lines.len());
        for l in h.lines.drain(..) {
            if let Some(s) = l.strip_suffix('\n') {
                lines.push(s.to_string());
            } else {
                lines.push(l);
                lines.push("\\ No newline at end of file".to_string());
            }
        }
        if h.old_lines == 0 {
            h.old_start -= 1;
        }
        if h.new_lines == 0 {
            h.new_start -= 1;
        }
        ret.push(format!("@@ -{},{} +{},{} @@", h.old_start, h.old_lines, h.new_start, h.new_lines));
        ret.extend(lines);
    }
    let mut s = ret.join("\n");
    s.push('\n');
    Some(s)
}

#[cfg(test)]
mod bounded_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn matches_every_jsdiff_vector_byte_for_byte() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/jsdiff-vectors.json");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = v.as_array().unwrap();
        assert!(cases.len() >= 40);
        let mut bad = Vec::new();
        for c in cases {
            let s = |k: &str| c[k].as_str().unwrap().to_string();
            if create_patch(&s("file"), &s("old"), &s("new")) != s("patch") {
                bad.push(s("name"));
            }
        }
        assert!(bad.is_empty(), "mismatching vectors: {bad:?}");
    }

    #[test]
    fn huge_all_different_diff_keeps_live_components_linear() {
        let n = 10_000;
        let old: String = (0..n).map(|i| format!("old line {i}\n")).collect();
        let new: String = (0..n).map(|i| format!("new line {i}\n")).collect();
        LIVE.with(|l| l.set(0));
        PEAK.with(|p| p.set(0));
        // The jsdiff port itself, without the 100 ms bound (that would end the run early).
        let patch = jsdiff_patch("f.typ", &old, &new, Duration::from_secs(3600)).unwrap();
        assert!(patch.starts_with("Index: f.typ\n"));
        assert!(patch.contains(&format!("@@ -1,{n} +1,{n} @@")));
        let peak = PEAK.with(|p| p.get());
        assert!(peak <= 8 * (2 * n), "peak live components {peak} not O(N+M)");
        assert_eq!(LIVE.with(|l| l.get()), 0, "components leaked");
    }
}
