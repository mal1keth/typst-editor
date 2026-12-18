//! WF1 (D-447.8): a final save that fails to write while the document unloads writes a recovery file.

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
async fn wf1_failed_final_write_at_shutdown_writes_a_recovery_file() {
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 1, 60_000, 60_000, "", None, None);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 11);
    // Make the live file unwritable: a directory sits where the atomic rename must land.
    let live = w.st.storage.data_dir().join("projects").join("p").join("main.typ");
    let _ = (live.clone(), std::fs::remove_file(&live));
    std::fs::create_dir_all(&live).unwrap();
    ta.insert(&mut da.transact_mut(), 0, "ZZZ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(300)).await;
    w.st.shutdown.trigger();
    assert!(tokio::time::timeout(Duration::from_secs(10), async {
        let (reply, r) = oneshot::channel();
        tx.send(DocCmd::Shutdown { reply }).unwrap();
        let _ = r.await;
    })
    .await
    .is_ok());
    assert_eq!(typ_files(&w, "p"), vec!["ZZZHello".to_string()]);
}
