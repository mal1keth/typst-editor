//! RF2-05: presence: revocation and backlog

use super::rf_helpers::*;
use super::*;
use crate::ws::protocol::{ACCESS_CHANGED, CLOSE_TRY_AGAIN};

/// A fake actor whose Attach answer takes 600 ms (a cold or busy document); it logs frames.
/// Adopted from the review's repro patch (`slow_actor`).
fn slow_actor(spawn: ActorSpawn, log: Arc<Mutex<Vec<String>>>) {
    let ActorSpawn { mut rx, .. } = spawn;
    tokio::spawn(async move {
        let mut conns: Vec<ConnInit> = Vec::new();
        while let Some(cmd) = rx.recv().await {
            match cmd {
                DocCmd::Attach { conn, reply, .. } => {
                    tokio::time::sleep(Duration::from_millis(600)).await;
                    push_text(&conn.out, &conn.queued, r#"{"type":"sync"}"#.into());
                    conns.push(conn);
                    let _ = reply.send(AttachReply::Attached);
                }
                DocCmd::Frame { conn_id, text, .. } => {
                    log.lock().unwrap().push(format!("frame {conn_id} {}", &text[..text.len().min(40)]))
                }
                DocCmd::Flush { reply, .. } | DocCmd::Discard { reply } | DocCmd::Shutdown { reply } => {
                    let _ = reply.send(());
                }
                DocCmd::LiveText { reply } => {
                    let _ = reply.send(None);
                }
                _ => {}
            }
        }
    });
}

/// N1 (D-088.1), adopts `review_revoke_during_open_is_missed`: a link revoked while its socket
/// is between `prepare` and its presence join still closes the socket, and none of its frames
/// reaches the actor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_revoke_during_open_closes_the_socket() {
    let dir = tempfile::tempdir().unwrap();
    let state = state(dir.path());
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
        pool: None,
    };
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let l = log.clone();
    let collab = Collab::with_spawner(deps, Arc::new(move |s: ActorSpawn| slow_actor(s, l.clone())));
    let d = prepare(
        &state,
        &format!("/ws/yjs/{PROJECT}/main.typ"),
        Some("v=2&shareToken=wl&session=anonAAAA1"),
        &HeaderMap::new(),
        None,
    )
    .await;
    assert_eq!(d.as_ref().ok().and_then(|a| a.auth.link_id.clone()).as_deref(), Some("l2"));
    let mut c = start(&collab, d);
    tokio::time::sleep(Duration::from_millis(200)).await;
    // The socket is still attaching: not a presence member yet.
    collab.revoke_link(PROJECT, "l2");
    tokio::time::sleep(Duration::from_millis(800)).await;
    let _ = c.tx.as_ref().unwrap().send(Ok(Message::Text(r#"{"type":"update","data":[1,2,3]}"#.into())));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let got = c.drain().await;
    let close = got.iter().find_map(|m| match m {
        Message::Close(Some(f)) => Some((f.code, f.reason.as_str().to_owned())),
        _ => None,
    });
    assert_eq!(close, Some((CLOSE_TRY_AGAIN, ACCESS_CHANGED.to_owned())), "client got {got:?}");
    assert!(log.lock().unwrap().is_empty(), "frames forwarded after the revoke: {:?}", log.lock().unwrap());
    assert!(collab.presence().users(PROJECT).is_empty(), "the revoked socket is not a member");
}

/// N5 (D-087), adopts `review_join_kicks_a_member_still_downloading`: a member whose own sync
/// is still queued (over `sync_buffer_bytes`) is not closed by another tab's join.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_join_does_not_close_a_member_still_downloading() {
    let r = real_with(60_000, "sync_buffer_bytes=1000,close_timeout=500").await;
    std::fs::write(r.state.storage.projects_dir().join(PROJECT).join("main.typ"), "x".repeat(5000)).unwrap();
    let mut a = r.open("main.typ", "slowAAAA1").await;
    a.gate.set_closed(true);
    tokio::time::sleep(Duration::from_millis(400)).await;
    let mut b = r.open("main.typ", "otherAAAA1").await;
    next_json(&mut b, "sync").await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    a.gate.set_closed(false);
    let got = a.drain().await;
    assert!(!got.iter().any(|m| matches!(m, Message::Close(_))), "A was closed: {got:?}");
    let kinds: Vec<String> = got
        .iter()
        .filter_map(|m| match m {
            Message::Text(t) => serde_json::from_str::<serde_json::Value>(t.as_str()).ok(),
            _ => None,
        })
        .map(|v| v["type"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert!(kinds.iter().any(|k| k == "sync"), "A got {kinds:?}");
    assert!(kinds.iter().filter(|k| *k == "presence").count() >= 2, "A got {kinds:?}");
}
