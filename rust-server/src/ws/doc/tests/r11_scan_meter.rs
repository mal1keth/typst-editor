//! D-215 (Stage D, D3): the scan walk's own vectors are counted in the ledger while a frame is admitted.

use super::*;
use crate::ws::doc::frames::LAST_SCAN_CHARGE;
use crate::ws::scan::StructHead;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_frames_scan_vectors_are_charged_then_released() {
    let w = world();
    // The frame is a prepend storm the estimate may price high: this test measures the scan's charge, not the cost caps.
    let deps = deps(&w, 200, 60_000, "max_integration_steps=1000000000,max_covered=1000000000,max_bytes_moved=1000000000000,max_merge_moves=1000000000");
    let ledger = deps.ledger.clone();
    let tx = start_main(1101, deps, w.reg.clone());
    let mut a = open(&tx, 1, "u", 11).await;
    // Each insert at index 0 has the previous head as its right origin: they never merge.
    for _ in 0..10_000 {
        a.t.insert(&mut a.d.transact_mut(), 0, "x");
    }
    a.send_state(&tx, 1);
    let m = a.next().await; let Out::Applied(_) = m else { panic!("applied first: {m:?}") };
    let Out::Saved(_) = a.next().await else { panic!("then saved") };
    let charges: Vec<u64> = LAST_SCAN_CHARGE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(g, _)| *g == 1101)
        .map(|(_, b)| *b)
        .collect();
    assert_eq!(charges.len(), 1);
    assert!(
        charges[0] >= 10_000 * std::mem::size_of::<StructHead>() as u64,
        "charge {} for 10,000 structs",
        charges[0]
    );
    assert_eq!(ledger.scan_bytes(), 0, "the charge leaves when admit returns");
    shutdown(&tx).await;
}
