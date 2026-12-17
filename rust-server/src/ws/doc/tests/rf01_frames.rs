//! RF-01: frame gate: size before parse, every frame charged, awareness bucket (C1, I9, I10, M5)

use super::rf_helpers::*;
use super::*;
use crate::ws::protocol::ClientFrame;

const MIB8: usize = 8 * 1024 * 1024 - 64;

fn parse(f: &str) -> ClientFrame {
    proto::parse_client_frame(f, 64 * 1024)
}

/// The least of three runs of `parse(f)`.
fn parse_min(f: &str) -> Duration {
    (0..3)
        .map(|_| {
            let t = Instant::now();
            let _ = parse(f);
            t.elapsed()
        })
        .min()
        .unwrap()
}

/// Adopts `review_awareness_8mib_parsed_uncharged`: an 8 MiB awareness frame is dropped over 64 KiB
/// but was parsed and charged nothing; now it is charged (1013 SLOW_DOWN for the sender, nothing
/// reaches the bystander).
#[tokio::test(flavor = "multi_thread")]
async fn review_awareness_8mib_parsed_uncharged() {
    let f = awareness_frame(MIB8);
    assert!(matches!(parse(&f), ClientFrame::AwarenessTooBig { .. }));
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "session_capacity_ms=1,session_refill_ms=0");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    send(&tx, &a, f);
    assert_eq!(a.next_of("sync").await, Err((1013, proto::SLOW_DOWN.to_owned())));
    assert!(b.quiet(100).await.is_none(), "nothing relayed to the bystander");
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rf01_charges_awareness_and_ignored_frames() {
    for f in [awareness_frame(MIB8), big_numbers(r#"{"type":"x","data":["#, MIB8)] {
        let w = world();
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "session_capacity_ms=1,session_refill_ms=0");
        let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
        let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
        a.next_of("sync").await.unwrap();
        b.next_of("sync").await.unwrap();
        send(&tx, &a, f);
        assert_eq!(a.next_of("sync").await, Err((1013, proto::SLOW_DOWN.to_owned())));
        assert!(b.quiet(100).await.is_none(), "the bystander gets nothing");
        shutdown(&tx).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rf01_awareness_relay_is_limited() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "awareness_burst_bytes=1000,awareness_refill_bytes=0");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    for _ in 0..3 {
        send(&tx, &a, awareness_frame(400));
    }
    b.next_of("awareness").await.unwrap();
    b.next_of("awareness").await.unwrap();
    assert!(b.quiet(150).await.is_none(), "the third frame was over the bucket");
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rf01_mismatched_base_sync_is_charged() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "session_capacity_ms=0,session_refill_ms=0");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    send(&tx, &a, r#"{"type":"update","data":[0,0],"base":[1,5,3],"seq":1}"#.into());
    a.next_of("sync").await.unwrap();
    assert_eq!(a.next_of("sync").await, Err((1013, proto::SLOW_DOWN.to_owned())));
    shutdown(&tx).await;
}

/// `review_mem_*`, as time ratios: the memory an 8 MiB frame costs shows as parse time.
#[test]
fn review_mem_awareness_8mib() {
    let f = big_numbers(r#"{"type":"awareness","a":["#, MIB8);
    let ignored = big_numbers(r#"{"type":"x","data":["#, MIB8);
    let (aw, ig) = (parse_min(&f), parse_min(&ignored));
    eprintln!("awareness {aw:?} ignored {ig:?}");
    assert!(aw <= ig * 2 + Duration::from_millis(50), "awareness {aw:?} vs ignored {ig:?}");
}

#[test]
fn rf01_frame_parts_excludes_rebuild() {
    use super::super::frames::{frame_parts, Measured};
    let m = Measured { scan: Duration::from_millis(10), rebuild: Duration::from_millis(30), ..Default::default() };
    let p = frame_parts(5.0, 100.0, &m);
    assert_eq!((p.parse_ms, p.scan_ms, p.rest_ms), (5.0, 10.0, 60.0));
    // Never negative, and without a rebuild the rest is the old `total - scan`.
    assert_eq!(frame_parts(0.0, 20.0, &m).rest_ms, 0.0);
    let plain = Measured { scan: Duration::from_millis(10), ..Default::default() };
    assert_eq!(frame_parts(0.0, 100.0, &plain).rest_ms, 90.0);
    // D-093.1: the wait for an apply slot leaves the rest for `wait_ms` (the process bucket's only).
    let waited = Measured { scan: Duration::from_millis(10), wait: Duration::from_millis(70), ..Default::default() };
    let p = frame_parts(0.0, 100.0, &waited);
    assert_eq!((p.rest_ms, p.wait_ms, p.full_ms()), (20.0, 70.0, 100.0));
}

#[test]
fn review_mem_update_8mib() {
    let f = big_numbers(r#"{"type":"update","data":["#, MIB8);
    assert!(matches!(parse(&f), ClientFrame::Update { .. }));
}

#[test]
fn review_mem_surrogate_update_8mib() {
    let f = big_numbers(r#"{"type":"update","ref":"\ud800","data":["#, MIB8);
    assert!(matches!(parse(&f), ClientFrame::Update { .. }));
    let plain = big_numbers(r#"{"type":"update","ref":"a","data":["#, MIB8);
    let (s, p) = (parse_min(&f), parse_min(&plain));
    eprintln!("surrogate {s:?} plain {p:?}");
    assert!(s <= p * 4 + Duration::from_millis(50), "surrogate {s:?} vs plain {p:?}");
}

#[test]
fn review_mem_ignored_8mib() {
    let f = big_numbers(r#"{"type":"x","data":["#, MIB8);
    assert!(matches!(parse(&f), ClientFrame::Ignore));
}
