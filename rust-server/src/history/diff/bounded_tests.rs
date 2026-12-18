//! HD-1 (D-057, D-063): the bounded history diff. Translates Phase C's
//! apps/server/test/history-patch.test.ts (perf/phase-c, thp:34-210) where it applies
//! under D-063. Known answers come from tests/fixtures/history-vectors.json, made by
//! tests/fixtures/gen-history-vectors.mts (jsdiff 8.0.3 and Phase C's filePatch).

use super::trim::{Trim, MAX_DIFFED_MIDDLE};
use super::*;
use serde_json::Value;
use sha2::{Digest, Sha256};

const FILE: &str = "main.typ";

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/history-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn sha256_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Applies a unified diff in createPatch's format to `text` (or, `reverse`, undoes it),
/// checking every context and removed line and every hunk range; `None` if it does not fit.
fn apply(text: &str, patch: &str, reverse: bool) -> Option<String> {
    let src: Vec<&str> = text.split_inclusive('\n').collect();
    let pl: Vec<&str> = patch.split('\n').collect();
    if pl.len() < 5 || !pl[pl.len() - 1].is_empty() {
        return None;
    }
    let pl = &pl[4..pl.len() - 1]; // past the four header lines; drop the final ""
    let (del, ins) = if reverse { ('+', '-') } else { ('-', '+') };
    let mut out = String::with_capacity(text.len());
    let mut pos = 0usize;
    let mut i = 0usize;
    while i < pl.len() {
        let h = pl[i].strip_prefix("@@ -")?.strip_suffix(" @@")?;
        let (o, n) = h.split_once(" +")?;
        let range = |r: &str| -> Option<(usize, usize)> {
            let (a, b) = r.split_once(',')?;
            Some((a.parse().ok()?, b.parse().ok()?))
        };
        let ((os, oc), (ns, nc)) = (range(o)?, range(n)?);
        let ((ss, sc), (_, tc)) = if reverse { ((ns, nc), (os, oc)) } else { ((os, oc), (ns, nc)) };
        let start = if sc == 0 { ss } else { ss.checked_sub(1)? };
        if start < pos || start > src.len() {
            return None;
        }
        for l in &src[pos..start] {
            out.push_str(l);
        }
        pos = start;
        i += 1;
        let (mut used, mut made) = (0usize, 0usize);
        while i < pl.len() && !pl[i].starts_with("@@") {
            let line = pl[i];
            let no_nl = pl.get(i + 1).is_some_and(|l| l.starts_with('\\'));
            let mut chars = line.chars();
            let sign = chars.next()?;
            let body = chars.as_str();
            let want = if no_nl { body.to_string() } else { format!("{body}\n") };
            if sign == ' ' || sign == del {
                if src.get(pos) != Some(&want.as_str()) {
                    return None;
                }
                pos += 1;
                used += 1;
            }
            if sign == ' ' || sign == ins {
                out.push_str(&want);
                made += 1;
            }
            if sign != ' ' && sign != del && sign != ins {
                return None;
            }
            i += if no_nl { 2 } else { 1 };
        }
        if used != sc || made != tc {
            return None;
        }
    }
    for l in &src[pos..] {
        out.push_str(l);
    }
    Some(out)
}

/// The patch turns `a` into `b`, and its reverse turns `b` back into `a`.
fn assert_applies_both_ways(name: &str, a: &str, b: &str, patch: &str) {
    assert!(apply(a, patch, false).as_deref() == Some(b), "{name}: forward apply failed");
    assert!(apply(b, patch, true).as_deref() == Some(a), "{name}: backward apply failed");
}

fn build(recipe: &Value) -> String {
    let mut s = String::new();
    for seg in recipe.as_array().unwrap() {
        let text = seg[0].as_str().unwrap();
        s.push_str(&text.repeat(seg[1].as_u64().unwrap() as usize));
    }
    s
}

/// Phase C's `rng` (measure-apply-cost.ts:125, mulberry32).
struct Rng(u32);

impl Rng {
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x6d2b79f5);
        let mut t = self.0;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        f64::from(t ^ (t >> 14)) / 4294967296.0
    }
}

const WORDS: &str = "the of and a to in is you that it he was for on are as with his they at be this have from";

/// Phase C's `prose` (measure-apply-cost.ts:140).
fn prose(r: &mut Rng, chars: usize) -> String {
    let words: Vec<&str> = WORDS.split(' ').collect();
    let mut s = String::new();
    while s.len() < chars {
        if r.next() < 0.08 {
            s.push('\n');
        } else {
            s.push_str(words[(r.next() * words.len() as f64).floor() as usize]);
            s.push(' ');
        }
    }
    s.truncate(chars);
    s
}

/// Phase C's `replaceAllTexts` (thp:12): 1 MB with "foo" at the end of each of 10k chunks,
/// and the same after a replace-all.
fn replace_all_texts() -> (String, String) {
    let mut r = Rng(8);
    let mut before = String::new();
    for _ in 0..10_000 {
        before.push_str(&prose(&mut r, 96));
        before.push_str(" foo");
    }
    let after = before.replace("foo", "barbaz");
    (before, after)
}

fn large_texts(row: &Value) -> (String, String) {
    if row["gen"].as_str() == Some("replace-all") {
        replace_all_texts()
    } else {
        (build(&row["old"]), build(&row["new"]))
    }
}

// describe("wholeFilePatch") and describe("filePatch, trimming ...") equality rows:
// every input there is a small middle, so D-063 runs jsdiff and the answer is createPatch.
#[test]
fn phase_c_inputs_equal_create_patch_and_apply_both_ways() {
    let v = vectors();
    let rows = v["equal"].as_array().unwrap();
    assert!(rows.len() >= 35);
    let mut bad = Vec::new();
    for c in rows {
        let s = |k: &str| c[k].as_str().unwrap().to_string();
        let (name, a, b) = (s("name"), s("old"), s("new"));
        let patch = create_patch(&s("file"), &a, &b);
        if patch != s("patch") {
            bad.push(name.clone());
        }
        assert_applies_both_ways(&name, &a, &b, &patch);
    }
    assert!(bad.is_empty(), "mismatching vectors: {bad:?}");
}

// Middles over 256 KiB (UTF-16 code units) get Phase C's single hunk, byte for byte;
// the rows at the limit still get createPatch.
#[test]
fn large_middles_match_phase_c_and_limit_rows_match_create_patch() {
    let v = vectors();
    let rows = v["large"].as_array().unwrap();
    assert!(rows.len() >= 17);
    for row in rows {
        let name = row["name"].as_str().unwrap();
        let (a, b) = large_texts(row);
        assert_eq!(Trim::new(&a, &b).over(), row["over"].as_bool().unwrap(), "{name}: over");
        let patch = create_patch(FILE, &a, &b);
        assert_eq!(patch.len() as u64, row["bytes"].as_u64().unwrap(), "{name}: length");
        assert_eq!(sha256_hex(&patch), row["sha256"].as_str().unwrap(), "{name}: sha256");
        assert_applies_both_ways(name, &a, &b, &patch);
    }
}

// "a 1 MB replace-all applies both ways" / "gives up on a 1 MB replace-all": one hunk.
#[test]
fn replace_all_is_one_hunk() {
    let (a, b) = replace_all_texts();
    let patch = create_patch(FILE, &a, &b);
    assert_eq!(patch.lines().filter(|l| l.starts_with("@@")).count(), 1);
    assert_applies_both_ways("replace-all", &a, &b, &patch);
}

// A timed-out jsdiff run gives way to the whole-middle hunk: on every jsdiff vector,
// the patch made with no time at all still applies both ways.
#[test]
fn timed_out_diffs_are_valid_patches() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/jsdiff-vectors.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    for c in v.as_array().unwrap() {
        let s = |k: &str| c[k].as_str().unwrap().to_string();
        let (name, a, b) = (s("name"), s("old"), s("new"));
        let patch = create_patch_with_timeout(&s("file"), &a, &b, Duration::ZERO);
        assert_applies_both_ways(&name, &a, &b, &patch);
        if a != b {
            // The fallback is exactly Phase C's hunk.
            let fallback = Trim::new(&a, &b).whole_middle_patch(&s("file"));
            assert!(patch == fallback || patch == s("patch"), "{name}: neither jsdiff nor the fallback");
        }
    }
}

/// Two unrelated texts of short lines from a tiny alphabet: jsdiff needs a huge edit
/// length on them, far past its timeout, while the middle stays under 256 KiB.
fn adversarial(lines: usize) -> (String, String) {
    let mut r = Rng(42);
    let mut gen = || -> String {
        (0..lines).map(|_| if r.next() < 0.5 { "a\n" } else { "b\n" }).collect()
    };
    let a = format!("head\n{}tail\n", gen());
    let b = format!("head\n{}tail\n", gen());
    (a, b)
}

#[test]
fn adversarial_small_middle_terminates_with_a_valid_patch() {
    let (a, b) = adversarial(100_000);
    assert!(!Trim::new(&a, &b).over());
    let patch = create_patch(FILE, &a, &b);
    assert_applies_both_ways("adversarial", &a, &b, &patch);
}

#[test]
fn limit_is_256_kib() {
    assert_eq!(MAX_DIFFED_MIDDLE, 262_144);
}

// ---- timing rows (thp:116-209): release builds only ----

/// D-131: one process-wide lock for every timed section in this group, so the timed rows
/// never measure each other (cargo runs tests in parallel; 12 at once once pushed a 300 ms
/// row to 416 ms on a shared runner).
static TIMING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Runs `f` 3 times under [`TIMING`] and returns its patch with the MINIMUM wall time in ms:
/// the bound is checked against the best run, so one preempted run cannot fail a row,
/// while code that is truly slower than the bound is slower on every run and still fails.
fn timed(f: impl Fn() -> String) -> (String, u128) {
    let _guard = TIMING.lock().unwrap_or_else(|e| e.into_inner());
    let mut best: Option<(String, u128)> = None;
    for _ in 0..3 {
        let t0 = Instant::now();
        let p = f();
        let ms = t0.elapsed().as_millis();
        if best.as_ref().is_none_or(|(_, b)| ms < *b) {
            best = Some((p, ms));
        }
    }
    best.unwrap()
}

#[test]
#[cfg_attr(debug_assertions, ignore)]
fn one_line_change_in_8_mib_is_quick() {
    let line = format!("{}\n", "x".repeat(79));
    let a = line.repeat((8 * 1024 * 1024usize).div_ceil(80));
    let idx = a.len() / 2 / 80 * 80;
    let b = format!("{}changed\n{}", &a[..idx], &a[idx + 80..]);
    let (patch, ms) = timed(|| create_patch(FILE, &a, &b));
    assert!(ms < 500, "8 MiB one-line change: {ms} ms");
    assert_applies_both_ways("8 MiB one-line", &a, &b, &patch);
}

#[test]
#[cfg_attr(debug_assertions, ignore)]
fn big_middle_line_in_8_mib_stays_bounded() {
    let a = "ab\n".repeat((8 * 1024 * 1024usize).div_ceil(3));
    let b = format!("{}{}\n{}", &a[..3_000_000], "Z".repeat(400_000), &a[3_000_003..]);
    let (patch, ms) = timed(|| create_patch(FILE, &a, &b));
    assert!(ms < 500, "8 MiB with a 400 KB middle: {ms} ms");
    assert_applies_both_ways("400 KB middle", &a, &b, &patch);
}

#[test]
#[cfg_attr(debug_assertions, ignore)]
fn one_char_lines_with_one_change_are_quick() {
    for (mib, limit) in [(8usize, 500u128), (32, 1000)] {
        let n = mib * 1024 * 1024 / 2;
        let a = "a\n".repeat(n);
        let at = n / 2 * 2;
        let b = format!("{}b{}", &a[..at], &a[at + 1..]);
        let (patch, ms) = timed(|| create_patch(FILE, &a, &b));
        assert!(ms < limit, "{mib} MiB of one-character lines, one change: {ms} ms");
        assert_applies_both_ways("one-char lines", &a, &b, &patch);
    }
}

#[test]
#[cfg_attr(debug_assertions, ignore)]
fn replace_all_of_1_mb_is_within_300_ms() {
    let (a, b) = replace_all_texts();
    let (patch, ms) = timed(|| create_patch(FILE, &a, &b));
    assert!(ms < 300, "1 MB replace-all diff: {ms} ms");
    assert_eq!(patch.lines().filter(|l| l.starts_with("@@")).count(), 1);
}

// jsdiff's 100 ms timeout bounds a small but adversarial middle.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn adversarial_small_middle_is_bounded_by_the_timeout() {
    let (a, b) = adversarial(100_000);
    let (patch, ms) = timed(|| create_patch(FILE, &a, &b));
    assert!(ms < 300, "adversarial 200 KB middle: {ms} ms");
    assert_applies_both_ways("adversarial", &a, &b, &patch);
}

// A 2 MB adversarial middle is over the limit and never reaches jsdiff.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn adversarial_2_mb_middle_is_well_under_a_second() {
    let (a, b) = adversarial(1_000_000);
    assert!(Trim::new(&a, &b).over());
    let (patch, ms) = timed(|| create_patch(FILE, &a, &b));
    assert!(ms < 300, "adversarial 2 MB middle: {ms} ms");
    assert_applies_both_ways("adversarial 2 MB", &a, &b, &patch);
}
