//! RF2-03: flush_all with a real pool (E1)

use std::path::PathBuf;

use yrs::{Text, Transact};

use super::rf_helpers::*;
use super::*;
use crate::ws::pool::{ApplyOutcome, ApplyPool, PoolConfig};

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

/// As `real_with`, with the given pool.
async fn real_with_pool(save_ms: u64, pool: &ApplyPool) -> Real {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_string_lossy().into_owned();
    let debounce = save_ms.to_string();
    let config = crate::config::Config::from_lookup(move |k| match k {
        "DATA_DIR" => Some(data.clone()),
        "YJS_SAVE_DEBOUNCE_MS" => Some(debounce.clone()),
        "YJS_TEST_LIMITS" => Some(String::new()),
        _ => None,
    })
    .unwrap();
    let state = AppState::new(config).unwrap();
    seed(&state).await;
    let root = state.storage.projects_dir().join(PROJECT);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.typ"), "hello").unwrap();
    let deps = CollabDeps {
        config: state.config.clone(),
        db: state.db.clone(),
        storage: state.storage.clone(),
        thumbnails: state.thumbnails.clone(),
        locks: state.project_locks.clone(),
        shutdown: state.shutdown.clone(),
        pool: Some(pool.clone()),
    };
    let collab = Collab::new(deps);
    Real { _dir: dir, state, collab }
}

/// E1: `flush_all` saves every document and shuts the pool down alongside.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[allow(clippy::await_holding_lock)]
async fn rf2_flush_all_with_a_real_pool() {
    let _serial = crate::ws::mirror::tests::serial();
    let pool = ApplyPool::new(pool_config());
    let w = real_with_pool(60_000, &pool).await;
    let mut a = w.open("main.typ", "sessionPOOL01").await;
    let sync = next_json(&mut a, "sync").await.unwrap();
    let mut b = w.open("main.typ", "sessionPOOL02").await;
    next_json(&mut b, "sync").await.unwrap();
    let (d, t) = ydoc(&sync, 61);
    t.insert(&mut d.transact_mut(), 5, " world");
    a.send(&upd(&d, 1));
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
