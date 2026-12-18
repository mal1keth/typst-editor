//! Frozen checks for two cost fixes in the block store: squashing a long run of chained one-char
//! items at commit, and cutting a string block inside a surrogate pair.
//!
//! `pin` holds byte-identity tests (state hashes, block counts, texts) that were recorded on the
//! code before the fixes and must keep passing unchanged. `bound` holds allocation-metered tests
//! that fail while either operation copies quadratically or copies the whole block.

use crate::block::{Block, ClientID, ItemContent};
use crate::inspect::Inspect;
use crate::updates::decoder::Decode;
use crate::{Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

mod meter {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    pub struct Meter;

    thread_local! {
        static LIVE: Cell<isize> = const { Cell::new(0) };
        static PEAK: Cell<isize> = const { Cell::new(0) };
        static TOTAL: Cell<usize> = const { Cell::new(0) };
    }

    fn grew(n: usize) {
        let v = LIVE.with(|l| {
            let v = l.get() + n as isize;
            l.set(v);
            v
        });
        PEAK.with(|p| {
            if v > p.get() {
                p.set(v)
            }
        });
        TOTAL.with(|t| t.set(t.get() + n));
    }

    fn shrank(n: usize) {
        LIVE.with(|l| l.set(l.get() - n as isize));
    }

    unsafe impl GlobalAlloc for Meter {
        unsafe fn alloc(&self, l: Layout) -> *mut u8 {
            let p = unsafe { System.alloc(l) };
            if !p.is_null() {
                grew(l.size());
            }
            p
        }

        unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
            let p = unsafe { System.alloc_zeroed(l) };
            if !p.is_null() {
                grew(l.size());
            }
            p
        }

        unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
            unsafe { System.dealloc(p, l) };
            shrank(l.size());
        }

        unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
            let q = unsafe { System.realloc(p, l, new) };
            if !q.is_null() {
                shrank(l.size());
                grew(new);
            }
            q
        }
    }

    /// Runs `f` on this thread. Returns its result, the peak of this thread's live heap bytes above
    /// the level at the start, and the bytes allocated meanwhile (allocations and reallocations, by
    /// their new size).
    pub fn measure<T>(f: impl FnOnce() -> T) -> (T, usize, usize) {
        let start = LIVE.with(|l| l.get());
        PEAK.with(|p| p.set(start));
        let t0 = TOTAL.with(|t| t.get());
        let r = f();
        let peak = PEAK.with(|p| p.get()) - start;
        let total = TOTAL.with(|t| t.get()) - t0;
        (r, peak.max(0) as usize, total)
    }
}

#[global_allocator]
static METER: meter::Meter = meter::Meter;

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// Uniform-ish value in `0..n` (n > 0).
    fn below(&mut self, n: usize) -> usize {
        ((self.next() >> 11) % n as u64) as usize
    }
}

fn doc(client: u64) -> Doc {
    Doc::with_options(Options {
        client_id: ClientID::new(client),
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

fn doc_skip_gc(client: u64) -> Doc {
    Doc::with_options(Options {
        client_id: ClientID::new(client),
        offset_kind: OffsetKind::Utf16,
        skip_gc: true,
        ..Options::default()
    })
}

fn assert_string_lens(doc: &Doc) {
    let txn = doc.transact();
    for (_, list) in txn.store().blocks.iter() {
        for block in list.iter() {
            if let Block::Item(item) = block.as_ref() {
                if let ItemContent::String(s) = &item.content {
                    assert_eq!(
                        item.len,
                        s.as_str().encode_utf16().count() as u32,
                        "item length does not match its string"
                    );
                }
            }
        }
    }
}

fn full_v1(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// The fnv1a64 hashes of the full-state v1 and v2 encodings.
fn pin(doc: &Doc) -> (u64, u64) {
    let txn = doc.transact();
    let v1 = txn.encode_state_as_update_v1(&StateVector::default());
    let v2 = txn.encode_state_as_update_v2(&StateVector::default());
    (fnv1a64(&v1), fnv1a64(&v2))
}

fn text_of(doc: &Doc) -> String {
    let t = doc.get_or_insert_text("t");
    let txn = doc.transact();
    t.get_string(&txn)
}

fn text_len(doc: &Doc) -> u32 {
    let t = doc.get_or_insert_text("t");
    let txn = doc.transact();
    t.len(&txn)
}

fn client_len(doc: &Doc, client: u64) -> usize {
    doc.transact().client_len(client)
}

/// Sum of the UTF-8 lengths of all string blocks of `client`.
fn utf8_sum(doc: &Doc, client: u64) -> u64 {
    let txn = doc.transact();
    (0..txn.client_len(client))
        .map(|i| txn.block_at(client, i).unwrap().utf8_len as u64)
        .sum()
}

/// Round-trips the full v1 state into a fresh doc and checks it re-encodes identically; returns
/// the pinned hashes of `receiver`.
fn finish(receiver: &Doc) -> (u64, u64) {
    assert_string_lens(receiver);
    let v1 = full_v1(receiver);
    let fresh = if receiver.skip_gc() {
        doc_skip_gc(99)
    } else {
        doc(99)
    };
    fresh
        .transact_mut()
        .apply_update(Update::decode_v1(&v1).unwrap())
        .unwrap();
    let again = full_v1(&fresh);
    assert!(
        again == v1,
        "round trip changed the encoding ({} bytes, then {} bytes, first difference at {:?})",
        v1.len(),
        again.len(),
        v1.iter().zip(again.iter()).position(|(a, b)| a != b)
    );
    assert_string_lens(&fresh);
    pin(receiver)
}

fn apply(doc: &Doc, update: &[u8]) {
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).unwrap())
        .unwrap();
}

/// Writes a var-uint.
fn vu(out: &mut Vec<u8>, mut n: u64) {
    while n > 0x7f {
        out.push((n & 0x7f) as u8 | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}

/// A string item with origin and right origin.
fn str_item(u: &mut Vec<u8>, origin: (u64, u64), right: (u64, u64), s: &str) {
    u.push(0xC4);
    vu(u, origin.0);
    vu(u, origin.1);
    vu(u, right.0);
    vu(u, right.1);
    vu(u, s.len() as u64);
    u.extend_from_slice(s.as_bytes());
}

/// A deleted item with origin and right origin.
fn del_item(u: &mut Vec<u8>, origin: (u64, u64), right: (u64, u64), len: u64) {
    u.push(0xC1);
    vu(u, origin.0);
    vu(u, origin.1);
    vu(u, right.0);
    vu(u, right.1);
    vu(u, len);
}

/// Text "Hello world" by client 1 in root "t" (one block, clocks 0..=10).
fn hello() -> Doc {
    let d = doc(1);
    let t = d.get_or_insert_text("t");
    t.insert(&mut d.transact_mut(), 0, "Hello world");
    d
}

/// The section body (without the section header) of items `from..to` of the `n`-item run of client
/// `c`: one-char 'x' items, item 0 has origin (s, 4), item j origin (c, j - 1); right origin (s, 5).
fn run_items(u: &mut Vec<u8>, s: u64, c: u64, from: u64, to: u64) {
    for j in from..to {
        let origin = if j == 0 { (s, 4) } else { (c, j - 1) };
        str_item(u, origin, (s, 5), "x");
    }
}

/// One v1 update with one section: `n` one-char 'x' items of client `c` from clock 0; item 0 has
/// origin (s, 4), item j origin (c, j - 1); all have right origin (s, 5). One mergeable run.
fn chained_run(s: u64, c: u64, n: u64) -> Vec<u8> {
    chained_range(s, c, 0, n)
}

/// Items `from..to` of the run of `chained_run`, as one update whose section starts at clock `from`.
fn chained_range(s: u64, c: u64, from: u64, to: u64) -> Vec<u8> {
    let mut u = Vec::new();
    vu(&mut u, 1);
    vu(&mut u, to - from);
    vu(&mut u, c);
    vu(&mut u, from);
    run_items(&mut u, s, c, from, to);
    vu(&mut u, 0);
    u
}

/// Reports the hashes and counts of a test, then compares them with the pinned values.
fn check_all(name: &str, got: &[u64], want: &[u64]) {
    let shown: Vec<String> = got.iter().map(|v| format!("{v:#018x}")).collect();
    eprintln!("PIN {name}: [{}]", shown.join(", "));
    assert_eq!(got, want, "pinned values differ for {name}");
}

fn hashes(p: (u64, u64)) -> [u64; 2] {
    [p.0, p.1]
}

/// A delete-set-only v1 update for client `client`.
fn delete_update(client: u64, ranges: &[(u64, u64)]) -> Vec<u8> {
    let mut u = Vec::new();
    vu(&mut u, 0);
    vu(&mut u, 1);
    vu(&mut u, client);
    vu(&mut u, ranges.len() as u64);
    for &(clock, len) in ranges {
        vu(&mut u, clock);
        vu(&mut u, len);
    }
    u
}

/// One update from client 2 with one-char 'x' items, item i having origin (1, o_i) and right origin
/// (1, o_i + 1) and clocks continuing from `clock0`.
fn cut_items_update(clock0: u64, origins: &[u64]) -> Vec<u8> {
    let mut u = Vec::new();
    vu(&mut u, 1);
    vu(&mut u, origins.len() as u64);
    vu(&mut u, 2);
    vu(&mut u, clock0);
    for &o in origins {
        str_item(&mut u, (1, o), (1, o + 1), "x");
    }
    vu(&mut u, 0);
    u
}

fn emoji_doc(n: usize) -> Doc {
    let d = doc(1);
    let t = d.get_or_insert_text("t");
    t.insert(&mut d.transact_mut(), 0, &"😀".repeat(n));
    d
}

mod pin {
    use super::*;
    use crate::types::ToJson;
    use crate::{Any, Array, Map};

    const CHAINED_RUN_STRINGS: &[u64] =
        &[0x0000000000000001, 0x555ff5ac512afffa, 0x06f7a9767ab94454];
    const CHAINED_RUN_MIXED_ITEMS: &[u64] = &[
        0x0000000000000001,
        0xb635937eef6bc66e,
        0x259352d87df27f38,
        0xfd5d9f0e838a136c,
    ];
    const CHAINED_RUN_WITH_BREAKS: &[u64] = &[
        0x509ca48bef17f366,
        0x0000000000000005,
        0x0000000000000001,
        0x58737d58c3e86a75,
        0x014f77e66a64887e,
    ];
    const CHAINED_RUN_TWO_FRAMES: &[u64] = &[
        0x0000000000000001,
        0xf3c0d06f11b0af1a,
        0xaabe7681e7c73b25,
        0x0000000000000001,
        0x555ff5ac512afffa,
        0x06f7a9767ab94454,
    ];
    const LOCAL_TYPING_ONE_TXN: &[u64] = &[
        0x539e5a12a821b2d9,
        0x0000000000000003,
        0x5e9f67c6b348385b,
        0x4f661a8f6fa142c3,
    ];
    const ARRAY_RUNS: &[u64] = &[
        0x5c449f695f816fb6,
        0x0000000000000001,
        0x1f8e89db24d3dfa3,
        0xc56bcde7912cfe34,
    ];
    const MAP_OVERWRITES: &[u64] = &[
        0x0000000000000150,
        0xa70118435e8d823e,
        0x2e82d1c9bfc5cc76,
        0x000000000000014f,
        0x7dfef2e3fd0ac114,
        0x79cc9c92666f248e,
        0x0000000000000154,
        0xee7c2c706421f379,
        0x4488b4fc0547224c,
        0x0000000000000150,
        0x7a98a6dba0936fac,
        0xf14eb572a9be3374,
        0x000000000000014f,
        0x4caa5958293b2968,
        0xaa1d489ef1e1e5a4,
        0x0000000000000154,
        0xd8717a0bac35afbb,
        0x3af258bc25ded523,
    ];
    const DELETED_RUNS: &[u64] = &[
        0x0000000000000005,
        0x348a18d2b556fadd,
        0x3ebc2472833bca74,
        0x0000000000000005,
        0x493059b6b9e4cae9,
        0xe8ebb541859767ce,
    ];
    const SURROGATE_CUTS_ASCENDING: &[u64] = &[
        0x106b5c03e3b5abc5,
        0x0000000000001c20,
        0x0000000000000321,
        0xb939de0225388858,
        0xee3c648fa6e6ade1,
    ];
    const SURROGATE_CUTS_DESCENDING: &[u64] = &[
        0xad572a2167c7d221,
        0x0000000000002198,
        0x000000000000012d,
        0x4db49f740def30c7,
        0xba76b0e52573848e,
    ];
    const SURROGATE_CUTS_RANDOM: &[u64] = &[
        0x14b4cff6a09dc131,
        0x0000000000000636,
        0x0000000000000093,
        0x9c9c7a57501bf3cc,
        0x33cdfecdc96c51ea,
    ];

    #[test]
    fn chained_run_strings() {
        let d = hello();
        apply(&d, &chained_run(1, 9, 3000));
        let want = format!("Hello{} world", "x".repeat(3000));
        assert_eq!(text_of(&d), want);
        {
            let txn = d.transact();
            assert_eq!(txn.client_len(9), 1);
            assert_eq!(txn.block_at(9, 0).unwrap().len, 3000);
        }
        let mut got = vec![client_len(&d, 9) as u64];
        got.extend(hashes(finish(&d)));
        check_all("chained_run_strings", &got, CHAINED_RUN_STRINGS);
    }

    fn mixed_string(j: u64) -> &'static str {
        if j % 7 == 3 {
            "😀"
        } else if j % 3 == 1 {
            "é"
        } else if j % 11 == 5 {
            "abc"
        } else {
            "x"
        }
    }

    #[test]
    fn chained_run_mixed_items() {
        let d = hello();
        let mut u = Vec::new();
        vu(&mut u, 1);
        vu(&mut u, 3000);
        vu(&mut u, 9);
        vu(&mut u, 0);
        let mut clock = 0u64;
        let mut expect = String::from("Hello");
        for j in 0..3000u64 {
            let s = mixed_string(j);
            let origin = if j == 0 { (1, 4) } else { (9, clock - 1) };
            str_item(&mut u, origin, (1, 5), s);
            clock += s.encode_utf16().count() as u64;
            expect.push_str(s);
        }
        expect.push_str(" world");
        vu(&mut u, 0);
        apply(&d, &u);
        assert_eq!(text_of(&d), expect);
        assert_eq!(client_len(&d, 9), 1);
        assert_string_lens(&d);
        let mut got = vec![client_len(&d, 9) as u64, fnv1a64(expect.as_bytes())];
        got.extend(hashes(finish(&d)));
        check_all("chained_run_mixed_items", &got, CHAINED_RUN_MIXED_ITEMS);
    }

    #[test]
    fn chained_run_with_breaks() {
        let d = hello();
        let mut u = Vec::new();
        vu(&mut u, 2);
        vu(&mut u, 3000);
        vu(&mut u, 9);
        vu(&mut u, 0);
        for j in 0..3000u64 {
            let origin = if j == 0 { (1, 4) } else { (9, j - 1) };
            if j == 1000 || j == 2000 {
                del_item(&mut u, origin, (1, 5), 1);
            } else {
                str_item(&mut u, origin, (1, 5), "x");
            }
        }
        vu(&mut u, 1);
        vu(&mut u, 10);
        vu(&mut u, 0);
        str_item(&mut u, (9, 2499), (1, 5), "y");
        vu(&mut u, 0);
        apply(&d, &u);
        let text = text_of(&d);
        assert_string_lens(&d);
        let mut got = vec![
            fnv1a64(text.as_bytes()),
            client_len(&d, 9) as u64,
            client_len(&d, 10) as u64,
        ];
        got.extend(hashes(finish(&d)));
        check_all("chained_run_with_breaks", &got, CHAINED_RUN_WITH_BREAKS);
    }

    #[test]
    fn chained_run_two_frames() {
        let d = hello();
        let mut got = Vec::new();
        apply(&d, &chained_range(1, 9, 0, 1500));
        got.push(client_len(&d, 9) as u64);
        got.extend(hashes(finish(&d)));
        apply(&d, &chained_range(1, 9, 1500, 3000));
        let want = format!("Hello{} world", "x".repeat(3000));
        assert_eq!(text_of(&d), want);
        {
            let txn = d.transact();
            assert_eq!(txn.client_len(9), 1);
            assert_eq!(txn.block_at(9, 0).unwrap().len, 3000);
        }
        got.push(client_len(&d, 9) as u64);
        got.extend(hashes(finish(&d)));
        check_all("chained_run_two_frames", &got, CHAINED_RUN_TWO_FRAMES);
    }

    #[test]
    fn local_typing_one_txn() {
        let d = doc(1);
        let t = d.get_or_insert_text("t");
        {
            let mut txn = d.transact_mut();
            for i in 0..2000u32 {
                let s = if i % 9 == 4 {
                    "😀"
                } else if i % 5 == 2 {
                    "é"
                } else {
                    "x"
                };
                let end = t.len(&txn);
                t.insert(&mut txn, end, s);
            }
        }
        {
            let mut txn = d.transact_mut();
            for i in 0..500u32 {
                t.insert(&mut txn, 1000 + i, "y");
            }
        }
        let text = text_of(&d);
        assert_eq!(text_len(&d), text.encode_utf16().count() as u32);
        let mut got = vec![fnv1a64(text.as_bytes()), client_len(&d, 1) as u64];
        got.extend(hashes(finish(&d)));
        check_all("local_typing_one_txn", &got, LOCAL_TYPING_ONE_TXN);
    }

    #[test]
    fn array_runs() {
        let d = doc(1);
        let a = d.get_or_insert_array("a");
        {
            let mut txn = d.transact_mut();
            for i in 0..2000u32 {
                match i % 3 {
                    0 => {
                        a.push_back(&mut txn, i as f64);
                    }
                    1 => {
                        a.push_back(&mut txn, format!("s{i}"));
                    }
                    _ => {
                        a.push_back(&mut txn, i % 2 == 0);
                    }
                }
            }
        }
        let d2 = doc(2);
        let a2 = d2.get_or_insert_array("a");
        apply(&d2, &full_v1(&d));
        assert_eq!(a.to_json(&d.transact()), a2.to_json(&d2.transact()));
        assert_eq!(full_v1(&d), full_v1(&d2));
        let json = a.to_json(&d.transact());
        let mut got = vec![
            fnv1a64(format!("{json:?}").as_bytes()),
            client_len(&d, 1) as u64,
        ];
        got.extend(hashes(finish(&d)));
        check_all("array_runs", &got, ARRAY_RUNS);
    }

    fn map_variant(d: Doc) -> Vec<u64> {
        let m = d.get_or_insert_map("m");
        {
            let mut txn = d.transact_mut();
            for i in 0..500u32 {
                m.insert(&mut txn, "k", i as f64);
                if i % 3 == 0 {
                    m.insert(&mut txn, "j", format!("j{i}"));
                }
            }
        }
        {
            let mut txn = d.transact_mut();
            for i in 500..600u32 {
                m.insert(&mut txn, "k", i as f64);
            }
        }
        let (k, j) = {
            let txn = d.transact();
            (
                m.get(&txn, "k").unwrap().to_json(&txn),
                m.get(&txn, "j").unwrap().to_json(&txn),
            )
        };
        assert_eq!(k, Any::from(599.0));
        assert_eq!(j, Any::from("j498".to_string()));
        let d2 = if d.skip_gc() { doc_skip_gc(2) } else { doc(2) };
        let m2 = d2.get_or_insert_map("m");
        apply(&d2, &full_v1(&d));
        {
            let txn = d2.transact();
            assert_eq!(m2.get(&txn, "k").unwrap().to_json(&txn), k);
            assert_eq!(m2.get(&txn, "j").unwrap().to_json(&txn), j);
        }
        {
            let (a, b) = (full_v1(&d), full_v1(&d2));
            assert!(
                a == b,
                "sync changed the encoding ({} bytes, then {} bytes, first difference at {:?})",
                a.len(),
                b.len(),
                a.iter().zip(b.iter()).position(|(x, y)| x != y)
            );
        }
        let mut got = vec![client_len(&d, 1) as u64];
        got.extend(hashes(finish(&d)));
        // overwrite the key a few times and delete it in the same transaction (the last item is
        // deleted and joins the deleted run to its left, and the map entry must follow), then
        // write it again
        {
            let mut txn = d.transact_mut();
            for i in 0..5u32 {
                m.insert(&mut txn, "k", 1000.0 + i as f64);
            }
            m.remove(&mut txn, "k");
        }
        assert!(m.get(&d.transact(), "k").is_none());
        got.push(client_len(&d, 1) as u64);
        got.extend(hashes(finish(&d)));
        {
            let mut txn = d.transact_mut();
            // other items first, so that nothing can rely on the old item's memory
            for i in 0..4u32 {
                m.insert(&mut txn, format!("z{i}"), i as f64);
            }
            m.insert(&mut txn, "k", 2000.0f64);
        }
        {
            let txn = d.transact();
            assert_eq!(m.get(&txn, "k").unwrap().to_json(&txn), Any::from(2000.0));
        }
        got.push(client_len(&d, 1) as u64);
        got.extend(hashes(finish(&d)));
        got
    }

    #[test]
    fn map_overwrites() {
        let mut got = map_variant(doc(1));
        got.extend(map_variant(doc_skip_gc(1)));
        check_all("map_overwrites", &got, MAP_OVERWRITES);
    }

    fn deleted_variant(d: Doc) -> Vec<u64> {
        let t = d.get_or_insert_text("t");
        {
            let mut txn = d.transact_mut();
            for _ in 0..1000 {
                let end = t.len(&txn);
                t.insert(&mut txn, end, "x");
            }
        }
        t.remove_range(&mut d.transact_mut(), 100, 800);
        t.remove_range(&mut d.transact_mut(), 50, 10);
        assert_eq!(text_of(&d), "x".repeat(190));
        let mut got = vec![client_len(&d, 1) as u64];
        got.extend(hashes(finish(&d)));
        got
    }

    #[test]
    fn deleted_runs() {
        let mut got = deleted_variant(doc(1));
        got.extend(deleted_variant(doc_skip_gc(1)));
        check_all("deleted_runs", &got, DELETED_RUNS);
    }

    fn cut_result(d: &Doc) -> Vec<u64> {
        assert_string_lens(d);
        let mut got = vec![
            fnv1a64(text_of(d).as_bytes()),
            utf8_sum(d, 1),
            client_len(d, 1) as u64,
        ];
        got.extend(hashes(finish(d)));
        got
    }

    #[test]
    fn surrogate_cuts_ascending() {
        let d = emoji_doc(2000);
        let ranges: Vec<(u64, u64)> = (0..400u64).map(|j| (4 * j + 1, 2)).collect();
        apply(&d, &delete_update(1, &ranges));
        check_all(
            "surrogate_cuts_ascending",
            &cut_result(&d),
            SURROGATE_CUTS_ASCENDING,
        );
    }

    #[test]
    fn surrogate_cuts_descending() {
        let d = emoji_doc(2000);
        let origins: Vec<u64> = (0..300u64).map(|i| 2 * (1999 - 6 * i)).collect();
        apply(&d, &cut_items_update(0, &origins));
        check_all(
            "surrogate_cuts_descending",
            &cut_result(&d),
            SURROGATE_CUTS_DESCENDING,
        );
    }

    #[test]
    fn surrogate_cuts_random() {
        let mut rng = Rng::new(31);
        let alphabet = ['a', 'é', '中', '😀', '😀', '😀'];
        let s: String = (0..600)
            .map(|_| alphabet[rng.below(alphabet.len())])
            .collect();
        let n1 = s.encode_utf16().count();
        let d = doc(1);
        let t = d.get_or_insert_text("t");
        t.insert(&mut d.transact_mut(), 0, &s);
        let mut c2 = 0u64;
        for frame in 0..6 {
            if frame % 2 == 0 {
                // 20 non-overlapping ranges, one in each slot of the clock space
                let slot = n1 / 20;
                let ranges: Vec<(u64, u64)> = (0..20)
                    .map(|k| {
                        let start = k * slot + rng.below(slot - 4);
                        (start as u64, 1 + rng.below(4) as u64)
                    })
                    .collect();
                apply(&d, &delete_update(1, &ranges));
            } else {
                let mut u = Vec::new();
                vu(&mut u, 1);
                vu(&mut u, 20);
                vu(&mut u, 2);
                vu(&mut u, c2);
                for _ in 0..20 {
                    let at = 1 + rng.below(n1 - 1) as u64;
                    str_item(&mut u, (1, at - 1), (1, at), "x");
                }
                vu(&mut u, 0);
                apply(&d, &u);
                c2 += 20;
            }
        }
        check_all(
            "surrogate_cuts_random",
            &cut_result(&d),
            SURROGATE_CUTS_RANDOM,
        );
    }

    /// The expected (left, right) strings of cutting `s` at UTF-16 offset `off`.
    fn reference(s: &str, off: usize) -> (String, String) {
        let mut units = 0;
        for (b, ch) in s.char_indices() {
            if units == off {
                return (s[..b].to_string(), s[b..].to_string());
            }
            let w = ch.len_utf16();
            if off < units + w {
                return (
                    format!("{}\u{FFFD}", &s[..b]),
                    format!("\u{FFFD}{}", &s[b + ch.len_utf8()..]),
                );
            }
            units += w;
        }
        (s.to_string(), String::new())
    }

    fn str_of(c: &ItemContent) -> String {
        match c {
            ItemContent::String(s) => s.as_str().to_string(),
            _ => panic!("not a string"),
        }
    }

    #[test]
    fn splice_every_offset() {
        let long = "😀".repeat(40);
        let mixed = format!("{}{}", "x".repeat(20), "😀".repeat(20));
        let cases = [
            "😀",
            "😀😀",
            "a😀",
            "😀a",
            "ab😀cd😀😀ef",
            "é😀中😀",
            long.as_str(),
            mixed.as_str(),
        ];
        for s in cases {
            let len16 = s.encode_utf16().count();
            for off in 0..=len16 {
                let (want_l, want_r) = reference(s, off);
                let mut c = ItemContent::String(s.into());
                let r = c.splice_item(off, OffsetKind::Utf16, len16 as u32).unwrap();
                assert_eq!(
                    (str_of(&c), str_of(&r)),
                    (want_l.clone(), want_r.clone()),
                    "{s:?} at {off}"
                );

                let mut c0 = ItemContent::String(format!("pp{s}").as_str().into());
                let mut c = c0
                    .splice_item(2, OffsetKind::Utf16, (len16 + 2) as u32)
                    .unwrap();
                let r = c.splice_item(off, OffsetKind::Utf16, len16 as u32).unwrap();
                assert_eq!(
                    (str_of(&c), str_of(&r)),
                    (want_l, want_r),
                    "dead prefix {s:?} at {off}"
                );
            }
        }
    }
}

mod bound {
    use super::*;

    fn apply_measured(d: &Doc, u: &[u8]) -> (usize, usize) {
        let (_, peak, total) = meter::measure(|| {
            let mut txn = d.transact_mut();
            txn.apply_update(Update::decode_v1(u).unwrap()).unwrap();
        });
        (peak, total)
    }

    #[test]
    fn chained_run_copies_linearly() {
        let mut totals = Vec::new();
        for n in [5_000u64, 20_000] {
            let d = hello();
            let u = chained_run(1, 9, n);
            let (peak, total) = apply_measured(&d, &u);
            eprintln!("chained_run n={n}: peak={peak} total={total}");
            assert_eq!(text_len(&d) as u64, n + 11);
            totals.push((peak, total));
        }
        let (peak, total) = totals[1];
        assert!(
            total < 32 << 20,
            "total allocated {} bytes for n=20000",
            total
        );
        assert!(peak < 32 << 20, "peak live {} bytes for n=20000", peak);
        let ratio = totals[1].1 as f64 / totals[0].1 as f64;
        eprintln!("chained_run total ratio 20000/5000 = {ratio}");
        assert!(ratio < 6.0, "total grows by {} for 4x the items", ratio);
    }

    #[test]
    fn surrogate_cuts_ascending_copy_the_smaller_side() {
        let d = emoji_doc(500_000);
        let ranges: Vec<(u64, u64)> = (0..200u64).map(|j| (4 * j + 1, 2)).collect();
        let (peak, total) = apply_measured(&d, &delete_update(1, &ranges));
        eprintln!("surrogate_cuts_ascending: peak={peak} total={total}");
        assert!(total < 4 << 20, "total allocated {} bytes", total);
    }

    #[test]
    fn surrogate_cuts_descending_copy_the_smaller_side() {
        let d = emoji_doc(500_000);
        let origins: Vec<u64> = (0..200u64).map(|i| 2 * (499_999 - 7 * i)).collect();
        let (peak, total) = apply_measured(&d, &cut_items_update(0, &origins));
        eprintln!("surrogate_cuts_descending: peak={peak} total={total}");
        assert!(total < 4 << 20, "total allocated {} bytes", total);
    }
}
