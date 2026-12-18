//! RF2-03: actor frame path

use std::path::PathBuf;

use tokio_util::sync::CancellationToken;

use super::rf_helpers::*;
use super::*;
use crate::ws::pool::{ApplyOutcome, ApplyPool, PoolConfig};

/// As `attach`, with the identity, session key and revoke token given (the review's repro patch).
async fn attach_as(
    tx: &mpsc::UnboundedSender<DocCmd>,
    id: u64,
    identity: &str,
    seq_key: &str,
    revoke: CancellationToken,
) -> Sock {
    let (out, rx) = mpsc::unbounded_channel();
    let conn = ConnInit {
        id,
        out,
        queued: Arc::new(AtomicUsize::new(0)),
        permission: Permission::Write,
        user: None,
        identity: identity.into(),
        seq_key: seq_key.into(),
        owner_sid: format!("sid:{seq_key}"),
        revoke,
        wire: crate::ws::wire::Wire::V2,
        resume: None,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    Sock { id, rx, seen: Vec::new() }
}

/// D-088.3: once a socket's token is cancelled, its frames still in the mailbox are dropped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_revoked_socket_frames_are_dropped() {
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 1, 60_000, 60_000, "", None, None);
    let token = CancellationToken::new();
    let mut a = attach_as(&tx, 1, "links:u:l1", "anon:revokeAAA1", token.clone()).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    token.cancel();
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "Z");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert!(b.quiet(300).await.is_none(), "a revoked socket's edit reached the bystander");
    assert_eq!(live_text(&tx).await, None, "a revoked socket's edit was applied");
    shutdown(&tx).await;
}

/// D-083.4: a frame that carries no update is charged at least 20 µs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_ignored_frames_charged_at_least_20us() {
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 1, 60_000, 60_000, "session_capacity_ms=2,session_refill_ms=0", None, None);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    for _ in 0..200 {
        send(&tx, &a, String::new());
    }
    assert_eq!(a.next_of("never").await, Err((CLOSE_TRY_AGAIN, proto::SLOW_DOWN.to_owned())));
    shutdown(&tx).await;
}

/// N10: a frame closed for a non-number element is charged its parse.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_bad_bytes_frame_is_charged() {
    let w = world();
    let (tx, _) = spawn_doc_with(&w, 1, 60_000, 60_000, "session_capacity_ms=1,session_refill_ms=0", None, None);
    let mut a = attach_as(&tx, 1, "user:u", "u:badbytesAAA1", CancellationToken::new()).await;
    a.next_of("sync").await.unwrap();
    let mut s = String::with_capacity(2_000_100);
    s.push_str(r#"{"type":"update","data":["#);
    for _ in 0..1_000_000 {
        s.push_str("1,");
    }
    s.push_str(r#""x"]}"#);
    send(&tx, &a, s);
    assert_eq!(a.next_of("never").await, Err((proto::CLOSE_POLICY, proto::MALFORMED.to_owned())));
    // The same session's next socket is in debt: its valid edit is refused.
    let mut b = attach_as(&tx, 2, "user:u", "u:badbytesAAA1", CancellationToken::new()).await;
    let sb = b.next_of("sync").await.unwrap();
    let (db, tb) = client(&sb, 12);
    tb.insert(&mut db.transact_mut(), 0, "Z");
    send(&tx, &b, frame(&whole(&db), Some(1), None, None));
    assert_eq!(b.next_of("never").await, Err((CLOSE_TRY_AGAIN, proto::SLOW_DOWN.to_owned())));
    shutdown(&tx).await;
}

// ── E1: a real pool (the worker binary next to the test executable; `cargo build` makes it). ──

fn exe() -> PathBuf {
    let me = std::env::current_exe().expect("current_exe");
    // target/<profile>/deps/<test> → target/<profile>/typst-editor-server
    let bin = me.parent().and_then(|d| d.parent()).expect("target dir").join("typst-editor-server");
    assert!(bin.exists(), "{} is missing: run `cargo build` first", bin.display());
    bin
}

/// As mirror.rs tests' `config`, with one small slot.
fn pool_config() -> PoolConfig {
    PoolConfig {
        exe: exe(),
        small_slots: 1,
        apply_deadline: Duration::from_secs(2),
        job_deadline: Duration::from_secs(2),
        load_deadline: Duration::from_secs(30),
        large_structs: 500_000,
        quarantine_for: Duration::from_secs(600),
        idle_drop: Duration::from_secs(600),
    }
}

/// As `spawn_doc_with` (no limit overrides), with the real pool.
fn spawn_with_pool(w: &World, gen: u64, pool: &ApplyPool) -> mpsc::UnboundedSender<DocCmd> {
    let l = Limits::from_config(&w.st.config);
    let (tx, rx) = mpsc::unbounded_channel();
    let deps = DocDeps {
        save_debounce: Duration::from_millis(60_000),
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
        ledger: MemoryLedger::new(1 << 30),
        pool: Some(pool.clone()),
        handle: Handle::current(),
    };
    start("p:main.typ".into(), "p".into(), "main.typ".into(), gen, rx, deps, w.reg.clone()).unwrap();
    tx
}

fn released(w: &World, gen: u64) -> bool {
    w.reg.released.lock().unwrap().iter().any(|(k, g)| k == "p:main.typ" && *g == gen)
}

/// E1 (D-072): a panicking actor drops its document's mirror from the pool.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
async fn rf2_panic_drops_the_pool_mirror() {
    let _serial = crate::ws::mirror::tests::serial();
    const GEN: u64 = 93_001;
    let w = world();
    let pool = ApplyPool::new(pool_config());
    let tx = spawn_with_pool(&w, GEN, &pool);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "Z");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("ZHello"));
    let sv = da.transact().state_vector();
    ta.insert(&mut da.transact_mut(), 0, "Y");
    let delta: Arc<[u8]> = Arc::from(da.transact().encode_diff_v1(&sv));
    send(&tx, &a, crate::ws::doc::PANIC_FRAME.to_owned());
    until(|| tx.is_closed() && released(&w, GEN)).await;
    assert_eq!(pool.apply(GEN, None, delta).await, ApplyOutcome::Missing { charge_to: None });
    pool.shutdown().await;
}

/// E1 (M5): the time `prove` spends reloading a lost mirror is measured apart from the frame.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
async fn rf2_rebuild_is_measured_apart() {
    let _serial = crate::ws::mirror::tests::serial();
    const GEN: u64 = 93_002;
    let w = world();
    let pool = ApplyPool::new(pool_config());
    let tx = spawn_with_pool(&w, GEN, &pool);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "Z");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("ZHello"));
    pool.drop_doc(GEN).await;
    ta.insert(&mut da.transact_mut(), 0, "Y");
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("YZHello"));
    let last = {
        let parts = crate::ws::doc::frames::LAST_PARTS.lock().unwrap_or_else(|e| e.into_inner());
        parts.iter().rev().find(|(g, _, _)| *g == GEN).map(|(_, _, rebuild)| *rebuild)
    };
    let rebuild = last.expect("the second edit recorded its parts");
    assert!(rebuild > Duration::ZERO, "the mirror's reload was not measured apart: {rebuild:?}");
    shutdown(&tx).await;
    pool.shutdown().await;
}
