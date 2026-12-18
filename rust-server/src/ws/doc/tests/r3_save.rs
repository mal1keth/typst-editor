//! R3-B: save safety from review round 3: X6 (D-095), R1 and the recovery minors (D-099).

use tokio::sync::OwnedMutexGuard;

use super::rf_helpers::*;
use super::*;

/// The Flush an HTTP caller sends under its guard (`Collab::flush_locked`, D-095).
fn held_flush(guard: &Arc<OwnedMutexGuard<()>>, reply: oneshot::Sender<()>) -> DocCmd {
    DocCmd::Flush { held: Some(Arc::downgrade(guard)), reply }
}

/// The `*.typ` recovery files of `project`, as (name, content), by name.
fn typ_files(w: &World, project: &str) -> Vec<(String, String)> {
    let dir = w.st.storage.data_dir().join("recovery").join(project);
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut v: Vec<(String, String)> = rd
        .map(|e| e.unwrap())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".typ"))
        .map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(e.path()).unwrap()))
        .collect();
    v.sort();
    v
}

/// Sends Shutdown and waits at most `within` for its answer.
async fn shutdown_within(tx: &mpsc::UnboundedSender<DocCmd>, within: Duration) -> bool {
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Shutdown { reply }).unwrap();
    tokio::time::timeout(within, r).await.is_ok()
}

fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis()
}

const DAY_MS: u128 = 24 * 3600 * 1000;

/// X6 (review round 3; D-095): the HTTP caller of `flush_locked` (a `DELETE …/files/x`) is
/// dropped mid-flush, after the actor took its Flush and before the save ran, and a pull takes
/// the guard next. The live file must never be written while the pull holds the guard.
/// A current-thread runtime, so the save task (spawned on it) runs only when this test yields.
#[tokio::test]
async fn r3_x6_caller_dropped_mid_flush_never_writes_unguarded() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 41);
    ta.insert(&mut da.transact_mut(), 0, "X");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("XHello"));

    let caller = Arc::new(w.st.project_locks.lock("p").await);
    let (reply, answer) = oneshot::channel();
    tx.send(held_flush(&caller, reply)).unwrap();
    // The actor (its own thread) takes the Flush and spawns the save, which has not run yet.
    std::thread::sleep(Duration::from_millis(300));
    // The client disconnects: the handler's future, its guard and its answer are dropped.
    drop(answer);
    drop(caller);
    // A pull takes the guard next.
    let pull = w.st.project_locks.lock("p").await;
    let at_take = disk(&w);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(disk(&w), at_take, "the live file was written while the pull held the guard");
    drop(pull);
    until(|| disk(&w).as_deref() == Some("XHello")).await;
    shutdown(&tx).await;
}

/// X6 (D-095): a Flush whose caller is already gone when the actor takes it saves like any
/// other save: it waits for the guard, then writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_x6_flush_of_a_gone_caller_takes_the_guard() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 42);
    ta.insert(&mut da.transact_mut(), 0, "Y");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("YHello"));

    let caller = Arc::new(w.st.project_locks.lock("p").await);
    let token = Arc::downgrade(&caller);
    drop(caller);
    let pull = w.st.project_locks.lock("p").await;
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Flush { held: Some(token), reply }).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(disk(&w).as_deref(), Some("Hello"), "written while the pull held the guard");
    drop(pull);
    tokio::time::timeout(Duration::from_secs(5), r).await.expect("flush answered").unwrap();
    assert_eq!(disk(&w).as_deref(), Some("YHello"));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    shutdown(&tx).await;
}

/// R1 (review round 3; D-099): a debounced save waits behind a pull at SIGTERM, writes the
/// recovery file at trigger + `shutdown_guard_wait`, and the pull ends during the drain. The
/// final save then writes the live file too; the recovery file stays, and is not written twice.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_r1_guard_freed_during_the_drain_writes_the_live_file() {
    logs::install();
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 1, 100, 60_000, "shutdown_guard_wait=300", None, None);
    let pull = w.st.project_locks.lock("p").await;
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 43);
    ta.insert(&mut da.transact_mut(), 0, "Z");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(400)).await; // the debounced save waits for the guard
    w.st.shutdown.trigger();
    let end = Instant::now() + Duration::from_secs(2);
    while typ_files(&w, "p").is_empty() && Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let files = typ_files(&w, "p");
    assert_eq!(files.len(), 1, "no recovery file within 2 s of the trigger: {files:?}");
    assert_eq!(files[0].1, "ZHello");
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    // The pull ends during the HTTP drain; flush_all's Shutdown comes after it.
    drop(pull);
    assert!(shutdown_within(&tx, Duration::from_secs(3)).await, "Shutdown not answered in 3 s");
    assert_eq!(disk(&w).as_deref(), Some("ZHello"), "the guard was free, yet the live file was not written");
    let files = typ_files(&w, "p");
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(files[0].1, "ZHello");
    assert!(!logs::with("was written to the live file too").is_empty());
}

/// D-099: a shutdown recovery write never recreates a deleted project's directory: a project
/// deleted (under the guard) while its document's save waits writes no recovery file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_recovery_write_never_recreates_a_deleted_project() {
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 1, 100, 60_000, "shutdown_guard_wait=200", None, None);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    // DELETE /api/projects/p holds the guard while it removes the directories.
    let delete = w.st.project_locks.lock("p").await;
    let (da, ta) = client(&sa, 44);
    ta.insert(&mut da.transact_mut(), 0, "D");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(300)).await;
    w.st.shutdown.trigger();
    w.st.storage.delete_project_dir("p").unwrap();
    w.st.storage.delete_recovery_dir("p").unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let rec = w.st.storage.data_dir().join("recovery").join("p");
    assert!(!rec.exists(), "the deleted project's recovery directory was recreated");
    drop(delete);
    assert!(shutdown_within(&tx, Duration::from_secs(3)).await);
    assert!(!rec.exists());

    let data = w.st.storage.data_dir().to_path_buf();
    let e = crate::ws::doc::write_recovery_file(&data, "pr3gone", "main.typ", "x").unwrap_err();
    assert_eq!(e.kind(), std::io::ErrorKind::NotFound);
    assert!(!data.join("recovery").join("pr3gone").exists());
}

/// D-099: expiry goes by the name's timestamp (`.tmp` leftovers too, when their name has the
/// writer's shape); a file dated in the future is never deleted and is logged.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_scan_expires_by_name_and_keeps_future_files() {
    let project = "pr3future";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let dir = data.join("recovery").join(project);
    std::fs::create_dir_all(&dir).unwrap();
    let now = now_ms();
    let future = dir.join(format!("main.typ.{}.typ", now + 10 * DAY_MS));
    std::fs::write(&future, "future").unwrap();
    // Written just now (a fresh modification time), but named 31 days ago.
    let old_by_name = dir.join(format!("main.typ.{}.typ", now - 31 * DAY_MS));
    std::fs::write(&old_by_name, "old").unwrap();
    let old_tmp = dir.join(format!(".main.typ.{}.typ.00000000000000cc.tmp", now - 31 * DAY_MS));
    std::fs::write(&old_tmp, "partial").unwrap();
    let future_tmp = dir.join(format!(".main.typ.{}.typ.00000000000000dd.tmp", now + 40 * DAY_MS));
    std::fs::write(&future_tmp, "partial").unwrap();
    assert_eq!(crate::ws::doc::scan_recovery(&data).len(), 1);
    assert!(future.exists(), "a file dated in the future was deleted");
    assert!(future_tmp.exists(), "a .tmp dated in the future was deleted");
    assert!(!old_by_name.exists(), "expiry ignored the name's timestamp");
    assert!(!old_tmp.exists(), "a .tmp named 31 days ago stays");
    let lines = logs::with(project);
    let future_name = future.file_name().unwrap().to_string_lossy().into_owned();
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains(&future_name) && l.contains("in the future")), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains("in the future") && l.contains("00000000000000dd")), "{lines:?}");
}

/// D-099: an orphan `.path` sidecar (its `.typ` missing) is reported, and not counted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_scan_reports_orphan_sidecars() {
    let project = "pr3orphan";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let dir = data.join("recovery").join(project);
    std::fs::create_dir_all(&dir).unwrap();
    let sidecar = dir.join(format!("%h{}.{}.path", "ab".repeat(16), now_ms()));
    std::fs::write(&sidecar, "chapters/lost.typ").unwrap();
    assert_eq!(crate::ws::doc::scan_recovery(&data).len(), 0);
    assert!(sidecar.exists());
    let lines = logs::with(project);
    assert!(
        lines.iter().any(|l| l.contains("WARN") && l.contains("orphan") && l.contains("chapters/lost.typ")),
        "{lines:?}"
    );
}

/// D-099: the scan never follows symlinks: a symlinked project directory (or file) is logged
/// and left alone, its target never expired nor counted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_scan_does_not_follow_symlinks() {
    let project = "pr3link";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let root = data.join("recovery");
    std::fs::create_dir_all(root.join(project)).unwrap();
    let outside = data.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    let target_old = outside.join("main.typ.1000.typ");
    std::fs::write(&target_old, "keep me").unwrap();
    let target_fresh = outside.join(format!("main.typ.{}.typ", now_ms()));
    std::fs::write(&target_fresh, "fresh").unwrap();
    std::os::unix::fs::symlink(&outside, root.join(format!("{project}dir"))).unwrap();
    std::os::unix::fs::symlink(&target_old, root.join(project).join("other.typ.1000.typ")).unwrap();
    assert_eq!(crate::ws::doc::scan_recovery(&data).len(), 0);
    assert!(target_old.exists(), "the scan followed a symlink and deleted its target");
    assert!(target_fresh.exists());
    let lines = logs::with(project);
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains("symlink") && l.contains(&format!("{project}dir"))), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("WARN") && l.contains("symlink") && l.contains("other.typ.1000.typ")), "{lines:?}");
}
