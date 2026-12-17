//! Byte-identity checks for string blocks that are split many times at UTF-16 offsets. Only the
//! public Doc/Text/Update API and a read-only block walk are used, so these tests must keep
//! passing unchanged when the way a split converts a UTF-16 offset into a byte offset changes.

use crate::block::{Block, ClientID, ItemContent, ID};
use crate::updates::decoder::Decode;
use crate::{Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};
use std::collections::BTreeSet;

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

fn pin(doc: &Doc) -> (u64, u64) {
    let txn = doc.transact();
    let v1 = txn.encode_state_as_update_v1(&StateVector::default());
    let v2 = txn.encode_state_as_update_v2(&StateVector::default());
    (fnv1a64(&v1), fnv1a64(&v2))
}

fn sync(from: &Doc, to: &Doc) {
    let sv = to.transact().state_vector();
    let diff = from.transact().encode_diff_v1(&sv);
    to.transact_mut()
        .apply_update(Update::decode_v1(&diff).unwrap())
        .unwrap();
}

fn utf16_index(s: &str, byte_pos: usize) -> u32 {
    s[..byte_pos].encode_utf16().count() as u32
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

fn full_v1(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// Checks (b), (c) on the receiver; returns the pinned hashes.
fn finish(receiver: &Doc, others: &[&Doc]) -> (u64, u64) {
    assert_string_lens(receiver);
    for d in others {
        assert_string_lens(d);
    }
    let v1 = full_v1(receiver);
    let fresh = doc(9);
    fresh.get_or_insert_text("t");
    fresh
        .transact_mut()
        .apply_update(Update::decode_v1(&v1).unwrap())
        .unwrap();
    assert_eq!(full_v1(&fresh), v1);
    assert_eq!(text_of(&fresh), text_of(receiver));
    assert_string_lens(&fresh);
    pin(receiver)
}

fn alphabet_string(rng: &mut Rng, alphabet: &[char], n: usize) -> String {
    (0..n).map(|_| alphabet[rng.below(alphabet.len())]).collect()
}

fn distinct(rng: &mut Rng, count: usize, lo: u32, hi: u32) -> BTreeSet<u32> {
    let mut set = BTreeSet::new();
    while set.len() < count {
        set.insert(lo + rng.below((hi - lo) as usize) as u32);
    }
    set
}

/// Replaces every "foo" in `base` (inserted as a single block by A) with "barbaz" through B.
fn replace_all(base: &str, descending: bool) -> (u64, u64) {
    let a = doc(1);
    let b = doc(2);
    let ta = a.get_or_insert_text("t");
    let tb = b.get_or_insert_text("t");
    ta.insert(&mut a.transact_mut(), 0, base);
    sync(&a, &b);
    let idxs: Vec<u32> = base
        .match_indices("foo")
        .map(|(p, _)| utf16_index(base, p))
        .collect();
    assert_eq!(idxs.len(), 2000);
    {
        let mut txn = b.transact_mut();
        if descending {
            for &idx in idxs.iter().rev() {
                tb.remove_range(&mut txn, idx, 3);
                tb.insert(&mut txn, idx, "barbaz");
            }
        } else {
            for (k, &idx) in idxs.iter().enumerate() {
                let idx = idx + 3 * k as u32;
                tb.remove_range(&mut txn, idx, 3);
                tb.insert(&mut txn, idx, "barbaz");
            }
        }
    }
    sync(&b, &a);
    let expected = base.replace("foo", "barbaz");
    assert_eq!(text_of(&b), expected);
    assert_eq!(text_of(&a), expected);
    finish(&a, &[&b])
}

fn ascii_base() -> String {
    (0..2000)
        .map(|i| format!("{i:05} lorem ipsum dolor sit amet, consectetur foo adipiscing elit, sed do eiusmod tempor in\n"))
        .collect()
}

fn mixed_base() -> String {
    (0..2000)
        .map(|i| format!("{i:05} zażółć gęślą jaźń 中文 foo 😀 sit amet 𝄞 consectetur\n"))
        .collect()
}

const SURROGATE_ALPHABET: [char; 7] = ['a', 'b', ' ', 'é', '女', '😀', '𝄞'];

fn check(name: &str, got: (u64, u64), want: (u64, u64)) {
    eprintln!("PIN {name}: ({:#018x}, {:#018x})", got.0, got.1);
    assert_eq!(
        (format!("{:#018x}", got.0), format!("{:#018x}", got.1)),
        (format!("{:#018x}", want.0), format!("{:#018x}", want.1)),
        "pinned hashes differ for {name}"
    );
}

const T1: (u64, u64) = (0xee18baa317e05422, 0xcab870e239f1e1c8);
const T2: (u64, u64) = (0x8816969b41f5872e, 0x034c2b0bcb04af51);
const T3: (u64, u64) = (0xe8c937660541a862, 0xae43fe1f5880b6a6);
const T4: (u64, u64) = (0x481685d01ebe2f0a, 0x348865ee9089159f);
const T5: (u64, u64) = (0x2a96f21bbb85feee, 0x8721c88c4a61be5a);
const T5_TEXT: u64 = 0x7b2ad64d443723ae;
const T6: (u64, u64) = (0xdede64d21161fe70, 0xadec72409cbf59f2);
const T7: (u64, u64) = (0x90d29f0f82fb780c, 0xfe569d61b0394e6e);
const T8_V1: [u64; 6] = [
    0xa66cd71d4384120f,
    0xab701f8725455471,
    0xbf489bf26ce48896,
    0x80986c881efd748a,
    0xcfc0d3e977e0b3d6,
    0xad9753f6cacfa1f3,
];
const T8_V2: [u64; 6] = [
    0xf2d9a7e49b2997b7,
    0x1068f10457249466,
    0xa8482aeb9fdb033a,
    0x2d2401b5a675f8d0,
    0x0159961595e1245c,
    0x004295400101c576,
];

#[test]
fn long_ascii_block_replace_all_descending() {
    check("T1", replace_all(&ascii_base(), true), T1);
}

#[test]
fn long_ascii_block_replace_all_ascending() {
    check("T2", replace_all(&ascii_base(), false), T2);
}

#[test]
fn long_mixed_block_replace_all_descending() {
    check("T3", replace_all(&mixed_base(), true), T3);
}

#[test]
fn long_mixed_block_replace_all_ascending() {
    check("T4", replace_all(&mixed_base(), false), T4);
}

#[test]
fn surrogate_pair_delete_splits() {
    let a = doc(1);
    let ta = a.get_or_insert_text("t");
    let mut rng = Rng::new(11);
    let s = alphabet_string(&mut rng, &SURROGATE_ALPHABET, 4000);
    ta.insert(&mut a.transact_mut(), 0, &s);
    let l = text_len(&a);
    assert_eq!(l as usize, s.encode_utf16().count());
    let mut rng = Rng::new(12);
    let clocks = distinct(&mut rng, 400, 0, l);
    let mut u = Update::new();
    for c in &clocks {
        u.delete_set.insert(ID::new(ClientID::new(1), *c), 1);
    }
    a.transact_mut().apply_update(u).unwrap();
    assert_eq!(text_len(&a), l - 400);
    let text_hash = fnv1a64(text_of(&a).as_bytes());
    eprintln!("PIN T5_TEXT: {text_hash:#018x}");
    assert_eq!(format!("{text_hash:#018x}"), format!("{T5_TEXT:#018x}"));
    check("T5", finish(&a, &[]), T5);
}

fn insert_x(descending: bool) -> (u64, u64) {
    let a = doc(1);
    let b = doc(2);
    let ta = a.get_or_insert_text("t");
    let tb = b.get_or_insert_text("t");
    let mut rng = Rng::new(21);
    let s = alphabet_string(&mut rng, &SURROGATE_ALPHABET, 3000);
    ta.insert(&mut a.transact_mut(), 0, &s);
    sync(&a, &b);
    let len = text_len(&b);
    let mut rng = Rng::new(22);
    let idxs = distinct(&mut rng, 300, 1, len);
    {
        let mut txn = b.transact_mut();
        if descending {
            for &idx in idxs.iter().rev() {
                tb.insert(&mut txn, idx, "x");
            }
        } else {
            for (k, &idx) in idxs.iter().enumerate() {
                tb.insert(&mut txn, idx + k as u32, "x");
            }
        }
    }
    sync(&b, &a);
    assert_eq!(text_of(&a), text_of(&b));
    assert_eq!(text_len(&a), len + 300);
    finish(&a, &[&b])
}

#[test]
fn surrogate_pair_insert_splits_descending() {
    check("T6", insert_x(true), T6);
}

#[test]
fn surrogate_pair_insert_splits_ascending() {
    check("T7", insert_x(false), T7);
}

#[test]
fn random_split_edits() {
    let mut v1s = [0u64; 6];
    let mut v2s = [0u64; 6];
    for seed in 1..=6u64 {
        let alphabet: &[char] = match seed {
            1 | 2 => &['a', 'b', 'c', ' ', '\n'],
            3 | 4 => &['a', 'é', 'ж', '€', '女'],
            _ => &['a', 'é', '女', '😀', '𝄞'],
        };
        let a = doc(1);
        let b = doc(2);
        let ta = a.get_or_insert_text("t");
        let tb = b.get_or_insert_text("t");
        let mut rng = Rng::new(seed);
        let s = alphabet_string(&mut rng, alphabet, 20_000);
        ta.insert(&mut a.transact_mut(), 0, &s);
        sync(&a, &b);
        {
            let mut txn = b.transact_mut();
            for _ in 0..500 {
                let len = tb.len(&txn) as usize;
                if rng.below(2) == 0 {
                    let n = 1 + rng.below(4);
                    let ins = alphabet_string(&mut rng, alphabet, n);
                    let idx = rng.below(len + 1) as u32;
                    tb.insert(&mut txn, idx, &ins);
                } else {
                    let n = 1 + rng.below(4);
                    let idx = rng.below(len - n + 1) as u32;
                    tb.remove_range(&mut txn, idx, n as u32);
                }
            }
        }
        sync(&b, &a);
        assert_eq!(text_of(&a), text_of(&b));
        let (h1, h2) = finish(&a, &[&b]);
        v1s[seed as usize - 1] = h1;
        v2s[seed as usize - 1] = h2;
    }
    eprintln!("PIN T8_V1: {v1s:#018x?}");
    eprintln!("PIN T8_V2: {v2s:#018x?}");
    assert_eq!(v1s, T8_V1, "pinned v1 hashes differ for T8");
    assert_eq!(v2s, T8_V2, "pinned v2 hashes differ for T8");
}
