//! Phase C's `filePatch` trim and its single whole-middle hunk
//! (perf/phase-c apps/server/src/lib/history.ts:8-163), used by D-063 for a middle
//! over 256 KiB and for a jsdiff run that hit its timeout.
//!
//! Phase C works in UTF-16 code units (`charCodeAt`, `length`). Every position it
//! keeps is a line boundary, so this port keeps byte offsets, but it walks the
//! texts by UTF-16 unit rules: a surrogate pair can match in one unit and differ in
//! the other, and the suffix may not overlap the prefix counted in units.

/// A middle (what is left after the common lines are trimmed) over this many UTF-16
/// code units is not diffed (HI:11).
pub(super) const MAX_DIFFED_MIDDLE: usize = 256 * 1024;
/// Lines of context on each side of a change (HI:13).
const CONTEXT_LINES: usize = 3;
const NO_NEWLINE: &str = "\\ No newline at end of file";

/// UTF-16 length of UTF-8 bytes: one unit per char, two for 4-byte chars.
fn utf16_len(b: &[u8]) -> usize {
    b.iter().map(|&c| usize::from(c & 0xC0 != 0x80) + usize::from(c >= 0xF0)).sum()
}

fn high_surrogate(c: char) -> u32 {
    0xD800 + ((c as u32 - 0x10000) >> 10)
}

fn low_surrogate(c: char) -> u32 {
    0xDC00 + ((c as u32 - 0x10000) & 0x3FF)
}

/// Both chars are surrogate pairs and `unit` of the pair is the same.
fn pair_unit_eq(a: char, b: char, unit: fn(char) -> u32) -> bool {
    a.len_utf16() == 2 && b.len_utf16() == 2 && unit(a) == unit(b)
}

/// Phase C's `splitLines` (HI:17).
fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut list: Vec<&str> = text.split('\n').collect();
    if text.ends_with('\n') {
        list.pop();
    }
    list
}

/// The trim of `filePatch` (HI:33-96), in byte offsets.
pub(super) struct Trim<'a> {
    old: &'a str,
    new: &'a str,
    prefix_end: usize,
    suffix_len: usize,
    ctx_start: usize,
    ctx_end_offset: usize,
    line_shift: i64,
}

impl<'a> Trim<'a> {
    /// `old` and `new` must differ (filePatch returns early on equal texts).
    pub(super) fn new(old: &'a str, new: &'a str) -> Self {
        let (ob, nb) = (old.as_bytes(), new.as_bytes());
        let min_bytes = ob.len().min(nb.len());

        // Common prefix: first differing byte, backed up to its char.
        let mut p8 = ob.iter().zip(nb).position(|(a, b)| a != b).unwrap_or(min_bytes);
        while !old.is_char_boundary(p8) {
            p8 -= 1;
        }
        let mut p16 = utf16_len(&ob[..p8]);
        if let (Some(a), Some(b)) = (old[p8..].chars().next(), new[p8..].chars().next()) {
            if pair_unit_eq(a, b, high_surrogate) {
                p16 += 1; // charCodeAt matched the high surrogate
            }
        }
        let prefix_newlines = ob[..p8].iter().filter(|&&c| c == b'\n').count();
        // Back up to the start of the line the texts first differ in.
        let prefix_end = ob[..p8].iter().rposition(|&c| c == b'\n').map_or(0, |i| i + 1);

        // Common suffix, not overlapping the prefix (in UTF-16 units).
        let max_suffix = utf16_len(ob).min(utf16_len(nb)) - p16;
        let (mut s16, mut s8, mut partial) = (0usize, 0usize, false);
        for (a, b) in old.chars().rev().zip(new.chars().rev()) {
            if s16 >= max_suffix {
                break;
            }
            if a == b {
                if s16 + a.len_utf16() <= max_suffix {
                    s16 += a.len_utf16();
                    s8 += a.len_utf8();
                    continue;
                }
                // Only the low surrogate fits before the limit.
                s16 += 1;
                partial = true;
            } else if pair_unit_eq(a, b, low_surrogate) {
                s16 += 1;
                partial = true;
            }
            break;
        }
        // Advance to the start of a line in both texts.
        let mut suffix_len = 0;
        if s16 > 0 {
            let at_boundary = !partial
                && s8 < ob.len()
                && s8 < nb.len()
                && ob[ob.len() - s8 - 1] == b'\n'
                && nb[nb.len() - s8 - 1] == b'\n';
            suffix_len = if at_boundary {
                s8
            } else {
                let from = ob.len() - s8;
                ob[from..].iter().position(|&c| c == b'\n').map_or(0, |i| ob.len() - (from + i + 1))
            };
        }
        let old_mid_end = ob.len() - suffix_len;

        // Up to CONTEXT_LINES lines of the prefix and of the suffix.
        let mut ctx_start = prefix_end;
        let mut ctx_before = 0usize;
        while ctx_before < CONTEXT_LINES && ctx_start > 0 {
            ctx_start = if ctx_start < 2 {
                0
            } else {
                ob[..=ctx_start - 2].iter().rposition(|&c| c == b'\n').map_or(0, |i| i + 1)
            };
            ctx_before += 1;
        }
        let mut ctx_end_offset = 0;
        for _ in 0..CONTEXT_LINES {
            if ctx_end_offset >= suffix_len {
                break;
            }
            let from = old_mid_end + ctx_end_offset;
            ctx_end_offset = match ob[from..].iter().position(|&c| c == b'\n') {
                Some(i) => from + i + 1 - old_mid_end,
                None => suffix_len,
            };
        }
        let line_shift = prefix_newlines as i64 - ctx_before as i64;
        Trim { old, new, prefix_end, suffix_len, ctx_start, ctx_end_offset, line_shift }
    }

    fn old_mid(&self) -> &'a str {
        &self.old[self.prefix_end..self.old.len() - self.suffix_len]
    }

    fn new_mid(&self) -> &'a str {
        &self.new[self.prefix_end..self.new.len() - self.suffix_len]
    }

    /// Either middle is over MAX_DIFFED_MIDDLE UTF-16 code units (HI:98).
    pub(super) fn over(&self) -> bool {
        utf16_len(self.old_mid().as_bytes()) > MAX_DIFFED_MIDDLE
            || utf16_len(self.new_mid().as_bytes()) > MAX_DIFFED_MIDDLE
    }

    /// One hunk: the context, every old middle line removed, every new one added
    /// (HI:112-137), formatted as jsdiff's formatPatch.
    pub(super) fn whole_middle_patch(&self, file_name: &str) -> String {
        let (old, old_mid, new_mid) = (self.old, self.old_mid(), self.new_mid());
        let old_mid_end = old.len() - self.suffix_len;
        let before = split_lines(&old[self.ctx_start..self.prefix_end]);
        let after = split_lines(&old[old_mid_end..old_mid_end + self.ctx_end_offset]);
        let old_lines = split_lines(old_mid);
        let new_lines = split_lines(new_mid);

        let mut lines: Vec<String> = Vec::with_capacity(before.len() + old_lines.len() + new_lines.len() + after.len() + 3);
        lines.extend(before.iter().map(|l| format!(" {l}")));
        let mut side = |sign: char, list: &[&str], text: &str| {
            lines.extend(list.iter().map(|l| format!("{sign}{l}")));
            // Only the end of the file can lack a newline: the middle ends there when no suffix is left.
            if !list.is_empty() && self.suffix_len == 0 && !text.ends_with('\n') {
                lines.push(NO_NEWLINE.to_string());
            }
        };
        side('-', &old_lines, old_mid);
        side('+', &new_lines, new_mid);
        lines.extend(after.iter().map(|l| format!(" {l}")));
        if !after.is_empty() && self.ctx_end_offset == self.suffix_len && !old.ends_with('\n') {
            lines.push(NO_NEWLINE.to_string());
        }

        let old_count = (before.len() + old_lines.len() + after.len()) as i64;
        let new_count = (before.len() + new_lines.len() + after.len()) as i64;
        // formatPatch: a zero-line side starts one lower.
        let old_start = self.line_shift + 1 - i64::from(old_count == 0);
        let new_start = self.line_shift + 1 - i64::from(new_count == 0);
        let mut out = super::header(file_name);
        out.push_str(&format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@\n"));
        for l in lines {
            out.push_str(&l);
            out.push('\n');
        }
        out
    }
}
