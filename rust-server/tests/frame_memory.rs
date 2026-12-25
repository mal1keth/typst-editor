//! The memory ledger covers what one update frame needs while it is admitted: a counting allocator measures the peak
//! while a frame is parsed and admitted exactly as the document actor does. The charge is 8x a v2 frame (D-117) or
//! 4 x 8 = 32x a v3 frame (D-222), plus what the scan and the estimate report to the meter (D-215).

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

use typst_editor_server::config::Config;
use typst_editor_server::ws::limits::Limits;
use typst_editor_server::ws::protocol::{parse_client_frame, ClientFrame};
use typst_editor_server::ws::scan::KnownDeletes;
use typst_editor_server::ws::validate::{self, Owners, Verdict};
use typst_editor_server::ws::wire::{encode_frame, parse_update_frame};
use yrs::block::ClientID;
use yrs::updates::decoder::Decode;
use yrs::{Doc, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

static CUR: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

struct Counting;

fn add(n: usize) {
    let now = CUR.fetch_add(n, SeqCst) + n;
    PEAK.fetch_max(now, SeqCst);
}

// SAFETY: every call forwards to `System`; the counters only observe sizes.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            add(l.size());
        }
        p
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc_zeroed(l) };
        if !p.is_null() {
            add(l.size());
        }
        p
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        let q = unsafe { System.realloc(p, l, new) };
        if !q.is_null() {
            if new >= l.size() {
                add(new - l.size());
            } else {
                CUR.fetch_sub(l.size() - new, SeqCst);
            }
        }
        q
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe { System.dealloc(p, l) };
        CUR.fetch_sub(l.size(), SeqCst);
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// Peak bytes allocated above the level at the start while `f` runs.
fn measure<R>(f: impl FnOnce() -> R) -> (usize, R) {
    let start = CUR.load(SeqCst);
    PEAK.store(start, SeqCst);
    let r = f();
    (PEAK.load(SeqCst).saturating_sub(start), r)
}

/// The client the server writes as.
const SERVER: u64 = 1_000_000;

fn new_doc(client: u64) -> Doc {
    Doc::with_options(Options { client_id: ClientID::new(client), offset_kind: OffsetKind::Utf16, ..Options::default() })
}

/// The document of client 7 after `n` inserts of "ab", all in the first 2,000 characters: an insert walks the text to
/// its place, so spreading them over the whole text would take a minute.
fn typed(n: u64) -> Doc {
    let tab = new_doc(7);
    let t = tab.get_or_insert_text("content");
    for i in 0..n {
        let mut txn = tab.transact_mut();
        let len = u64::from(t.len(&txn)).min(2_000);
        t.insert(&mut txn, ((i * 7919) % (len + 1)) as u32, "ab");
    }
    tab
}

fn state(tab: &Doc) -> Vec<u8> {
    tab.transact().encode_state_as_update_v1(&StateVector::default())
}

/// A server document holding `update` (or nothing).
fn server_with(update: Option<&[u8]>) -> Doc {
    let doc = new_doc(SERVER);
    let _ = doc.get_or_insert_text("content");
    if let Some(u) = update {
        doc.transact_mut().apply_update(Update::decode_v1(u).unwrap()).unwrap();
    }
    doc
}

fn json_frame(data: &[u8]) -> String {
    let mut s = String::with_capacity(data.len() * 4 + 40);
    s.push_str("{\"type\":\"update\",\"data\":[");
    for (i, b) in data.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&b.to_string());
    }
    s.push_str("],\"seq\":1}");
    s
}

fn varuint(mut n: u64, out: &mut Vec<u8>) {
    while n > 0x7f {
        out.push(0x80 | (n & 0x7f) as u8);
        n >>= 7;
    }
    out.push(n as u8);
}

/// The v1 encoding of an update: per client its structs, encoded, all from clock 0; then the delete ranges per client.
fn update(structs: &[(u64, Vec<Vec<u8>>)], ranges: &[(u64, Vec<(u64, u64)>)]) -> Vec<u8> {
    let mut v = Vec::new();
    varuint(structs.len() as u64, &mut v);
    for (client, list) in structs {
        varuint(list.len() as u64, &mut v);
        varuint(*client, &mut v);
        v.push(0);
        v.extend(list.concat());
    }
    varuint(ranges.len() as u64, &mut v);
    for (client, list) in ranges {
        varuint(*client, &mut v);
        varuint(list.len() as u64, &mut v);
        for (clock, len) in list {
            varuint(*clock, &mut v);
            varuint(*len, &mut v);
        }
    }
    v
}

/// A deleted one-character item between two characters of the server's text, or only after one.
fn item(origin: u64, right_origin: Option<u64>) -> Vec<u8> {
    let mut v = vec![if right_origin.is_some() { 0xc1 } else { 0x81 }];
    for clock in [Some(origin), right_origin].into_iter().flatten() {
        varuint(SERVER, &mut v);
        varuint(clock, &mut v);
    }
    v.push(1);
    v
}

/// `n` four-byte structs of one client (origin client 1, origin clock 0, len 1).
fn adversarial(n: u64) -> Vec<u8> {
    update(&[(1, vec![vec![0x81, 1, 0, 1]; n as usize])], &[])
}

/// A text of `n` blocks "ab" that never merge: each is typed before the last.
fn blocks(n: u64) -> Vec<u8> {
    let doc = new_doc(SERVER);
    let t = doc.get_or_insert_text("content");
    for _ in 0..n {
        t.insert(&mut doc.transact_mut(), 0, "ab");
    }
    state(&doc)
}

/// Admit `data` against `server` as the actor does; also the bytes reported to the meter.
fn admit(server: &Doc, data: &[u8], limits: &Limits, owners: &Owners) -> (Verdict, u64) {
    let txn = server.transact();
    let sv: HashMap<u64, u32> = txn.state_vector().iter().map(|(c, clock)| (c.get(), *clock)).collect();
    let mut metered = 0;
    let admitted =
        validate::admit_metered(&txn, data, &sv, &KnownDeletes::default(), owners, "s", limits, &mut |n| metered += n);
    (admitted.0, metered)
}

#[test]
fn the_ledger_charge_covers_every_frame() {
    let limits = Limits::from_config(&Config::from_lookup(|_| None).unwrap());
    let mut owned = Owners::new();
    owned.commit_claims("s", &[7], 64);
    assert!(limits.max_new_structs >= 132_000 && limits.max_new_ranges >= 132_000, "a frame below has to be estimated");
    let mut over = Vec::new();
    // Sends `update` as a v2 and as a v3 frame to a server that holds `base`.
    let mut check = |shape: &str, n: u64, update: &[u8], base: Option<&[u8]>, owners: &Owners| {
        let server = server_with(base);
        let text = json_frame(update);
        let bin = encode_frame(2, &[b"{\"seq\":1}", update]);
        let v2 = measure(|| {
            let ClientFrame::Update { data, .. } = parse_client_frame(&text, usize::MAX) else { panic!("not an update") };
            admit(&server, &data, &limits, owners)
        });
        let v3 = measure(|| admit(&server, parse_update_frame(&bin).expect("v3 frame").data, &limits, owners));
        for (wire, frame, factor, (peak, (verdict, metered))) in
            [("v2", text.len(), 1, v2), ("v3", bin.len(), limits.binary_frame_factor as usize, v3)]
        {
            assert!(!matches!(verdict, Verdict::Invalid(_) | Verdict::Nothing), "{wire} {shape} {n}: not estimated");
            let used = (frame + peak) as f64 / (frame * 8 * factor + metered as usize) as f64;
            println!("{wire} {shape} {n}: a frame of {frame} bytes holds {used:.2} of its charge");
            if used > 1.0 {
                over.push(format!("{wire} {shape} {n}: {used:.2}"));
            }
        }
    };

    for n in [1_000, 10_000, 30_000, 100_000] {
        let tab = typed(n);
        let before = state(&tab);
        tab.get_or_insert_text("content").insert(&mut tab.transact_mut(), 0, "ab");
        let after = state(&tab);
        // A v2 tab sends its whole state with every keystroke.
        check("whole state, one insert new", n, &after, Some(&before), &owned);
        check("whole state, all of it new", n, &after, None, &Owners::new());
    }
    // Just above 57,344 and 65,536 cut blocks in pairs, or 131,072 items, maps and vectors have just doubled.
    let fresh = Owners::new();
    for n in [1_000, 10_000, 132_000] {
        let text = new_doc(SERVER);
        text.get_or_insert_text("content").insert(&mut text.transact_mut(), 0, &"a".repeat(2 * n as usize + 10));
        let text = state(&text);
        check("four-byte structs", n, &adversarial(n), None, &fresh);
        let cuts = (0..n).map(|k| item(2 * k + 1, None)).collect();
        check("inserts that cut one block", n, &update(&[(9, cuts)], &[]), Some(&text), &fresh);
        let cuts = (0..n).map(|k| (2 * k + 1, 1)).collect();
        check("delete ranges in one block", n, &update(&[], &[(SERVER, cuts)]), Some(&text), &fresh);
    }
    for n in [1_000, 10_000, 57_400, 66_000] {
        let text = blocks(2 * n);
        // Block k holds the characters 2k and 2k + 1 and stands left of block k - 1.
        let cuts = (0..n).map(|k| item(4 * k + 2, Some(4 * k + 1))).collect();
        check("inserts that each cut two blocks", n, &update(&[(9, cuts)], &[]), Some(&text), &fresh);
        let cuts = (0..n).map(|k| (4 * k + 1, 2)).collect();
        check("delete ranges that each cut two blocks", n, &update(&[], &[(SERVER, cuts)]), Some(&text), &fresh);
    }
    assert!(over.is_empty(), "frames hold more than their charge:\n{}", over.join("\n"));

    // D-222: the first charge alone covers the longest scan, 2,000,000 structs refused before the estimate.
    let bin = encode_frame(2, &[b"{\"seq\":1}", &adversarial(2_000_000)]);
    let server = server_with(None);
    let (peak, _) = measure(|| admit(&server, parse_update_frame(&bin).expect("v3 frame").data, &limits, &fresh));
    let used = (bin.len() + peak) as f64 / bin.len() as f64;
    let charge = 8.0 * limits.binary_frame_factor as f64;
    assert!((20.0..=charge).contains(&used), "{used:.2} x the frame, charged {charge} x");
}
