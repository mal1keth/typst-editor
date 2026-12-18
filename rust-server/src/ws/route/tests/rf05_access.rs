//! RF-05: access (I8, I11), memory relief (M2), shutdown flush (I6) and actor death (I1).

use super::rf_helpers::*;
use super::*;
use crate::ws::doc::DocRegistry;
use crate::ws::protocol::{ACCESS_CHANGED, CLOSE_INTERNAL, SERVER_ERROR, SLOW_DOWN};
use crate::ws::types::ConnInit;
use tokio::sync::oneshot;
use yrs::{Text, Transact};

/// I8 (D-077, now D-086): link holders are charged to their link's identity
/// `links:<minter>:<linkId>`, never to the minter's own bucket, nor to the minter's other links.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf05_link_spend_never_slows_the_minter() {
    let w = real(100).await;
    // A second write link of `writer`.
    w.state
        .db
        .call(|c| {
            c.execute(
                "INSERT INTO share_links (id, project_id, token, permission, created_by, expires_at, max_uses, use_count, is_active)
                 VALUES ('l10', 'proj1', 'wl10', 'write', 'writer', NULL, NULL, 0, 1)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    // Two kills start the cooldown of the link identity (the minter of `wl` is `writer`).
    for _ in 0..2 {
        w.collab.budgets().note_kill("sid", "links:writer:l2");
    }
    assert!(w.collab.budgets().in_cooldown("links:writer:l2"));
    assert!(!w.collab.budgets().in_cooldown("user:writer"));
    // The link holder is cut off ...
    let mut holder = w.open_as("main.typ", "v=2&session=holderAAAA1&shareToken=wl", None).await;
    assert_eq!(next_json(&mut holder, "sync").await, Err((CLOSE_TRY_AGAIN, SLOW_DOWN.to_owned())));
    // ... a holder of the minter's other write link is not ...
    let mut other = w.open_as("main.typ", "v=2&session=holderAAAA9&shareToken=wl10", None).await;
    next_json(&mut other, "sync").await.expect("another link of the minter connects");
    // ... and the minter's own socket edits on.
    let mut own = w.open_as("main.typ", "v=2&session=writerAAAA1", Some("writer")).await;
    let sync = next_json(&mut own, "sync").await.expect("the minter connects");
    let (d, t) = ydoc(&sync, 31);
    t.insert(&mut d.transact_mut(), 5, "!");
    own.send(&upd(&d, 1));
    next_json(&mut own, "saved").await.expect("the minter's edit is acknowledged");
}

/// I11 (D-079): revoking a link closes the sockets it raised, with 1013 ACCESS_CHANGED, and
/// nothing they send afterwards is applied; an owner socket that merely carries the link stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf05_revoking_a_link_closes_its_sockets() {
    let w = real(100).await;
    let mut holder = w.open_as("main.typ", "v=2&session=holderAAAA2&shareToken=wl", None).await;
    let mut owner = w.open_as("main.typ", "v=2&session=ownerAAAA2&shareToken=wl", Some("owner")).await;
    let sh = next_json(&mut holder, "sync").await.unwrap();
    let so = next_json(&mut owner, "sync").await.unwrap();
    // Presence follows the sync: the sockets have joined.
    next_json(&mut holder, "presence").await.unwrap();
    next_json(&mut owner, "presence").await.unwrap();
    assert_eq!(w.collab.revoke_link(PROJECT, "l2"), 1, "only the holder's permission came from the link");
    assert_eq!(next_json(&mut holder, "never").await, Err((CLOSE_TRY_AGAIN, ACCESS_CHANGED.to_owned())));
    // A frame sent after the close is not forwarded.
    let (dh, th) = ydoc(&sh, 41);
    th.insert(&mut dh.transact_mut(), 0, "X");
    let _ = holder.tx.as_ref().unwrap().send(Ok(Message::Text(upd(&dh, 1).into())));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(w.disk().as_deref(), Some("hello"), "the revoked socket's edit was applied");
    // The owner's socket still edits.
    let (d, t) = ydoc(&so, 42);
    t.insert(&mut d.transact_mut(), 5, "O");
    owner.send(&upd(&d, 1));
    next_json(&mut owner, "saved").await.expect("the owner keeps editing");
    for _ in 0..300 {
        if w.disk().as_deref() == Some("helloO") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(w.disk().as_deref(), Some("helloO"));
}

// ── A fake actor for relief and flush. ──

#[derive(Default)]
struct Cmds {
    log: Mutex<Vec<String>>,
    /// Shutdown replies of documents that never answer.
    held: Mutex<Vec<oneshot::Sender<()>>>,
}

fn quiet_actor(spawn: ActorSpawn, cmds: Arc<Cmds>, silent: &'static str) {
    let ActorSpawn { gen, key, mut rx, .. } = spawn;
    tokio::spawn(async move {
        let mut conns: Vec<ConnInit> = Vec::new();
        while let Some(cmd) = rx.recv().await {
            match cmd {
                DocCmd::Attach { conn, reply, .. } => {
                    push_text(&conn.out, &conn.queued, format!(r#"{{"type":"sync","gen":{gen}}}"#).into());
                    conns.push(conn);
                    let _ = reply.send(AttachReply::Attached);
                }
                DocCmd::QuietTimer => cmds.log.lock().unwrap().push(format!("quiet {gen}")),
                DocCmd::Shutdown { reply } => {
                    cmds.log.lock().unwrap().push(format!("shutdown {gen}"));
                    if key.ends_with(silent) {
                        cmds.held.lock().unwrap().push(reply);
                    } else {
                        let _ = reply.send(());
                    }
                }
                DocCmd::Detach { conn_id } => conns.retain(|c| c.id != conn_id),
                _ => {}
            }
        }
    });
}

async fn quiet_world(test_limits: &str, silent: &'static str) -> (Real, Arc<Cmds>) {
    let w = real_with(60_000, test_limits).await;
    let cmds: Arc<Cmds> = Arc::default();
    let c = cmds.clone();
    let deps = CollabDeps {
        config: w.state.config.clone(),
        db: w.state.db.clone(),
        storage: w.state.storage.clone(),
        thumbnails: w.state.thumbnails.clone(),
        locks: w.state.project_locks.clone(),
        shutdown: w.state.shutdown.clone(),
        pool: None,
    };
    let collab = Collab::with_spawner(deps, Arc::new(move |s: ActorSpawn| quiet_actor(s, c.clone(), silent)));
    (Real { collab, ..w }, cmds)
}

/// M2: memory relief posts a `QuietTimer` to a document it would unload, never a `Shutdown`
/// (the actor decides: it unloads only without sockets).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf05_relief_posts_quiet_timer() {
    let (w, cmds) = quiet_world("memory_budget_bytes=1000", "").await;
    let mut a = w.open("main.typ", "sessionAAAA5").await;
    let sync = a.text().await;
    let gen: u64 = serde_json::from_str::<serde_json::Value>(&sync).unwrap()["gen"].as_u64().unwrap();
    w.collab.ledger().set(gen, 5_000);
    w.collab.ledger().set_sockets(gen, 0);
    assert!(w.collab.ledger().over_budget());
    crate::ws::ActorRegistry(Arc::downgrade(&w.collab.inner)).relieve();
    for _ in 0..200 {
        if !cmds.log.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(*cmds.log.lock().unwrap(), vec![format!("quiet {gen}")]);
}

/// I6: `flush_all_report` names the documents that have not answered after `log_after`, then
/// keeps waiting for them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf05_flush_reports_unanswered_documents() {
    let (w, cmds) = quiet_world("", "other.typ").await;
    std::fs::write(w.state.storage.projects_dir().join(PROJECT).join("other.typ"), "o").unwrap();
    let mut a = w.open("main.typ", "sessionAAAA6").await;
    let mut b = w.open("other.typ", "sessionBBBB6").await;
    a.text().await;
    b.text().await;
    let collab = w.collab.clone();
    let report = tokio::spawn(async move { collab.flush_all_report(Duration::from_millis(300)).await });
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(!report.is_finished(), "it keeps waiting for the silent document");
    cmds.held.lock().unwrap().clear();
    let unanswered = tokio::time::timeout(Duration::from_secs(3), report).await.expect("returns once answered").unwrap();
    assert_eq!(unanswered, vec![format!("{PROJECT}:other.typ")]);
}

/// I1 end to end (D-072): a panicking actor closes every socket of its document 1011, and a
/// new socket gets a new actor and a sync.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf05_panic_closes_every_socket() {
    let w = real(60_000).await;
    let mut a = w.open("main.typ", "sessionAAAA7").await;
    let mut b = w.open_as("main.typ", "v=2&session=sessionBBBB7", Some("writer")).await;
    next_json(&mut a, "sync").await.unwrap();
    next_json(&mut b, "sync").await.unwrap();
    a.send(crate::ws::doc::PANIC_FRAME);
    assert_eq!(next_json(&mut a, "never").await, Err((CLOSE_INTERNAL, SERVER_ERROR.to_owned())));
    assert_eq!(next_json(&mut b, "never").await, Err((CLOSE_INTERNAL, SERVER_ERROR.to_owned())));
    let mut c = w.open("main.typ", "sessionCCCC7").await;
    next_json(&mut c, "sync").await.expect("a new socket syncs");
}

/// D-076 amended, end to end: SIGTERM (the shutdown trigger, then `flush_all`) with a dirty
/// document while another task holds the project guard writes a recovery file with the
/// document's text and leaves the live file byte for byte unchanged.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf05_shutdown_with_held_guard_leaves_a_recovery_file() {
    let w = real_with(60_000, "shutdown_guard_wait=200").await;
    let mut a = w.open("main.typ", "sessionAAAA8").await;
    let sync = next_json(&mut a, "sync").await.unwrap();
    let mut b = w.open_as("main.typ", "v=2&session=sessionBBBB8", Some("writer")).await;
    next_json(&mut b, "sync").await.unwrap();
    let (d, t) = ydoc(&sync, 51);
    t.insert(&mut d.transact_mut(), 5, " world");
    a.send(&upd(&d, 1));
    // The relay shows the actor applied it; the 60 s debounce leaves it dirty.
    next_json(&mut b, "update").await.unwrap();
    let live = w.state.storage.projects_dir().join(PROJECT).join("main.typ");
    let before = std::fs::read(&live).unwrap();
    let guard = w.state.project_locks.lock(PROJECT).await;
    w.state.shutdown.trigger();
    tokio::time::timeout(Duration::from_secs(5), w.collab.flush_all()).await.expect("shutdown is not held up");
    drop(guard);
    assert_eq!(std::fs::read(&live).unwrap(), before, "the live file is unchanged");
    let dir = w.state.storage.data_dir().join("recovery").join(PROJECT);
    let files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(std::fs::read_to_string(files[0].path()).unwrap(), "hello world");
    assert_eq!(crate::ws::doc::scan_recovery(w.state.storage.data_dir()).len(), 1);
}
