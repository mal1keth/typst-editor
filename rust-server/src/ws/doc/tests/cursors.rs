//! D-502: who a cursor belongs to, and who is sent it.

use std::sync::atomic::Ordering;

use super::*;

async fn joined(tx: &Tx, id: u64, user: Option<&str>, perm: Permission) -> Sock {
    let mut s = attach(tx, id, user, perm).await;
    s.next_of("sync").await.unwrap();
    s
}

/// The tab of `old`, a tab of "u", on a new socket.
async fn again(tx: &Tx, id: u64, old: &Sock) -> Sock {
    let (new, rx) = conn(id, Some("u"), Permission::Write);
    let mut s = attach_conn(tx, ConnInit { seq_key: format!("u:session{:04}", old.id), ..new }, rx).await;
    s.next_of("sync").await.unwrap();
    s
}

fn cursor(at: u32) -> String {
    format!(r#"{{"type":"awareness","at":{at},"from":99,"userId":"boss","name":"Boss"}}"#)
}

fn cursors_seen(s: &Sock) -> usize {
    s.seen.iter().filter(|o| matches!(o, Out::Text(t) if t.contains("awareness"))).count()
}

fn detach(tx: &Tx, s: Sock) {
    tx.send(DocCmd::Detach { conn_id: s.id }).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cursor_carries_its_senders_name_reaches_late_joiners_and_goes_with_its_socket() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let lost = joined(&tx, 1, Some("u"), Permission::Write).await;
    let mut a = again(&tx, 9, &lost).await;
    // Alone, also next to its own lost connection: told nothing, and its cursor is not kept.
    send_text(&tx, &a, cursor(0));
    let told = tokio::time::timeout(Duration::from_millis(50), a.rx.recv()).await;
    assert!(told.is_err(), "{told:?}");
    detach(&tx, lost);
    assert_eq!(a.next_of("peers").await.unwrap()["others"], false);
    let mut link = joined(&tx, 2, None, Permission::Write).await;
    for s in [&mut a, &mut link] {
        assert_eq!(s.next_of("peers").await.unwrap(), serde_json::json!({"type": "peers", "others": true}));
    }

    send_text(&tx, &a, cursor(1));
    let from_a = serde_json::json!({"type": "awareness", "at": 1, "from": 9, "userId": "u", "name": "u"});
    assert_eq!(link.next_of("awareness").await.unwrap(), from_a);
    send_text(&tx, &link, cursor(2));
    let from_link = serde_json::json!({"type": "awareness", "at": 2, "from": 2, "userId": null, "name": "Guest"});
    assert_eq!(a.next_of("awareness").await.unwrap(), from_link);

    // A reader that comes later is sent both; one too long to keep is relayed but not kept.
    send_text(&tx, &a, format!(r#"{{"type":"awareness","pad":"{}"}}"#, "x".repeat(4000)));
    link.next_of("awareness").await.unwrap();
    let mut late = joined(&tx, 3, Some("v"), Permission::Read).await;
    assert_eq!(late.next_of("awareness").await.unwrap(), from_a);
    assert_eq!(late.next_of("awareness").await.unwrap(), from_link);
    assert_eq!(late.next_of("peers").await.unwrap()["others"], true);

    detach(&tx, link);
    for s in [&mut a, &mut late] {
        assert_eq!(s.next_of("peers").await.unwrap(), serde_json::json!({"type": "peers", "others": true, "left": 2}));
    }
    // The reader showed no cursor; the writer is alone again, and its kept cursor is forgotten.
    detach(&tx, late);
    assert_eq!(a.next_of("peers").await.unwrap(), serde_json::json!({"type": "peers", "others": false}));
    let mut last = joined(&tx, 4, Some("v"), Permission::Write).await;
    last.next_of("peers").await.unwrap();
    assert_eq!(cursors_seen(&last), 0, "no stale cursor");
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tab_that_reconnects_leaves_no_second_cursor() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut b = joined(&tx, 1, Some("v"), Permission::Write).await;
    let old = joined(&tx, 2, Some("u"), Permission::Write).await;
    send_text(&tx, &old, cursor(1));
    assert_eq!(b.next_of("awareness").await.unwrap()["from"], 2);

    // The same tab again, before the server has seen its old connection end.
    let mut new = again(&tx, 3, &old).await;
    assert_eq!(b.next_of("peers").await.unwrap()["left"], 2);
    new.next_of("peers").await.unwrap();
    assert_eq!(new.next_of("peers").await.unwrap()["others"], true);
    // What was still on its way from the old connection is not shown.
    send_text(&tx, &old, cursor(2));
    send_text(&tx, &new, cursor(3));
    let seen = b.next_of("awareness").await.unwrap();
    assert_eq!((&seen["at"], &seen["from"]), (&3.into(), &3.into()));
    assert!(b.quiet(100).await.is_none());
    assert_eq!(cursors_seen(&new), 0, "not shown its own old cursor");
    // The other person leaves: the tab is alone, whatever its old connection does.
    detach(&tx, b);
    assert_eq!(new.next_of("peers").await.unwrap()["others"], false);
    shutdown(&tx).await;
}

/// D-551: the cursor of a connection that answers no ping goes, and the connection is closed.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_connection_loses_its_cursor() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "cursor_ping_every=100");
    let mut a = joined(&tx, 1, Some("u"), Permission::Write).await;
    let (new, rx) = conn(2, Some("v"), Permission::Write);
    let heard = new.heard.clone();
    let mut b = attach_conn(&tx, new, rx).await;
    send_text(&tx, &b, cursor(1));
    a.next_of("awareness").await.unwrap();
    // Each ping answered: nothing happens, however long.
    for _ in 0..6 {
        while !matches!(b.rx.recv().await.unwrap(), Out::Ping) {}
        heard.store(true, Ordering::SeqCst);
    }
    assert!(a.rx.try_recv().is_err());
    // Answered no more.
    assert_eq!(a.next_of("peers").await.unwrap()["left"], 2);
    let mut pings = 0;
    loop {
        match b.rx.recv().await.unwrap() {
            Out::Ping => pings += 1,
            Out::Close(code, reason) => break assert_eq!((code, reason.as_str()), (CLOSE_TRY_AGAIN, proto::LOST)),
            _ => {}
        }
    }
    assert_eq!(pings, 3, "after the last answered one");
    // The one without a cursor was never asked.
    assert!(!a.seen.iter().any(|o| matches!(o, Out::Ping)));
    shutdown(&tx).await;
}

/// D-551: a tab that came back on a new socket while a ping on the old one was unanswered.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_connection_is_closed_also_once_its_tab_is_back() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "cursor_ping_every=100");
    let _b = joined(&tx, 1, Some("v"), Permission::Write).await;
    let mut old = joined(&tx, 2, Some("u"), Permission::Write).await;
    send_text(&tx, &old, cursor(1));
    while !matches!(old.next().await, Out::Ping) {}
    let _new = again(&tx, 3, &old).await;
    assert_eq!(old.next_of("never").await, Err((CLOSE_TRY_AGAIN, proto::LOST.to_owned())));
    shutdown(&tx).await;
}
