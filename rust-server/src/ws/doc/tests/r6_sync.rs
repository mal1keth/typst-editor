//! R6-S (D-121.4, H4): the connect sync is a shared payload. Every socket attached to one state of
//! the document gets the same `Arc<str>` for `data` (never a private copy); a change of the state
//! builds the next one once; a socket's queued bytes count its head, tail and one fragment only.

use std::sync::atomic::Ordering;

use super::*;
use crate::ws::transport::sink::FRAGMENT_BYTES;

/// The sync parts of `o`, or a panic.
fn sync_parts(o: Out) -> (String, Arc<str>, &'static str) {
    match o {
        Out::Sync { head, shared, tail, .. } => (head, shared, tail),
        other => panic!("expected the sync, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fifty_attaches_to_one_state_share_one_arc_for_data() {
    let w = world();
    let tx = spawn_doc(&w, 96_001, 60_000, 60_000, "");
    let mut socks = Vec::new();
    let mut shared = Vec::new();
    for id in 1..=50 {
        let perm = if id % 2 == 0 { Permission::Read } else { Permission::Write };
        let mut s = attach(&tx, id, Some("u"), perm).await;
        let (head, data, tail) = sync_parts(s.next().await);
        let v: Value = serde_json::from_str(&format!("{head}{data}{tail}")).unwrap();
        assert_eq!(v["type"], "sync");
        assert_eq!(v["readOnly"].as_bool(), (perm == Permission::Read).then_some(true));
        shared.push(data);
        socks.push(s);
    }
    for (i, d) in shared.iter().enumerate() {
        assert!(Arc::ptr_eq(d, &shared[0]), "socket {} got its own copy of the sync data", i + 1);
    }
    // A change builds the next state's data once; later attaches share that one.
    let first: Value = serde_json::from_str(&format!(r#"{{"data":{}}}"#, shared[0])).unwrap();
    let (dc, tc) = client(&first, 77);
    tc.insert(&mut dc.transact_mut(), 0, "A");
    send(&tx, &socks[0], frame(&whole(&dc), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("AHello"));
    let mut x = attach(&tx, 101, Some("v"), Permission::Write).await;
    let mut y = attach(&tx, 102, Some("v"), Permission::Read).await;
    let (_, dx, _) = sync_parts(x.next().await);
    let (_, dy, _) = sync_parts(y.next().await);
    assert!(!Arc::ptr_eq(&dx, &shared[0]), "the data of a changed state is new");
    assert!(Arc::ptr_eq(&dx, &dy), "two attaches to the new state share its data");
    shutdown(&tx).await;
}

/// D-121.4: a socket's queued bytes count its head, its tail and one in-flight fragment, never the
/// whole shared data (that is counted once, in the document's estimate).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sync_queues_its_head_tail_and_one_fragment_not_the_shared_data() {
    for (limits, fragment) in [("", FRAGMENT_BYTES), ("ws_fragment_bytes=5000", 5_000)] {
        sync_queues_one_fragment(limits, fragment).await;
    }
}

async fn sync_queues_one_fragment(limits: &str, fragment: usize) {
    let w = world();
    w.st.storage.write_file("p", "main.typ", "y".repeat(256 * 1024).as_bytes()).unwrap();
    let tx = spawn_doc(&w, 96_002, 60_000, 60_000, limits);
    let (out, mut rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let conn = ConnInit {
        id: 1,
        out,
        queued: queued.clone(),
        permission: Permission::Write,
        user: Some(WsUser { user_id: "u".into(), display_name: "u".into(), avatar_url: None }),
        identity: "user:u".into(),
        seq_key: "u:session0001".into(),
        owner_sid: "sid:session0001".into(),
        revoke: Default::default(),
        wire: crate::ws::wire::Wire::V2,
        resume: None,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    let (head, data, tail) = sync_parts(rx.recv().await.unwrap());
    assert!(data.len() > 256 * 1024, "{}", data.len());
    assert_eq!(queued.load(Ordering::SeqCst), head.len() + tail.len() + fragment);
    shutdown(&tx).await;
}
