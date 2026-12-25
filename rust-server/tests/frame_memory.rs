//! How much memory the scan and admission of one update frame use, against the frame's size: a counting
//! allocator measures the peak above the starting level while a frame is parsed and admitted exactly as the
//! document actor does. The ledger charges 8x a v2 frame (D-117) and 4 x 8 = 32x a v3 frame (D-222), and the scan's
//! vectors on top (D-215). Some frames need more than the first charge alone: v2 frames of four-byte structs 16x,
//! a v3 diff of 10,000 inserts 33x (ws-port.md).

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
    let doc = new_doc(1_000_000);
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

/// v1 bytes of one client with `n` four-byte structs (info 0x81, origin client 1, origin clock 0, len 1).
fn adversarial(n: u64) -> Vec<u8> {
    let mut v = vec![1];
    varuint(n, &mut v);
    v.extend_from_slice(&[1, 0]);
    for _ in 0..n {
        v.extend_from_slice(&[0x81, 1, 0, 1]);
    }
    v.push(0);
    v
}

/// Admit `data` against `server` as the actor does.
fn admit(server: &Doc, data: &[u8], limits: &Limits, owners: &Owners) -> Verdict {
    let txn = server.transact();
    let sv: HashMap<u64, u32> = txn.state_vector().iter().map(|(c, clock)| (c.get(), *clock)).collect();
    validate::admit(&txn, data, &sv, &KnownDeletes::default(), owners, "s", limits)
}

/// The peak while `parse_and_admit` handles a frame of `frame` bytes, plus the frame itself, against the frame.
fn ratio(frame: usize, parse_and_admit: impl FnOnce() -> Verdict) -> f64 {
    let (peak, _) = measure(parse_and_admit);
    (frame + peak) as f64 / frame as f64
}

#[test]
fn whole_state_v2_frames_and_a_four_byte_struct_v3_frame_stay_within_the_first_charge() {
    let limits = Limits::from_config(&Config::from_lookup(|_| None).unwrap());
    let mut owned = Owners::new();
    owned.commit_claims("s", &[7], 64);
    let fresh = Owners::new();
    let v2 = |text: &str, server: &Doc, owners: &Owners| {
        ratio(text.len(), || {
            let ClientFrame::Update { data, .. } = parse_client_frame(text, usize::MAX) else { panic!("not an update") };
            admit(server, &data, &limits, owners)
        })
    };

    // A v2 tab sends its whole state with every keystroke: 130,000 inserts the server has, and one it has not.
    let tab = typed(130_000);
    let before = state(&tab);
    tab.get_or_insert_text("content").insert(&mut tab.transact_mut(), 0, "ab");
    let text = json_frame(&state(&tab));
    let keystroke = v2(&text, &server_with(Some(&before)), &owned);
    let install = v2(&text, &server_with(None), &fresh);

    // An attacker's v3 frame: 2,000,000 four-byte structs onto an empty document.
    let bin = encode_frame(2, &[b"{\"seq\":1}", &adversarial(2_000_000)]);
    let server = server_with(None);
    let attack = ratio(bin.len(), || admit(&server, parse_update_frame(&bin).expect("v3 frame").data, &limits, &fresh));

    println!("(frame + peak) / frame: v2 keystroke {keystroke:.2}, v2 install {install:.2}, v3 attack {attack:.2}");
    let v3_charge = 8.0 * limits.binary_frame_factor as f64;
    assert!((4.0..=8.0).contains(&keystroke), "v2 keystroke {keystroke:.2}");
    assert!((4.0..=8.0).contains(&install), "v2 install {install:.2}");
    assert!((20.0..=v3_charge).contains(&attack), "v3 attack {attack:.2}, charged {v3_charge}");
}
