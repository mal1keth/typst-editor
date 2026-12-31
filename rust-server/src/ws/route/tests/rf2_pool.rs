//! RF2-03: flush_all with a real pool (E1)

use yrs::{Text, Transact};

use super::rf_helpers::*;
use super::*;
use crate::ws::mirror::tests::config;
use crate::ws::pool::{ApplyOutcome, ApplyPool};

/// E1: `flush_all` saves every document and shuts the pool down alongside.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
async fn rf2_flush_all_with_a_real_pool() {
    let _serial = crate::ws::mirror::tests::serial();
    let pool = ApplyPool::new(config(Duration::from_secs(2), 1));
    let w = real_with_pool(60_000, "", Some(pool.clone())).await;
    let mut a = w.open("main.typ", "sessionPOOL01").await;
    let sync = next_json(&mut a, "sync").await.unwrap();
    let mut b = w.open("main.typ", "sessionPOOL02").await;
    next_json(&mut b, "sync").await.unwrap();
    let (d, t) = ydoc(&sync, 61);
    t.insert(&mut d.transact_mut(), 5, " world");
    a.send_raw(Ok(upd(&d, 1)));
    // The relay shows the actor applied it (through the pool); the 60 s debounce leaves it dirty.
    next_json(&mut b, "update").await.unwrap();
    assert_eq!(w.disk().as_deref(), Some("hello"));
    assert_eq!(w.collab.flush_all_report(Duration::from_millis(1500)).await, Vec::<String>::new());
    assert_eq!(w.disk().as_deref(), Some("hello world"));
    assert!(
        matches!(pool.apply(999_999, None, Arc::from(vec![0u8, 0])).await, ApplyOutcome::Busy { .. }),
        "flush_all did not shut the pool down"
    );
    pool.shutdown().await;
}
