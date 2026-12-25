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

/// `n` one-character items, each inserted at its own place in the server's text, which it cuts there.
fn cuts(n: u64) -> Vec<u8> {
    let mut v = vec![1];
    varuint(n, &mut v);
    v.extend_from_slice(&[9, 0]);
    for k in 0..n {
        v.push(0x81);
        varuint(SERVER, &mut v);
        varuint(2 * k + 1, &mut v);
        v.push(1);
    }
    v.push(0);
    v
}

/// `n` one-character delete ranges in the server's text, none next to another.
fn ranges(n: u64) -> Vec<u8> {
    let mut v = vec![0, 1];
    varuint(SERVER, &mut v);
    varuint(n, &mut v);
    for k in 0..n {
        varuint(2 * k + 1, &mut v);
        v.push(1);
    }
    v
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
    // 131,072 is where vectors that grow by doubling double.
    for n in [1_000, 10_000, 130_000, 132_000] {
        let text = new_doc(SERVER);
        text.get_or_insert_text("content").insert(&mut text.transact_mut(), 0, &"a".repeat(2 * n as usize + 10));
        let text = state(&text);
        check("four-byte structs", n, &adversarial(n), None, &Owners::new());
        check("inserts that each cut the text", n, &cuts(n), Some(&text), &Owners::new());
        check("delete ranges", n, &ranges(n), Some(&text), &Owners::new());
    }
    assert!(over.is_empty(), "frames hold more than their charge:\n{}", over.join("\n"));
}
