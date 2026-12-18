//! RF-03: actor lifecycle

use super::rf_helpers::*;
use super::*;

/// As `spawn_at` (generation 1), with limit overrides and the save debounce.
fn spawn_at_with(w: &World, project: &str, file: &str, save_ms: u64, limits: &str) -> mpsc::UnboundedSender<DocCmd> {
    let mut l = Limits::from_config(&w.st.config);
    l.apply_overrides(limits);
    let (tx, rx) = mpsc::unbounded_channel();
    let deps = DocDeps {
        save_debounce: Duration::from_millis(save_ms),
        gc_delay: Duration::from_secs(60),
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
        ledger: MemoryLedger::new(1 << 30),
        pool: None,
        handle: Handle::current(),
    };
    start(doc_key(project, file), project.into(), file.into(), 1, rx, deps, w.reg.clone()).unwrap();
    tx
}

fn released(w: &World, gen: u64) -> bool {
    w.reg.released.lock().unwrap().iter().any(|(k, g)| k == "p:main.typ" && *g == gen)
}

/// Waits at most `within` for `f`.
async fn within(within: Duration, mut f: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + within;
    while Instant::now() < end {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    f()
}

/// The files in `DATA_DIR/recovery/<project>/`, as (name, content).
fn recovery_files(w: &World, project: &str) -> Vec<(String, String)> {
    let dir = w.st.storage.data_dir().join("recovery").join(project);
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut v: Vec<(String, String)> = rd
        .map(|e| {
            let e = e.unwrap();
            (e.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(e.path()).unwrap())
        })
        .collect();
    v.sort();
    v
}

/// `<encoded>.<unix-ms>.typ`
fn is_recovery_name(name: &str, encoded: &str) -> bool {
    let Some(rest) = name.strip_prefix(&format!("{encoded}.")) else { return false };
    let Some(ms) = rest.strip_suffix(".typ") else { return false };
    !ms.is_empty() && ms.bytes().all(|b| b.is_ascii_digit())
}

/// I1 / M1 (adopts `review_origin_overflow_panics_and_leaves_a_zombie`): an origin clock of
/// u32::MAX is refused 1008 Malformed; the actor lives on, keeps the edit, and serves the next
/// socket in the same lineage.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_origin_clock_overflow_is_refused() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 11);
    t.insert(&mut d.transact_mut(), 0, "Z");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("ZHello"));
    let mut u = Vec::new();
    vu(&mut u, 1);
    vu(&mut u, 1);
    vu(&mut u, 777);
    vu(&mut u, 0);
    u.push(0x84);
    vu(&mut u, 12345);
    vu(&mut u, u64::from(u32::MAX));
    vu(&mut u, 1);
    u.push(b'x');
    vu(&mut u, 0);
    send(&tx, &a, frame(&u, Some(2), None, None));
    assert_eq!(a.next_of("never").await, Err((1008, proto::STRUCTURAL_LIMIT.to_owned())));
    assert_eq!(live_text(&tx).await.as_deref(), Some("ZHello"));
    let mut b = attach(&tx, 2, Some("u"), Permission::Write).await;
    let sb = b.next_of("sync").await.unwrap();
    assert_eq!(sb["lineage"], sa["lineage"]);
    let (db, tb) = client(&sb, 12);
    assert_eq!(text(&db, &tb), "ZHello");
    assert!(w.reg.released.lock().unwrap().is_empty());
    shutdown(&tx).await;
}

/// I5: a timer armed by an actor that is preempted right after the spawn still fires its save
/// and its GC (the deadline is taken once, before the spawn).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_save_and_gc_timers_fire_after_a_slow_arm() {
    *crate::ws::doc::ARM_DELAY.lock().unwrap() = Some((9001, Duration::from_millis(30)));
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 9001, 100, 100, "", None, None);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 21);
    t.insert(&mut d.transact_mut(), 0, "S");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    let saved = tokio::time::timeout(Duration::from_secs(3), a.next_of("saved")).await;
    assert_eq!(saved.expect("the debounced save never fired").unwrap()["seq"], 1);
    assert_eq!(disk(&w).as_deref(), Some("SHello"));
    tx.send(DocCmd::Detach { conn_id: 1 }).unwrap();
    let gone = within(Duration::from_secs(3), || released(&w, 9001)).await;
    *crate::ws::doc::ARM_DELAY.lock().unwrap() = None;
    assert!(gone, "the GC timer never fired");
    shutdown(&tx).await;
}

/// I1: a panicking actor releases its entry and its ledger row, drops its sockets' senders and
/// closes its mailbox (the socket layer then closes 1011).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_panic_releases_and_closes_the_mailbox() {
    let w = world();
    let ledger = MemoryLedger::new(1 << 30);
    let (tx, _) = spawn_doc_with(&w, 9002, 60_000, 60_000, "", None, Some(ledger.clone()));
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    assert!(ledger.total() > 0);
    send(&tx, &a, crate::ws::doc::PANIC_FRAME.to_owned());
    let end = tokio::time::timeout(Duration::from_secs(3), async {
        while a.rx.recv().await.is_some() {}
    })
    .await;
    assert!(end.is_ok(), "the socket's sender outlived the actor");
    until(|| released(&w, 9002) && tx.is_closed()).await;
    assert_eq!(ledger.total(), 0);
}

/// I9 (D-078.1): a connect sync is charged to the identity and the process.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_connect_sync_is_charged() {
    let w = world();
    let (tx, budgets) = spawn_doc_with(&w, 1, 60_000, 60_000, "process_capacity_ms=0,process_refill_ms=0", None, None);
    assert!(!budgets.overloaded_for("user:u"));
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    assert!(budgets.overloaded_for("user:u"));
    shutdown(&tx).await;
}

/// M2 / I12c: memory relief that names a socketless document unloads it quietly (a Gc ending:
/// saved, released, no close).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_relief_unloads_a_socketless_document() {
    let w = world();
    let ledger = MemoryLedger::new(10_000_000);
    let (tx, _) = spawn_doc_with(&w, 9003, 60_000, 60_000, "", None, Some(ledger.clone()));
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 31);
    t.insert(&mut d.transact_mut(), 0, "R");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("RHello"));
    tx.send(DocCmd::Detach { conn_id: 1 }).unwrap();
    ledger.set(999, 20_000_000);
    ledger.set_sockets(999, 1);
    tx.send(DocCmd::QuietTimer).unwrap();
    assert!(within(Duration::from_secs(3), || released(&w, 9003)).await, "relief did not unload");
    assert_eq!(disk(&w).as_deref(), Some("RHello"));
    until(|| tx.is_closed()).await;
}

/// M2's twin: a document with a socket is never unloaded by relief.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_relief_keeps_a_document_with_a_socket() {
    let w = world();
    let ledger = MemoryLedger::new(10_000_000);
    let (tx, _) = spawn_doc_with(&w, 9004, 60_000, 60_000, "", None, Some(ledger.clone()));
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 32);
    t.insert(&mut d.transact_mut(), 0, "K");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("KHello"));
    ledger.set(999, 20_000_000);
    ledger.set_sockets(999, 1);
    tx.send(DocCmd::QuietTimer).unwrap();
    // SWARM-PATCH(B1): D-203's `applied` for seq 1 is queued before the quiet period.
    a.next_of("applied").await.unwrap();
    assert!(a.quiet(300).await.is_none());
    assert!(!released(&w, 9004));
    assert_eq!(live_text(&tx).await.as_deref(), Some("KHello"));
    shutdown(&tx).await;
}

/// I6 (D-076 amended): with the project guard held elsewhere, the shutdown save waits at most
/// `shutdown_guard_wait`, then writes a recovery file and leaves the live file untouched.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_shutdown_save_does_not_wait_for_a_held_guard() {
    let project = "prf03guard";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let tx = spawn_at_with(&w, project, "main.typ", 60_000, "shutdown_guard_wait=200");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 41);
    t.insert(&mut d.transact_mut(), 0, "G");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("GHello"));
    let live_before = std::fs::read(w.st.storage.projects_dir().join(project).join("main.typ")).unwrap();
    let guard = w.st.project_locks.lock(project).await;
    let done = tokio::time::timeout(Duration::from_secs(3), shutdown(&tx)).await;
    assert!(done.is_ok(), "the shutdown save waited for the held guard");
    assert_eq!(a.next_of("saved").await, Err((1001, proto::SHUTTING_DOWN.to_owned())));
    let files = recovery_files(&w, project);
    assert_eq!(files.len(), 1, "{files:?}");
    assert!(is_recovery_name(&files[0].0, "main.typ"), "{files:?}");
    assert_eq!(files[0].1, "GHello");
    let warn = logs::with(project);
    assert!(warn.iter().any(|l| l.contains("WARN") && l.contains("recovery") && l.contains("\"main.typ\"")), "{warn:?}");
    drop(guard);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let live_after = std::fs::read(w.st.storage.projects_dir().join(project).join("main.typ")).unwrap();
    assert_eq!(live_after, live_before);
}

/// I6: a debounced save already waiting for the guard is cancelled by the shutdown; the final
/// save then writes the recovery file after `shutdown_guard_wait`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_shutdown_cancels_a_save_waiting_for_the_guard() {
    let project = "prf03wait";
    let w = world_at(project, false, &[("sub/main.typ", b"Hello")]);
    let tx = spawn_at_with(&w, project, "sub/main.typ", 50, "shutdown_guard_wait=200");
    let guard = w.st.project_locks.lock(project).await;
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 42);
    t.insert(&mut d.transact_mut(), 0, "W");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    // The debounced save fires and waits for the guard.
    tokio::time::sleep(Duration::from_millis(250)).await;
    let done = tokio::time::timeout(Duration::from_secs(3), shutdown(&tx)).await;
    assert!(done.is_ok(), "the shutdown waited for the held guard");
    let files = recovery_files(&w, project);
    assert_eq!(files.len(), 1, "{files:?}");
    assert!(is_recovery_name(&files[0].0, "sub%2Fmain.typ"), "{files:?}");
    assert_eq!(files[0].1, "WHello");
    drop(guard);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(disk_at(&w, project, "sub/main.typ").as_deref(), Some("Hello"));
}

/// I6: when the guard is free the shutdown save writes the live file and no recovery file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_shutdown_with_a_free_guard_writes_the_live_file() {
    let project = "prf03free";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let tx = spawn_at_with(&w, project, "main.typ", 60_000, "shutdown_guard_wait=200");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (d, t) = client(&sa, 43);
    t.insert(&mut d.transact_mut(), 0, "F");
    send(&tx, &a, frame(&whole(&d), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("FHello"));
    shutdown(&tx).await;
    assert_eq!(disk_at(&w, project, "main.typ").as_deref(), Some("FHello"));
    assert!(recovery_files(&w, project).is_empty());
}

/// D-076 amended, item 2: the startup scan logs one WARN line per recovery file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf03_startup_scan_logs_recovery_files() {
    let project = "prf03scan";
    let w = world_at(project, false, &[("main.typ", b"Hello")]);
    let data = w.st.storage.data_dir().to_path_buf();
    let path = crate::ws::doc::write_recovery_file(&data, project, "a/b.typ", "text").unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "text");
    assert!(is_recovery_name(&path.file_name().unwrap().to_string_lossy(), "a%2Fb.typ"));
    assert_eq!(crate::ws::doc::scan_recovery(&data).len(), 1);
    let lines = logs::with(project);
    assert!(
        lines.iter().any(|l| l.contains("WARN") && l.contains("\"a/b.typ\"") && l.contains(&*path.to_string_lossy())),
        "{lines:?}"
    );
}
