//! RF2-01: frame floor and socket

use super::rf02_socket::{fake, Mode};
use super::rf_helpers::*;
use super::*;

/// N0, D-083.1-2: an empty frame takes a frame permit and `FRAME_MIN_PERMITS` bytes; a socket
/// has at most `SOCKET_INFLIGHT_FRAMES` frames in flight, and the rest wait (never close).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_empty_frames_take_permits() {
    let f = fake("small_frame_bytes=0", Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    for _ in 0..2_000 {
        a.send("");
    }
    f.wait_frames(1024).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(f.frames(), 1024, "at most 1,024 frames in flight per socket");
    assert_eq!(f.collab.ledger().inflight_bytes(), 1024 * 512, "each empty frame takes 512 permits");
    f.release();
    f.wait_frames(2_000).await;
    f.release();
    assert_eq!(f.collab.ledger().inflight_bytes(), 0);
}

/// N0, D-083.3: the document's cap counts empty frames at 512 bytes each: two sockets of 20
/// empty frames under `doc_inflight_bytes=5120` have 10 held at a time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_doc_cap_counts_empty_frames() {
    let f = fake("doc_inflight_bytes=5120,small_frame_bytes=0", Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    let b = f.attached("main.typ", "writer").await;
    for _ in 0..20 {
        a.send("");
        b.send("");
    }
    for round in 1..=4 {
        f.wait_frames(10 * round).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(f.frames(), 10 * round, "round {round}: 10 frames held at a time");
        assert_eq!(f.collab.ledger().inflight_bytes(), 5120, "round {round}");
        f.release();
    }
    assert_eq!(f.collab.ledger().inflight_bytes(), 0);
}

/// An ignored frame of 8 MiB (the patch's `ignored_8mib`).
fn ignored_8mib() -> String {
    let n = (8 * 1024 * 1024 - 64) / 2;
    let mut s = String::with_capacity(8 * 1024 * 1024);
    s.push_str(r#"{"type":"x","data":["#);
    for i in 0..n {
        if i > 0 {
            s.push(',');
        }
        s.push('1');
    }
    s.push_str("]}");
    s
}

/// Adopts the review's `busy_then_empty_flood` (N0): four sockets keep the actor busy with an
/// 8 MiB frame each, then push 2M empty frames each behind it. The actor answers LiveText within
/// 300 s; the RSS of the writer run is compared with the reader control (whose frames are
/// dropped at the socket) by the leaf's measurement.
async fn busy_then_empty_flood(user: &str) {
    let r = real_with(60_000, "").await;
    let big: axum::extract::ws::Utf8Bytes = ignored_8mib().into();
    let mut socks = Vec::new();
    for k in 0..4 {
        let mut c = r.open_as("main.typ", &format!("v=2&session=busy{user}{k}AAAA"), Some(user)).await;
        next_json(&mut c, "sync").await.unwrap();
        socks.push(c);
    }
    let t = std::time::Instant::now();
    for c in &socks {
        c.send_raw(Ok(Message::Text(big.clone())));
    }
    for c in &socks {
        let tx = c.tx.as_ref().unwrap();
        for _ in 0..2_000_000 {
            let _ = tx.send(Ok(Message::Text("".into())));
        }
    }
    let pushed = t.elapsed().as_millis();
    let lt = tokio::time::timeout(Duration::from_secs(300), r.collab.live_text(PROJECT, "main.typ")).await;
    eprintln!(
        "RF2-01 busy+flood {user}: 8M empty frames pushed in {pushed} ms; LiveText answered after {} ms ({:?})",
        t.elapsed().as_millis(),
        lt.is_ok()
    );
    let mut closes = Vec::new();
    for c in socks.iter_mut() {
        closes.extend(
            c.drain()
                .await
                .iter()
                .filter(|m| matches!(m, Message::Close(_)))
                .map(|m| format!("{m:?}").chars().take(80).collect::<String>()),
        );
    }
    eprintln!("RF2-01 busy+flood {user}: closes {closes:?}");
    assert!(lt.is_ok(), "the actor answers LiveText within 300 s");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "RSS measurement (D-083): run with --ignored under HEAVY_EXCLUSIVE=1"]
async fn rf2_busy_flood_writer() {
    busy_then_empty_flood("owner").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "RSS measurement (D-083): the reader control for rf2_busy_flood_writer"]
async fn rf2_busy_flood_reader_control() {
    busy_then_empty_flood("reader").await;
}
