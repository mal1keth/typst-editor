//! R3-C1: the `saved` ack flood of review round 3 (X1, D-096) and the full-scan charge of refused
//! frames (D-108.1). The socket's real writer (`route::write_loop`) runs on a sink the test
//! controls: a bounded channel the test reads, or never reads (a client that stopped reading).

use std::sync::atomic::Ordering;

use axum::extract::ws::Message;
use tokio::sync::watch;
use tokio_util::sync::PollSender;

use super::*;
use crate::config::V2Charge;
use crate::ws::budget::FrameParts;
use crate::ws::doc::frames::LAST_PARTS;

/// The review's 39-byte no-op frame: Verdict::Nothing, with a seq (C7 acks it).
const NOOP: &str = r#"{"type":"update","data":[0,0],"seq":1}"#;

/// A socket attached to the actor whose outbound queue is drained by the real writer into a
/// channel of one message; `wire` is what the writer wrote.
struct Wired {
    id: u64,
    queued: Arc<AtomicUsize>,
    wire: mpsc::Receiver<Message>,
    /// Keeps the wire's channel open so a prefill can block the writer.
    spare: mpsc::Sender<Message>,
    close_at: watch::Receiver<Option<tokio::time::Instant>>,
}

async fn attach_wired(tx: &Tx, id: u64, user: &str, prefill: bool) -> Wired {
    let (conn, rx) = conn(id, Some(user), Permission::Write);
    let queued = conn.queued.clone();
    let (wire_tx, wire) = mpsc::channel::<Message>(1);
    if prefill {
        // The channel is full before the writer starts: its first write blocks.
        wire_tx.try_send(Message::Ping(Default::default())).unwrap();
    }
    let (close_tx, close_at) = watch::channel(None);
    tokio::spawn(crate::ws::route::write_loop(
        PollSender::new(wire_tx.clone()),
        rx,
        queued.clone(),
        Duration::from_secs(60),
        close_tx,
    ));
    assert_eq!(attach_reply(tx, conn).await, AttachReply::Attached);
    Wired { id, queued, wire, spare: wire_tx, close_at }
}

impl Wired {
    fn send(&self, tx: &Tx, text: &str) {
        tx.send(DocCmd::Frame { conn_id: self.id, text: text.to_owned(), permit: Default::default() }).unwrap();
    }

    /// Everything the writer writes until it has been quiet for `ms`.
    async fn drain(&mut self, ms: u64) -> Vec<Message> {
        let mut v = Vec::new();
        while let Ok(Some(m)) = tokio::time::timeout(Duration::from_millis(ms), self.wire.recv()).await {
            v.push(m);
        }
        v
    }
}

/// The `saved` messages among `msgs`, as JSON.
fn saved(msgs: &[Message]) -> Vec<Value> {
    msgs.iter()
        .filter_map(|m| match m {
            Message::Text(t) => serde_json::from_str::<Value>(t.as_str()).ok(),
            _ => None,
        })
        .filter(|v| v["type"] == "saved")
        .collect()
}

/// The parts recorded for the update frames of actor `gen`.
fn parts_of(gen: u64) -> Vec<FrameParts> {
    let parts = LAST_PARTS.lock().unwrap_or_else(|e| e.into_inner());
    parts.iter().filter(|(g, _, _)| *g == gen).map(|(_, p, _)| *p).collect()
}

/// X1 (review round 3, REPRO `review_ack_flood_writer` adopted): a writer that never reads loops
/// the 39-byte no-op frame. Its queued bytes stay bounded: at most one `saved` ack waits behind
/// the write that blocks, whatever the number of frames.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r3_x1_ack_flood_of_a_writer_that_never_reads_stays_bounded() {
    let w = world();
    let tx = spawn_doc(&w, 94_001, 60_000, 60_000, "");
    let mut c = attach_wired(&tx, 1, "u", true).await;
    for _ in 0..20 {
        for _ in 0..1_000 {
            c.send(&tx, NOOP);
        }
        // A barrier: the actor has handled every frame sent so far.
        live_text(&tx).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let queued = c.queued.load(Ordering::SeqCst);
    assert!(queued <= 1024, "20k no-op frames left {queued} bytes queued for a socket that never reads");
    // The client reads again: the writer wrote the sync, the ack it was blocked on, and at most one
    // more; a close, if any, is 1013.
    let msgs = c.drain(300).await;
    let acks = saved(&msgs);
    assert!(acks.len() <= 2, "{} acks were queued", acks.len());
    for m in &msgs {
        if let Message::Close(Some(f)) = m {
            assert_eq!(f.code, 1013, "{f:?}");
        }
    }
    shutdown(&tx).await;
}

/// D-096: two acks queued before the writer drains leave exactly one, carrying the latest seq.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_x1_two_queued_acks_coalesce_to_the_latest_seq() {
    let w = world();
    let tx = spawn_doc(&w, 94_002, 60_000, 60_000, "");
    // The writer blocks on the sync: the acks queue behind it.
    let mut c = attach_wired(&tx, 1, "u", true).await;
    c.send(&tx, r#"{"type":"update","data":[0,0],"seq":1}"#);
    c.send(&tx, r#"{"type":"update","data":[0,0],"seq":2}"#);
    live_text(&tx).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let msgs = c.drain(300).await;
    assert!(matches!(msgs.first(), Some(Message::Ping(_))), "{msgs:?}");
    let acks = saved(&msgs);
    assert_eq!(acks.len(), 1, "{acks:?}");
    assert_eq!(acks[0]["seq"], 2);
    assert_eq!(c.queued.load(Ordering::SeqCst), 0);
    shutdown(&tx).await;
}

/// D-096: an ack replaced across other queued messages leaves its place empty and the newer ack
/// goes last: nothing queued before it is overtaken.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_x1_a_replaced_ack_never_overtakes_what_was_queued_before_it() {
    let w = world();
    let tx = spawn_doc(&w, 94_009, 50, 60_000, "");
    let mut c = attach_wired(&tx, 1, "u", true).await;
    let mut b = open(&tx, 2, "v", 12).await;
    c.send(&tx, r#"{"type":"update","data":[0,0],"seq":1}"#);
    live_text(&tx).await;
    // Another tab's edit is relayed to `c`, and saved (with `c`'s seq 1).
    b.edit(&tx, 0, "B", 1);
    b.next_of("saved").await.unwrap();
    c.send(&tx, r#"{"type":"update","data":[0,0],"seq":2}"#);
    live_text(&tx).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let kinds: Vec<(String, Option<u64>)> = c
        .drain(300)
        .await
        .iter()
        .filter_map(|m| match m {
            Message::Text(t) => serde_json::from_str::<Value>(t.as_str()).ok(),
            _ => None,
        })
        .map(|v| (v["type"].as_str().unwrap().to_owned(), v["seq"].as_u64()))
        .collect();
    let want: Vec<(String, Option<u64>)> = vec![
        ("sync".into(), None),
        ("update".into(), None),
        // The post-save `saved` is an ack too (D-096): it coalesces with the
        // newer one, which still goes after everything queued before it.
        ("saved".into(), Some(2)),
    ];
    assert_eq!(kinds, want);
    shutdown(&tx).await;
}

/// D-096, item 4: a writer that reads sees every ack, in order.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_x1_a_reading_writer_sees_every_ack_in_order() {
    let w = world();
    let tx = spawn_doc(&w, 94_003, 60_000, 60_000, "");
    let mut c = attach_wired(&tx, 1, "u", false).await;
    let mut seqs = Vec::new();
    for n in 1..=5 {
        c.send(&tx, &format!(r#"{{"type":"update","data":[0,0],"seq":{n}}}"#));
        live_text(&tx).await;
        seqs.extend(saved(&c.drain(100).await).iter().map(|v| v["seq"].as_u64().unwrap()));
    }
    assert_eq!(seqs, vec![1, 2, 3, 4, 5]);
    drop(c.spare);
    shutdown(&tx).await;
}

/// D-096: C7's ack is checked as broadcasts are: a socket with more than `sync_buffer_bytes`
/// queued is closed 1013 instead of being sent the ack.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_x1_ack_to_a_full_socket_closes_it_1013() {
    let w = world();
    let tx = spawn_doc(&w, 94_004, 60_000, 60_000, "sync_buffer_bytes=1000");
    let (conn, mut rx) = conn(1, Some("u"), Permission::Write);
    let queued = conn.queued.clone();
    assert_eq!(attach_reply(&tx, conn).await, AttachReply::Attached);
    // The sync was never written: its bytes stay queued. Make sure they pass the limit.
    queued.fetch_add(10_000, Ordering::SeqCst);
    tx.send(DocCmd::Frame { conn_id: 1, text: NOOP.to_owned(), permit: Default::default() }).unwrap();
    live_text(&tx).await;
    let last = drain(&mut rx).pop();
    assert!(
        matches!(&last, Some(Out::Close(1013, r)) if r == proto::SEND_BUFFER_FULL),
        "expected a 1013 close instead of the ack, got {last:?}"
    );
    shutdown(&tx).await;
}

/// D-083 / D-096: an update frame with Verdict::Nothing is charged at least the 20 us floor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_nothing_frames_get_the_floor_charge() {
    const GEN: u64 = 94_005;
    let w = world();
    let tx = spawn_doc(&w, GEN, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    for _ in 0..200 {
        send(&tx, &a, r#"{"type":"update","data":[0,0]}"#.to_owned());
    }
    live_text(&tx).await;
    let parts = parts_of(GEN);
    assert_eq!(parts.len(), 200);
    for p in &parts {
        for mode in [V2Charge::Reduced, V2Charge::Full] {
            assert!(p.session_ms(mode) >= 0.02, "{mode:?}: {p:?}");
        }
        assert!(p.full_ms() >= 0.02, "{p:?}");
    }
    shutdown(&tx).await;
}

/// D-108.1: a frame refused Invalid is charged its full scan (and parse), under `reduced` too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_invalid_frames_are_charged_their_scan() {
    const GEN: u64 = 94_006;
    let w = world();
    let tx = spawn_doc(&w, GEN, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    send(&tx, &a, frame(&[255, 255, 255, 255], Some(1), None, None));
    assert_eq!(a.next_of("never").await, Err((1008, proto::MALFORMED.to_owned())));
    until(|| !parts_of(GEN).is_empty()).await;
    let p = parts_of(GEN)[0];
    let own = p.parse_ms + p.scan_ms + p.rest_ms;
    assert!(p.session_ms(V2Charge::Reduced) >= own - 1e-9, "{p:?}");
    shutdown(&tx).await;
}

/// D-108.1: a frame refused TooCostly is charged its full scan (and parse), under `reduced` too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_too_costly_frames_are_charged_their_scan() {
    const GEN: u64 = 94_007;
    let w = world();
    let tx = spawn_doc(&w, GEN, 60_000, 60_000, "max_new_structs=1,session_refill_ms=1000000,identity_refill_ms=1000000");
    let mut a = open(&tx, 1, "u", 71).await;
    {
        let mut txn = a.d.transact_mut();
        a.t.insert(&mut txn, 0, "x");
        a.t.insert(&mut txn, 3, "y");
    }
    a.send_state(&tx, 1);
    assert!(a.next_of("never").await.is_err());
    until(|| !parts_of(GEN).is_empty()).await;
    let p = parts_of(GEN)[0];
    let own = p.parse_ms + p.scan_ms + p.rest_ms;
    assert!(p.session_ms(V2Charge::Reduced) >= own - 1e-9, "{p:?}");
    assert!(p.scan_ms > 0.0, "{p:?}");
    shutdown(&tx).await;
}

/// X1 at scale (review: 1M no-op frames grew RSS by ~115 MB). Release build, HEAVY_EXCLUSIVE:
/// run once on the final tip (D-110), not per leaf. Resident memory, read with `ps`, grows by at
/// most 30 MB while a writer that never reads sends 1M no-op frames.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release + HEAVY_EXCLUSIVE: the final run (D-110)"]
async fn r3_x1_ack_flood_1m_frames_rss_release() {
    fn rss_kb() -> u64 {
        let out = std::process::Command::new("ps").args(["-o", "rss=", "-p", &std::process::id().to_string()]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().parse().unwrap()
    }
    let w = world();
    // Budgets out of the way: only the ack queue decides the memory.
    let tx = spawn_doc(&w, 94_008, 60_000, 60_000, "session_capacity_ms=1e9,identity_capacity_ms=1e9");
    let c = attach_wired(&tx, 1, "u", true).await;
    for _ in 0..10 {
        c.send(&tx, NOOP);
    }
    live_text(&tx).await;
    let before = rss_kb();
    let mut peak = before;
    for _ in 0..100 {
        for _ in 0..10_000 {
            c.send(&tx, NOOP);
        }
        live_text(&tx).await;
        peak = peak.max(rss_kb());
    }
    let queued = c.queued.load(Ordering::SeqCst);
    eprintln!("R3 ack flood 1M: RSS {before} kB -> peak {peak} kB; queued {queued} bytes");
    assert!(peak - before <= 30 * 1024, "RSS grew {} kB", peak - before);
    assert!(queued <= 1024 || c.close_at.borrow().is_some(), "{queued} bytes queued");
    shutdown(&tx).await;
}

// ── The post-save `saved` takes the same checked, coalescing path (D-096) ──

/// A socket whose outbound queue nobody reads (a client that stopped reading), and that queue's byte count.
async fn attach_unread(tx: &Tx) -> (mpsc::UnboundedReceiver<Out>, Arc<AtomicUsize>) {
    let (conn, rx) = conn(1, Some("u"), Permission::Write);
    let queued = conn.queued.clone();
    assert_eq!(attach_reply(tx, conn).await, AttachReply::Attached);
    (rx, queued)
}

/// `fill` runs after the edit is relayed and before the save (debounced by `save_ms`).
async fn edit_and_save(tx: &Tx, fill: impl FnOnce()) {
    let mut b = attach(tx, 2, Some("v"), Permission::Write).await;
    let sb = b.next_of("sync").await.unwrap();
    let (d, t) = client(&sb, 12);
    t.insert(&mut d.transact_mut(), 0, "B");
    send(tx, &b, frame(&whole(&d), Some(1), None, None));
    live_text(tx).await;
    fill();
    b.next_of("saved").await.unwrap();
}

fn drain(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<Out> {
    let mut v = Vec::new();
    while let Ok(o) = rx.try_recv() {
        v.push(o);
    }
    v
}

/// The post-save `saved` is `Out::Saved` (the writer coalesces it to the latest seq), not a text.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_h1_post_save_saved_is_a_coalescing_ack() {
    let w = world();
    let tx = spawn_doc(&w, 94_101, 50, 60_000, "");
    let (mut rx, _q) = attach_unread(&tx).await;
    edit_and_save(&tx, || ()).await;
    let got = drain(&mut rx);
    let acks = got.iter().filter(|o| matches!(o, Out::Saved(_))).count();
    let texts = got
        .iter()
        .filter(|o| matches!(o, Out::Text(t) if t.contains(r#""type":"saved""#)))
        .count();
    assert_eq!((acks, texts), (1, 0), "{got:?}");
    shutdown(&tx).await;
}

/// A socket over `sync_buffer_bytes` is closed 1013 instead of being sent the post-save `saved`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_h1_post_save_saved_to_a_full_socket_closes_it_1013() {
    let w = world();
    let tx = spawn_doc(&w, 94_102, 400, 60_000, "sync_buffer_bytes=1000");
    let (mut rx, q) = attach_unread(&tx).await;
    edit_and_save(&tx, || {
        q.fetch_add(10_000, Ordering::SeqCst);
    })
    .await;
    let got = drain(&mut rx);
    assert!(
        got.iter().any(|o| matches!(o, Out::Close(1013, r) if r == proto::SEND_BUFFER_FULL)),
        "{got:?}"
    );
    assert!(!got.iter().any(|o| matches!(o, Out::Saved(_))), "{got:?}");
    shutdown(&tx).await;
}
