//! D2: how much memory the scan and admit of one update frame use, against the frame's size.
//! Evidence for D-215 (scan memory in the ledger) and D-222 (the binary factor): a counting
//! allocator measures the peak above the starting level while a frame is parsed and admitted
//! exactly as the document actor does. Shapes S1, S2 assert D-117's 8x claim; S3-S6 report only.

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::HashMap;
use std::io::Write as IoWrite;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

use typst_editor_server::config::Config;
use typst_editor_server::ws::limits::Limits;
use typst_editor_server::ws::protocol::{parse_client_frame, ClientFrame};
use typst_editor_server::ws::scan::KnownDeletes;
use typst_editor_server::ws::validate::{admit_timed, Owners, Verdict};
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

/// `n` more inserts of "ab" at (i * 7919) % (len + 1), `from` being the first index.
fn type_into(tab: &Doc, from: u64, n: u64) {
    let t = tab.get_or_insert_text("content");
    for i in from..from + n {
        let mut txn = tab.transact_mut();
        let len = u64::from(t.len(&txn));
        t.insert(&mut txn, ((i * 7919) % (len + 1)) as u32, "ab");
    }
}

fn state(tab: &Doc) -> Vec<u8> {
    tab.transact().encode_state_as_update_v1(&StateVector::default())
}

fn diff(tab: &Doc, since: &[u8]) -> Vec<u8> {
    tab.transact().encode_state_as_update_v1(&StateVector::decode_v1(since).unwrap())
}

fn sv_bytes(tab: &Doc) -> Vec<u8> {
    use yrs::updates::encoder::Encode;
    tab.transact().state_vector().encode_v1()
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

fn verdict_name(v: &Verdict) -> &'static str {
    match v {
        Verdict::Apply { .. } => "apply",
        Verdict::Nothing => "nothing",
        Verdict::Invalid(_) => "invalid",
        Verdict::TooCostly => "too costly",
    }
}

/// Admit `data` against `server` as the actor does.
fn admit(server: &Doc, data: &[u8], limits: &Limits, owners: &Owners) -> Verdict {
    let txn = server.transact();
    let sv: HashMap<u64, u32> = txn.state_vector().iter().map(|(c, clock)| (c.get(), *clock)).collect();
    admit_timed(&txn, data, &sv, &KnownDeletes::default(), owners, "s", limits).0
}

fn report(name: &str, frame: usize, peak: usize) -> f64 {
    let ratio = (frame + peak) as f64 / frame as f64;
    let line = format!("frame-memory: {name}: frame {frame} B, peak {peak} B, (frame+peak)/frame {ratio:.2}");
    println!("{line}");
    if let Ok(path) = std::env::var("FRAME_MEMORY_REPORT") {
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(f, "{line}");
        }
    }
    ratio
}

#[test]
fn frame_memory_ratios() {
    let limits = Limits::from_config(&Config::from_lookup(|_| None).unwrap());
    let mut owned = Owners::new();
    owned.commit_claims("s", &[7], 64);
    let fresh = Owners::new();

    // The tab: client 7, 90,000 inserts, then 10,000 more, then one.
    let tab = new_doc(7);
    type_into(&tab, 0, 90_000);
    let state90 = state(&tab);
    let sv90 = sv_bytes(&tab);
    type_into(&tab, 90_000, 10_000);
    let state100 = state(&tab);
    let sv100 = sv_bytes(&tab);
    let diff10k = diff(&tab, &sv90);
    type_into(&tab, 100_000, 1);
    let whole = state(&tab);
    let one = diff(&tab, &sv100);

    // S1: v2 keystroke, the server holds the tab's state.
    let server = server_with(Some(&state100));
    let text = json_frame(&whole);
    let (peak, verdict) = measure(|| {
        let ClientFrame::Update { data, .. } = parse_client_frame(&text, usize::MAX) else { panic!("not an update") };
        admit(&server, &data, &limits, &owned)
    });
    println!("S1 verdict: {}", verdict_name(&verdict));
    let s1 = report("S1 v2 keystroke", text.len(), peak);

    // S2: the same frame onto an empty server document.
    let server = server_with(None);
    let (peak, verdict) = measure(|| {
        let ClientFrame::Update { data, .. } = parse_client_frame(&text, usize::MAX) else { panic!("not an update") };
        admit(&server, &data, &limits, &fresh)
    });
    println!("S2 verdict: {}", verdict_name(&verdict));
    let s2 = report("S2 v2 install", text.len(), peak);
    drop(text);

    // S3: v3 keystroke.
    let server = server_with(Some(&state100));
    let bin = encode_frame(2, &[b"{\"seq\":1}", &one]);
    let (peak, verdict) = measure(|| {
        let f = parse_update_frame(&bin).expect("v3 frame");
        admit(&server, f.data, &limits, &owned)
    });
    println!("S3 verdict: {}", verdict_name(&verdict));
    report("S3 v3 keystroke", bin.len(), peak);

    // S4: v3 diff of 10,000 inserts.
    let server = server_with(Some(&state90));
    let bin = encode_frame(2, &[b"{\"seq\":1}", &diff10k]);
    let (peak, verdict) = measure(|| {
        let f = parse_update_frame(&bin).expect("v3 frame");
        admit(&server, f.data, &limits, &owned)
    });
    println!("S4 verdict: {}", verdict_name(&verdict));
    report("S4 v3 diff 10k", bin.len(), peak);

    // S5: v3 adversarial, 2,000,000 four-byte structs onto an empty document.
    let server = server_with(None);
    let bin = encode_frame(2, &[b"{\"seq\":1}", &adversarial(2_000_000)]);
    let (peak, verdict) = measure(|| {
        let f = parse_update_frame(&bin).expect("v3 frame");
        admit(&server, f.data, &limits, &fresh)
    });
    println!("S5 verdict: {}", verdict_name(&verdict));
    report("S5 v3 adversarial", bin.len(), peak);
    drop(bin);

    // S6: v2 adversarial, 700,000 structs as JSON.
    let text = json_frame(&adversarial(700_000));
    let (peak, verdict) = measure(|| {
        let ClientFrame::Update { data, .. } = parse_client_frame(&text, usize::MAX) else { panic!("not an update") };
        admit(&server, &data, &limits, &fresh)
    });
    println!("S6 verdict: {}", verdict_name(&verdict));
    report("S6 v2 adversarial", text.len(), peak);

    assert!(s1 <= 8.0, "S1 ratio {s1:.2} exceeds 8.0");
    assert!(s2 <= 8.0, "S2 ratio {s2:.2} exceeds 8.0");
}
