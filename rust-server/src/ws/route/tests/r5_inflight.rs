//! R5-L (D-117): a frame in flight is charged at 8x its bytes in the memory ledger.

use super::rf02_socket::{fake, Mode};
use super::*;
use crate::ws::ceilings::Relief;

const MIB: u64 = 1024 * 1024;

/// A JSON frame of exactly `len` bytes.
fn frame_of(len: usize) -> String {
    let f = format!(r#"{{"type":"x","p":"{}"}}"#, "a".repeat(len - 19));
    assert_eq!(f.len(), len);
    f
}

/// D-117.1: while a 1 MiB frame is in flight the ledger's total includes 8 MiB for it (not
/// 1 MiB as well: no double count), released when the actor drops the frame.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_inflight_frame_counts_8x_in_the_ledger() {
    let f = fake("", Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    let before = f.collab.ledger().total();
    a.send(&frame_of(MIB as usize));
    f.wait_frames(1).await;
    assert_eq!(f.collab.ledger().total() - before, 8 * MIB, "a frame in flight counts 8x its bytes");
    f.release();
    assert_eq!(f.collab.ledger().total(), before, "the charge leaves when processing ends");
}

/// D-117.1 with D-089: frames in flight that push the ledger over its budget make relief refuse
/// growth on the largest document with sockets, as any other ledger growth does.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_inflight_frames_push_the_ledger_over_budget() {
    let f = fake(&format!("memory_budget_bytes={}", 64 * MIB), Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    let ledger = f.collab.ledger().clone();
    let base = ledger.total();
    let big = u64::MAX;
    ledger.set(big, 64 * MIB - base - 12 * MIB);
    ledger.set_sockets(big, 1);
    let now = std::time::Instant::now();
    let idle = Duration::from_secs(30);
    assert!(!ledger.over_budget());
    a.send(&frame_of(MIB as usize));
    f.wait_frames(1).await;
    assert!(!ledger.over_budget(), "one frame in flight: 60 MiB of 64");
    a.send(&frame_of(MIB as usize));
    f.wait_frames(2).await;
    assert!(ledger.over_budget(), "two frames in flight: 68 MiB of 64");
    assert!(ledger.relief(now, idle).contains(&Relief::RefuseGrowth(big)), "{:?}", ledger.relief(now, idle));
    assert!(!ledger.refuses_growth(big), "in-flight bytes alone never refuse growth (D-089)");
    f.release();
    assert!(!ledger.over_budget());
    assert!(!ledger.relief(now, idle).contains(&Relief::RefuseGrowth(big)));
    ledger.remove(big);
}

/// D-117.2, spec item 4: a single honest frame of about 8 MiB is admitted under an 8 MiB
/// process cap (the 64 MB test budget's default): a cap below one frame takes the whole cap.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_an_8_mib_frame_is_admitted_under_the_budget_cap() {
    let f = fake(&format!("memory_budget_bytes={},process_inflight_bytes={}", 64 * MIB, 8 * MIB), Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    let before = f.collab.ledger().total();
    let len = 8 * MIB as usize - 64;
    a.send(&frame_of(len));
    f.wait_frames(1).await;
    assert_eq!(f.collab.ledger().total() - before, 8 * len as u64);
    f.release();
    assert_eq!(f.collab.ledger().total(), before);
}
