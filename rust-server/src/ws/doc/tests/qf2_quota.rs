//! QF2 (D-447.2): a save refused by the account quota keeps the document dirty, like a failed write.

use super::rf_helpers::*;
use super::*;

fn typ_files(w: &World, project: &str) -> Vec<String> {
    let dir = w.st.storage.data_dir().join("recovery").join(project);
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    rd.map(|e| e.unwrap())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".typ"))
        .map(|e| std::fs::read_to_string(e.path()).unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn qf2_over_quota_save_closes_1009_and_recovers_at_shutdown() {
    let mut w = world();
    let data = w.st.storage.data_dir().to_path_buf();
    w.st.storage = w.st.storage.clone().with_quota(crate::quota::Quota::new(10, 0, 0, &data));
    let (tx, _) = spawn_doc_with(&w, 1, 50, 60_000, "", None, None);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "ZZZZZZZZZZZZZZZZZZZZ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    let closed = a.next_of("never").await.unwrap_err();
    assert_eq!(closed, (1009, crate::quota::QUOTA_CLOSE_REASON.to_string()));
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    // The document is still dirty and loaded: SIGTERM's shutdown writes its text to a recovery file.
    w.st.shutdown.trigger();
    assert!(tokio::time::timeout(Duration::from_secs(10), async {
        let (reply, r) = oneshot::channel();
        tx.send(DocCmd::Shutdown { reply }).unwrap();
        let _ = r.await;
    })
    .await
    .is_ok());
    assert_eq!(typ_files(&w, "p"), vec!["ZZZZZZZZZZZZZZZZZZZZHello".to_string()]);
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
}
