//! D-215 (Stage D, D3): the scan walk's own vectors are counted in the ledger while a frame is admitted.

use super::*;
use crate::ws::doc::frames::LAST_SCAN_CHARGE;
use crate::ws::scan::StructHead;

/// `spawn_doc`, keeping a handle on the ledger.
fn spawn_with_ledger(w: &World, gen: u64) -> (mpsc::UnboundedSender<DocCmd>, MemoryLedger) {
    // The frame is a prepend storm the estimate may price high: this test measures the scan's charge, not the cost caps.
    let mut l = Limits::from_config(&w.st.config);
    l.apply_overrides("max_integration_steps=1000000000,max_covered=1000000000,max_bytes_moved=1000000000000,max_merge_moves=1000000000");
    let ledger = MemoryLedger::new(1 << 30);
    let (tx, rx) = mpsc::unbounded_channel();
    let deps = DocDeps {
        save_debounce: Duration::from_millis(200),
        gc_delay: Duration::from_millis(60_000),
        budgets: Budgets::new(&l),
        limits: l,
        persist: PersistDeps {
            db: w.st.db.clone(),
            storage: w.st.storage.clone(),
            locks: w.st.project_locks.clone(),
            thumbnails: w.st.thumbnails.clone(),
            shutdown: w.st.shutdown.clone(),
        },
        saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(100))),
        ledger: ledger.clone(),
        pool: None,
        handle: Handle::current(),
    };
    start("p:main.typ".into(), "p".into(), "main.typ".into(), gen, rx, deps, w.reg.clone()).unwrap();
    (tx, ledger)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_frames_scan_vectors_are_charged_then_released() {
    let w = world();
    let (tx, ledger) = spawn_with_ledger(&w, 1101);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 11);
    // Each insert at index 0 has the previous head as its right origin: they never merge.
    for _ in 0..10_000 {
        ta.insert(&mut da.transact_mut(), 0, "x");
    }
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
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
