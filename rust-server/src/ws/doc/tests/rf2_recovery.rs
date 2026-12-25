//! RF2-04: shutdown recovery

use super::rf_helpers::*;
use super::*;

/// N2 (adopts `review_shutdown_during_gc_unload_waits_for_the_guard`): a GC unload whose final
/// save waits for a held guard when shutdown starts writes a recovery file within
/// `shutdown_guard_wait`, and leaves the live file alone (D-084).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_shutdown_during_gc_unload_writes_recovery() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 100, "shutdown_guard_wait=200");
    let a = open(&tx, 1, "u", 11).await;
    a.edit(&tx, 0, "Z", 1);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let g = w.st.project_locks.lock("p").await;
    tx.send(DocCmd::Detach { conn_id: 1 }).unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;
    w.st.shutdown.trigger();
    shutdown_within(&tx, 3).await;
    assert_eq!(recovered(&w), ["ZHello"]);
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    drop(g);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
}

/// N2: a reset's final save waiting for a held guard writes a recovery file once shutdown starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_shutdown_during_reset_writes_recovery() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "shutdown_guard_wait=200,soft_structs=0,hard_structs=0,compact_quiet=60000");
    let g = w.st.project_locks.lock("p").await;
    let mut a = open(&tx, 1, "u", 12).await;
    a.edit(&tx, 0, "R", 1);
    // The reset's final save waits for the guard; its sockets close once it is done.
    tokio::time::sleep(Duration::from_millis(300)).await;
    w.st.shutdown.trigger();
    shutdown_within(&tx, 3).await;
    // D-207: the sender of the resetting (HARD-refused) frame gets SIZE_LIMIT.
    assert_eq!(a.next_of("never").await, Err((1013, proto::SIZE_LIMIT.to_owned())));
    assert_eq!(recovered(&w), ["Hello"]);
    drop(g);
}

/// N2: a debounced Live save waiting for the guard writes the recovery file at the shutdown
/// trigger (SIGTERM), before any Shutdown command; the final save does not write it again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_waiting_live_save_recovers_at_sigterm() {
    let w = world();
    let tx = spawn_doc(&w, 1, 100, 60_000, "shutdown_guard_wait=200");
    let g = w.st.project_locks.lock("p").await;
    let a = open(&tx, 1, "u", 13).await;
    a.edit(&tx, 0, "Z", 1);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(recovered(&w).is_empty());
    w.st.shutdown.trigger();
    let end = Instant::now() + Duration::from_secs(2);
    while recovered(&w).is_empty() && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(recovered(&w), ["ZHello"], "no recovery file within 2 s of the trigger");
    shutdown_within(&tx, 3).await;
    assert_eq!(recovered(&w).len(), 1);
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    drop(g);
}

/// N7 (D-085.1): an encoded path over 150 B gets a hashed name with a sidecar holding the path.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_long_path_recovery_uses_a_hashed_name() {
    let project = "prf2long";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let long = format!("chapters/{}/main.typ", "章".repeat(80));
    let path = crate::ws::doc::write_recovery_file(&data, project, &long, "text").unwrap();
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    assert!(name.starts_with("%h") && name.ends_with(".typ") && name.len() <= 64, "{name}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "text");
    let sidecar = path.with_file_name(format!("{}.path", name.strip_suffix(".typ").unwrap()));
    assert_eq!(std::fs::read_to_string(&sidecar).unwrap(), long);
    assert_eq!(crate::ws::doc::scan_recovery(&data).len(), 1);
    let lines = logs::with(project);
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains(&format!("{long:?}"))), "{lines:?}");

    // The boundary: 150 encoded bytes stay readable, 151 are hashed.
    // R3-B: a recovery file is written only for a project that still exists (D-099).
    w.st.storage.ensure_project_dir("prf2edge").unwrap();
    let at = "a".repeat(150);
    let p150 = crate::ws::doc::write_recovery_file(&data, "prf2edge", &at, "x").unwrap();
    assert!(p150.file_name().unwrap().to_string_lossy().starts_with(&format!("{at}.")), "{p150:?}");
    let over = "a".repeat(151);
    let p151 = crate::ws::doc::write_recovery_file(&data, "prf2edge", &over, "y").unwrap();
    assert!(p151.file_name().unwrap().to_string_lossy().starts_with("%h"), "{p151:?}");
}

/// N8 (D-085.3): the scan WARNs about `.tmp` leftovers (not counted) and deletes files older
/// than 30 days, one WARN each.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_scan_reports_tmp_and_expires_old_files() {
    let project = "prf2scan";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let fresh = crate::ws::doc::write_recovery_file(&data, project, "main.typ", "fresh").unwrap();
    let dir = data.join("recovery").join(project);
    let old = dir.join("main.typ.1000.typ");
    std::fs::write(&old, "old").unwrap();
    let tmp = dir.join(".main.typ.5000.00000000000000aa.tmp");
    std::fs::write(&tmp, "partial").unwrap();
    let old_tmp = dir.join(".main.typ.4000.00000000000000bb.tmp");
    let f = std::fs::File::create(&old_tmp).unwrap();
    f.set_modified(std::time::SystemTime::now() - Duration::from_secs(31 * 24 * 3600)).unwrap();
    drop(f);
    assert_eq!(crate::ws::doc::scan_recovery(&data).len(), 1);
    assert!(!old.exists(), "the 30-day-old file stays");
    assert!(fresh.exists());
    assert!(tmp.exists(), "a fresh .tmp is reported, not deleted");
    assert!(!old_tmp.exists(), "the 30-day-old .tmp stays");
    let lines = logs::with(project);
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains("incomplete recovery file") && l.contains(".main.typ.5000")), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains("main.typ.1000.typ") && l.contains("30 days")), "{lines:?}");

    // A project directory left empty is removed.
    let lone = data.join("recovery").join("prf2empty");
    std::fs::create_dir_all(&lone).unwrap();
    std::fs::write(lone.join("main.typ.1000.typ"), "old").unwrap();
    crate::ws::doc::scan_recovery(&data);
    assert!(!lone.exists());
}

/// N8 (D-085.4): deleting a project deletes its recovery files.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_project_delete_removes_recovery() {
    let project = "prf2del";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let root = data.join(crate::storage::RECOVERY_DIR);
    // R3-B: a recovery file is written only for a project that still exists (D-099).
    for p in ["prf2del1", "prf2del2", "prf2keep"] {
        w.st.storage.ensure_project_dir(p).unwrap();
    }
    crate::ws::doc::write_recovery_file(&data, "prf2del1", "main.typ", "a").unwrap();
    crate::ws::doc::write_recovery_file(&data, "prf2del2", "main.typ", "b").unwrap();
    crate::ws::doc::write_recovery_file(&data, "prf2keep", "main.typ", "c").unwrap();
    w.st.storage.delete_recovery_dir("prf2del1").unwrap();
    assert!(!root.join("prf2del1").exists());
    // Nothing there is fine too.
    w.st.storage.delete_recovery_dir("prf2del1").unwrap();
    assert!(w.st.storage.delete_recovery_dir("../x").is_err());
    w.st.storage.remove_project_dirs(&["prf2del2".to_owned()]);
    assert!(!root.join("prf2del2").exists());
    assert!(root.join("prf2keep").exists());
}

/// D-447.2: a save refused by the account quota keeps the document dirty, like a failed write.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn qf2_over_quota_save_closes_1009_and_recovers_at_shutdown() {
    let mut w = world();
    let data = w.st.storage.data_dir().to_path_buf();
    w.st.storage = w.st.storage.clone().with_quota(crate::quota::Quota::new(10, 0, 0, &data));
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = open(&tx, 1, "u", 11).await;
    a.edit(&tx, 0, "ZZZZZZZZZZZZZZZZZZZZ", 1);
    let closed = a.next_of("never").await.unwrap_err();
    assert_eq!(closed, (1009, crate::quota::QUOTA_CLOSE_REASON.to_string()));
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    // The document is still dirty and loaded: SIGTERM's shutdown writes its text to a recovery file.
    w.st.shutdown.trigger();
    shutdown_within(&tx, 10).await;
    assert_eq!(recovered(&w), ["ZZZZZZZZZZZZZZZZZZZZHello"]);
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
}

/// D-447.8: a final save that fails to write while the document unloads writes a recovery file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn wf1_failed_final_write_at_shutdown_writes_a_recovery_file() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let a = open(&tx, 1, "u", 11).await;
    // Make the live file unwritable: a directory sits where the atomic rename must land.
    let live = w.st.storage.data_dir().join("projects").join("p").join("main.typ");
    std::fs::remove_file(&live).unwrap();
    std::fs::create_dir_all(&live).unwrap();
    a.edit(&tx, 0, "ZZZ", 1);
    tokio::time::sleep(Duration::from_millis(300)).await;
    w.st.shutdown.trigger();
    shutdown_within(&tx, 10).await;
    assert_eq!(recovered(&w), ["ZZZHello"]);
}
