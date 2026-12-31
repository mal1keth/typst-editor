//! RF2-03: actor frame path

use super::rf_helpers::*;
use super::*;
use crate::ws::pool::{ApplyOutcome, ApplyPool};

/// D-088.3: once a socket's token is cancelled, its frames still in the mailbox are dropped.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_revoked_socket_frames_are_dropped() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let (conn, rx) = conn(1, None, Permission::Write);
    let conn = ConnInit { identity: "links:u:l1".into(), ..conn };
    let token = conn.revoke.clone();
    let mut a = attach_conn(&tx, conn, rx).await;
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
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "session_capacity_ms=2,session_refill_ms=0");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    for _ in 0..200 {
        send_text(&tx, &a, String::new());
    }
    assert_eq!(a.next_of("never").await, Err((CLOSE_TRY_AGAIN, proto::SLOW_DOWN.to_owned())));
    shutdown(&tx).await;
}

/// N10: an update sent as text, which closes its sender (D-211), is charged its parse.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_a_refused_text_update_is_charged() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "session_capacity_ms=1,session_refill_ms=0");
    let mut a = attach_as(&tx, 1, "user:u", "u:badbytesAAA1", Permission::Write).await;
    a.next_of("sync").await.unwrap();
    send_text(&tx, &a, format!(r#"{{"type":"update","data":[{}1]}}"#, "1,".repeat(1_000_000)));
    assert_eq!(a.next_of("never").await, Err((proto::CLOSE_POLICY, proto::MALFORMED.to_owned())));
    // The same session's next socket is in debt: its valid edit is refused.
    let mut b = attach_as(&tx, 2, "user:u", "u:badbytesAAA1", Permission::Write).await;
    let sb = b.next_of("sync").await.unwrap();
    let (db, tb) = client(&sb, 12);
    tb.insert(&mut db.transact_mut(), 0, "Z");
    send(&tx, &b, frame(&whole(&db), Some(1), None, None));
    assert_eq!(b.next_of("never").await, Err((CLOSE_TRY_AGAIN, proto::SLOW_DOWN.to_owned())));
    shutdown(&tx).await;
}

// ── E1: a real pool (the worker binary next to the test executable; `cargo build` makes it). ──

/// The settings of the pool tests in mirror.rs, with one small slot.
fn pool() -> ApplyPool {
    ApplyPool::new(crate::ws::mirror::tests::config(Duration::from_secs(2), 1))
}

fn spawn_with_pool(w: &World, gen: u64, pool: &ApplyPool) -> Tx {
    start_main(gen, DocDeps { pool: Some(pool.clone()), ..deps(w, 60_000, 60_000, "") }, w.reg.clone())
}

/// E1 (D-072): a panicking actor drops its document's mirror from the pool.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
async fn rf2_panic_drops_the_pool_mirror() {
    let _serial = crate::ws::mirror::tests::serial();
    const GEN: u64 = 93_001;
    let w = world();
    let pool = pool();
    let tx = spawn_with_pool(&w, GEN, &pool);
    let a = open(&tx, 1, "u", 11).await;
    a.edit(&tx, 0, "Z", 1);
    assert_eq!(live_text(&tx).await.as_deref(), Some("ZHello"));
    let sv = a.d.transact().state_vector();
    a.t.insert(&mut a.d.transact_mut(), 0, "Y");
    let delta: Arc<[u8]> = Arc::from(a.d.transact().encode_diff_v1(&sv));
    send_text(&tx, &a, crate::ws::doc::PANIC_FRAME);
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
    let pool = pool();
    let tx = spawn_with_pool(&w, GEN, &pool);
    let a = open(&tx, 1, "u", 11).await;
    a.edit(&tx, 0, "Z", 1);
    assert_eq!(live_text(&tx).await.as_deref(), Some("ZHello"));
    pool.drop_doc(GEN).await;
    a.edit(&tx, 0, "Y", 2);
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
