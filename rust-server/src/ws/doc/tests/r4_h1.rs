//! R4-H1: the post-save `saved` goes through the checked, coalescing ack path (D-096 leftover).

use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

/// A socket whose outbound queue nobody reads (a client that stopped reading); `queued` starts
/// at `queued0` bytes.
async fn attach_unread(
    tx: &mpsc::UnboundedSender<DocCmd>,
    id: u64,
    queued0: usize,
) -> (mpsc::UnboundedReceiver<Out>, Arc<AtomicUsize>) {
    let (out, rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let conn = ConnInit {
        id,
        out,
        queued: queued.clone(),
        permission: Permission::Write,
        user: Some(WsUser { user_id: "u".into(), display_name: "u".into(), avatar_url: None }),
        identity: "user:u".into(),
        seq_key: format!("u:session{id:04}"),
        owner_sid: format!("sid:session{id:04}"),
        revoke: Default::default(),
        wire: crate::ws::wire::Wire::V2,
        resume: None,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    queued.fetch_add(queued0, Ordering::SeqCst);
    (rx, queued)
}

/// `fill` runs after the edit is relayed and before the save (debounced by `save_ms`).
async fn edit_and_save(tx: &mpsc::UnboundedSender<DocCmd>, fill: impl FnOnce()) {
    let mut b = attach(tx, 2, Some("v"), Permission::Write).await;
    let sb = b.next_of("sync").await.unwrap();
    let (d, t) = client(&sb, 12);
    t.insert(&mut d.transact_mut(), 0, "B");
    send(tx, &b, frame(&whole(&d), Some(1), None, None));
    live_text(tx).await;
    fill();
    b.next_of("saved").await.unwrap();
}

fn drain(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<Out> {
    let mut v = Vec::new();
    while let Ok(o) = rx.try_recv() {
        v.push(o);
    }
    v
}

/// The post-save `saved` is `Out::Saved` (the writer coalesces it to the latest seq), not a text.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_h1_post_save_saved_is_a_coalescing_ack() {
    let w = world();
    let tx = spawn_doc(&w, 94_101, 50, 60_000, "");
    let (mut rx, _q) = attach_unread(&tx, 1, 0).await;
    edit_and_save(&tx, || ()).await;
    let got = drain(&mut rx);
    let acks = got.iter().filter(|o| matches!(o, Out::Saved(_))).count();
    let texts = got
        .iter()
        .filter(|o| matches!(o, Out::Text(t) if t.contains(r#""type":"saved""#)))
        .count();
    assert_eq!((acks, texts), (1, 0), "{got:?}");
    shutdown(&tx).await;
}

/// A socket over `sync_buffer_bytes` is closed 1013 instead of being sent the post-save `saved`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_h1_post_save_saved_to_a_full_socket_closes_it_1013() {
    let w = world();
    let tx = spawn_doc(&w, 94_102, 400, 60_000, "sync_buffer_bytes=1000");
    let (mut rx, q) = attach_unread(&tx, 1, 0).await;
    edit_and_save(&tx, || {
        q.fetch_add(10_000, Ordering::SeqCst);
    })
    .await;
    let got = drain(&mut rx);
    assert!(
        got.iter().any(|o| matches!(o, Out::Close(1013, r) if r == proto::SEND_BUFFER_FULL)),
        "{got:?}"
    );
    assert!(!got.iter().any(|o| matches!(o, Out::Saved(_))), "{got:?}");
    shutdown(&tx).await;
}
