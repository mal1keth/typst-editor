//! Port of jsdiff 8.0.3 `createPatch(fileName, old, new, "", "", { context: 3 })`
//! (diff/base.js, diff/line.js, patch/create.js), so stored diffs are byte-identical to Node's.

const CONTEXT: usize = 3;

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

#[derive(Clone, Copy)]
struct Component {
    count: usize,
    added: bool,
    removed: bool,
    previous: Option<usize>,
}

#[derive(Clone, Copy)]
struct Path {
    old_pos: i64,
    last: Option<usize>,
}

fn add_to_path(arena: &mut Vec<Component>, path: Path, added: bool, removed: bool, inc: i64) -> Path {
    let comp = match path.last.map(|i| arena[i]) {
        Some(last) if last.added == added && last.removed == removed => {
            Component { count: last.count + 1, added, removed, previous: last.previous }
        }
        _ => Component { count: 1, added, removed, previous: path.last },
    };
    arena.push(comp);
    Path { old_pos: path.old_pos + inc, last: Some(arena.len() - 1) }
}

fn extract_common(
    arena: &mut Vec<Component>,
    base: &mut Path,
    new_t: &[&str],
    old_t: &[&str],
    diagonal: i64,
) -> i64 {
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
        arena.push(Component { count: common, added: false, removed: false, previous: base.last });
        base.last = Some(arena.len() - 1);
    }
    base.old_pos = old_pos;
    new_pos
}

/// Components in order: (count, added, removed).
fn diff_lines(old_t: &[&str], new_t: &[&str]) -> Vec<(usize, bool, bool)> {
    let (new_len, old_len) = (new_t.len() as i64, old_t.len() as i64);
    let mut arena: Vec<Component> = Vec::new();
    let finish = |arena: &Vec<Component>, last: Option<usize>| {
        let mut v = Vec::new();
        let mut cur = last;
        while let Some(i) = cur {
            let c = arena[i];
            v.push((c.count, c.added, c.removed));
            cur = c.previous;
        }
        v.reverse();
        v
    };

    let span = (new_len + old_len) as usize;
    let offset = span as i64 + 2;
    let mut best: Vec<Option<Path>> = vec![None; 2 * span + 5];
    let idx = |d: i64| (d + offset) as usize;

    let mut seed = Path { old_pos: -1, last: None };
    let new_pos = extract_common(&mut arena, &mut seed, new_t, old_t, 0);
    if seed.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
        return finish(&arena, seed.last);
    }
    best[idx(0)] = Some(seed);

    let mut min_diag = i64::MIN / 4;
    let mut max_diag = i64::MAX / 4;
    let max_edit = span as i64;
    let mut edit_length: i64 = 1;
    while edit_length <= max_edit {
        let mut d = std::cmp::max(min_diag, -edit_length);
        while d <= std::cmp::min(max_diag, edit_length) {
            let remove_path = best[idx(d - 1)];
            let add_path = best[idx(d + 1)];
            if remove_path.is_some() {
                best[idx(d - 1)] = None;
            }
            let mut can_add = false;
            if let Some(a) = add_path {
                let add_new_pos = a.old_pos - d;
                can_add = 0 <= add_new_pos && add_new_pos < new_len;
            }
            let can_remove = remove_path.is_some_and(|r| r.old_pos + 1 < old_len);
            if !can_add && !can_remove {
                best[idx(d)] = None;
                d += 2;
                continue;
            }
            let mut base = if !can_remove || (can_add && remove_path.unwrap().old_pos < add_path.unwrap().old_pos) {
                add_to_path(&mut arena, add_path.unwrap(), true, false, 0)
            } else {
                add_to_path(&mut arena, remove_path.unwrap(), false, true, 1)
            };
            let new_pos = extract_common(&mut arena, &mut base, new_t, old_t, d);
            if base.old_pos + 1 >= old_len && new_pos + 1 >= new_len {
                return finish(&arena, base.last);
            }
            best[idx(d)] = Some(base);
            if base.old_pos + 1 >= old_len {
                max_diag = std::cmp::min(max_diag, d - 1);
            }
            if new_pos + 1 >= new_len {
                min_diag = std::cmp::max(min_diag, d + 1);
            }
            d += 2;
        }
        edit_length += 1;
    }
    unreachable!("jsdiff always finds a path within newLen + oldLen edits")
}

struct Hunk {
    old_start: i64,
    old_lines: i64,
    new_start: i64,
    new_lines: i64,
    lines: Vec<String>,
}

/// jsdiff `createPatch(file_name, old, new, "", "", { context: 3 })`.
pub fn create_patch(file_name: &str, old: &str, new: &str) -> String {
    let old_t = tokenize(old);
    let new_t = tokenize(new);
    let comps = diff_lines(&old_t, &new_t);

    // Component line lists (tokens already keep their line endings).
    struct Part<'a> {
        added: bool,
        removed: bool,
        lines: Vec<&'a str>,
    }
    let (mut np, mut op) = (0usize, 0usize);
    let mut parts: Vec<Part> = Vec::new();
    for (count, added, removed) in comps {
        if !removed {
            parts.push(Part { added, removed, lines: new_t[np..np + count].to_vec() });
            np += count;
            if !added {
                op += count;
            }
        } else {
            parts.push(Part { added, removed, lines: old_t[op..op + count].to_vec() });
            op += count;
        }
    }
    parts.push(Part { added: false, removed: false, lines: Vec::new() });

    let ctx = CONTEXT;
    let mut hunks: Vec<Hunk> = Vec::new();
    let (mut old_range_start, mut new_range_start) = (0i64, 0i64);
    let mut cur: Vec<String> = Vec::new();
    let (mut old_line, mut new_line) = (1i64, 1i64);
    let n = parts.len();
    for i in 0..n {
        let part = &parts[i];
        let lines = &part.lines;
        if part.added || part.removed {
            if old_range_start == 0 {
                old_range_start = old_line;
                new_range_start = new_line;
                if i > 0 {
                    let prev = &parts[i - 1].lines;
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
                new_line += lines.len() as i64;
            } else {
                old_line += lines.len() as i64;
            }
        } else {
            if old_range_start != 0 {
                if lines.len() <= ctx * 2 && i + 2 < n {
                    for l in lines {
                        cur.push(format!(" {l}"));
                    }
                } else {
                    let size = lines.len().min(ctx);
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
            old_line += lines.len() as i64;
            new_line += lines.len() as i64;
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
    s
}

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
}
