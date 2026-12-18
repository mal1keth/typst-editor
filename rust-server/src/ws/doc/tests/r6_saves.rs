//! D-203: save retry after a failure, the no-op save arm, no-op seqs, the `applied` ack.

use super::*;

async fn applied_len(tx: &mpsc::UnboundedSender<DocCmd>) -> usize {
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::AppliedSeqs { reply }).unwrap();
    r.await.unwrap()
}

/// A failed save (the file is a folder) is retried by the timer once the file can be written.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_save_arms_a_retry_that_writes_the_file() {
    let w = world_at("pretry", false, &[("main.typ", b"Hello")]);
    let tx = spawn_at(&w, "pretry", "main.typ", 100);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let path = w.st.storage.projects_dir().join("pretry").join("main.typ");
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    let (da, ta) = client(&sa, 51);
    ta.insert(&mut da.transact_mut(), 0, "R");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(a.next_of("saved").await, Err((proto::CLOSE_INTERNAL, proto::SAVE_FAILED.to_owned())));
    // The obstacle goes away; no further edit is made.
    std::fs::remove_dir(&path).unwrap();
    let t0 = Instant::now();
    loop {
        if disk_at(&w, "pretry", "main.typ").as_deref() == Some("RHello") {
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(8), "the retry never wrote the file");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(t0.elapsed() < Duration::from_secs(5), "{:?}", t0.elapsed());
    shutdown(&tx).await;
}

/// A frame that changes nothing, on a dirty document with no save armed, arms one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_noop_update_on_a_dirty_document_arms_a_save() {
    let w = world_at("pnoop", true, &[("main.typ", b"Hello"), ("filler.bin", &filler())]);
    let tx = spawn_at(&w, "pnoop", "main.typ", 100);
    let mut a = attach(&tx, 1, Some("g"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    w.st.db.call_blocking(|c| c.execute("UPDATE projects SET owner_id = 'u' WHERE id = 'pnoop'", []).map_err(Into::into)).unwrap();
    break_owner_lookups(&w, true);
    let (da, ta) = client(&sa, 52);
    ta.insert(&mut da.transact_mut(), 0, "y");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    until(|| !logs::with("pnoop").is_empty()).await;
    assert_eq!(disk_at(&w, "pnoop", "main.typ").as_deref(), Some("Hello"));
    // Dirty, nothing armed, nothing in flight.
    break_owner_lookups(&w, false);
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 2);
    assert_eq!(disk_at(&w, "pnoop", "main.typ").as_deref(), Some("yHello"));
    shutdown(&tx).await;
}

/// A no-op update on a clean document keeps no seq entry and is acknowledged at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_noop_update_on_a_clean_document_keeps_no_seq() {
    let w = world();
    let tx = spawn_doc(&w, 97_001, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, _ta) = client(&sa, 53);
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    assert_eq!(applied_len(&tx).await, 0);
    assert!(!a.seen.iter().any(|o| matches!(o, Out::Applied(_))), "{:?}", a.seen);
    shutdown(&tx).await;
}

/// A writer's update gets `applied` before `saved`; only a writer's sync has `ackApplied`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_writers_update_gets_applied_and_its_sync_says_so() {
    let w = world();
    let tx = spawn_doc(&w, 97_002, 200, 60_000, "");
    let mut r = attach(&tx, 2, Some("v"), Permission::Read).await;
    let sr = r.next_of("sync").await.unwrap();
    assert!(sr.get("ackApplied").is_none(), "{sr}");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    assert_eq!(sa["ackApplied"], true);
    let (da, ta) = client(&sa, 54);
    ta.insert(&mut da.transact_mut(), 5, "!");
    send(&tx, &a, frame(&whole(&da), Some(7), None, None));
    let applied = a.next_of("applied").await.unwrap();
    assert_eq!(applied["seq"], 7);
    let saved = a.next_of("saved").await.unwrap();
    assert_eq!(saved["seq"], 7);
    shutdown(&tx).await;
}
