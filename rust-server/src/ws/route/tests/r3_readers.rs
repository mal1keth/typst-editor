//! R3-C2: the reader gate (X3; D-094 as amended for NAT). Readers are never locked out as a link
//! class: `read:link:<id>` has no cooldown and no debt gate; new reader connects are limited per
//! client IP (X-Real-IP) and by a process-level reader pool, shed before writers.

use super::rf_helpers::*;
use super::*;
use crate::ws::protocol::SLOW_DOWN;
use serde_json::Value;
use yrs::{Text, Transact};

/// Open `main.typ` with `query`, from `ip` (sent as X-Real-IP), as `user` (none: no cookie).
async fn open_ip(w: &Real, query: &str, user: Option<&str>, ip: &str) -> Client {
    let mut headers = HeaderMap::new();
    if let Some(u) = user {
        headers.insert(COOKIE, format!("token={}", jwt(&w.state, u)).parse().unwrap());
    }
    headers.insert("x-real-ip", ip.parse().unwrap());
    // D-121.5: X-Real-IP is believed only from a trusted proxy; the peer is loopback, as Caddy is.
    let proxy = Some(std::net::SocketAddr::from(([127, 0, 0, 1], 40_000)));
    let d = prepare(&w.state, &format!("/ws/yjs/{PROJECT}/main.typ"), Some(query), &headers, proxy).await;
    start(&w.collab, d)
}

/// A viewer of the read link `rl` from `ip`.
async fn viewer(w: &Real, n: usize, ip: &str) -> Client {
    open_ip(w, &format!("v=3&session=viewer{n:06}AAAA&shareToken=rl"), None, ip).await
}

fn slow() -> Result<Value, (u16, String)> {
    Err((CLOSE_TRY_AGAIN, SLOW_DOWN.to_owned()))
}

/// X3 (the review's `review_read_link_connect_spam_locks_out_viewers`, with a 1 ms identity bucket
/// so a few syncs drain it): every viewer of one read link shares `read:link:l1`; its spend never
/// refuses the next viewer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_read_link_connect_spam_does_not_lock_out_viewers() {
    let w = real_with(100, "identity_capacity_ms=1,identity_refill_ms=0").await;
    // The read link's identity bucket is overdrawn (on the base this refused every viewer).
    let _ = w.collab.budgets().charge("sid", "read:link:l1", 10.0);
    for n in 0..30 {
        let mut v = viewer(&w, n, &format!("10.0.0.{n}")).await;
        let sync = next_json(&mut v, "sync").await.unwrap_or_else(|e| panic!("viewer {n} refused: {e:?}"));
        assert_eq!(sync["readOnly"], true);
    }
    // A write link of the same project has its own identity and connects.
    let mut link = open_ip(&w, "v=3&session=holderAAAA1&shareToken=wl", None, "10.0.0.99").await;
    next_json(&mut link, "sync").await.expect("the write link is not the read link's debt");
}

/// D-094: `read:link:<id>` has no cooldown: kills recorded on it never refuse a viewer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_read_link_has_no_cooldown() {
    let w = real(100).await;
    for _ in 0..4 {
        w.collab.budgets().note_kill("sid", "read:link:l1");
    }
    assert!(!w.collab.budgets().in_cooldown("read:link:l1"));
    let mut v = viewer(&w, 1, "10.0.1.1").await;
    next_json(&mut v, "sync").await.expect("a viewer of a read link is never cooled down");
}

/// D-094 (amended): reader connects spend a per-IP bucket (here a burst of 3, refilled 1/s): the
/// 4th at once from one IP gets 1013; another IP, and a writer behind the same IP, still connect.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_reader_connects_are_limited_per_ip() {
    let w = real_with(100, "reader_ip_burst=3,reader_ip_refill_per_s=1").await;
    for n in 0..3 {
        let mut v = viewer(&w, n, "10.0.2.1").await;
        next_json(&mut v, "sync").await.unwrap_or_else(|e| panic!("viewer {n} refused: {e:?}"));
    }
    let mut fourth = viewer(&w, 3, "10.0.2.1").await;
    assert_eq!(next_json(&mut fourth, "sync").await, slow());
    let mut other_ip = viewer(&w, 4, "10.0.2.2").await;
    next_json(&mut other_ip, "sync").await.expect("another IP has its own bucket");
    let mut writer = open_ip(&w, "v=3&session=ownerAAAA0001", Some("owner"), "10.0.2.1").await;
    next_json(&mut writer, "sync").await.expect("writers are not reader-gated");
    // A signed-in reader is a reader too: the same IP's bucket refuses it.
    let mut member = open_ip(&w, "v=3&session=readerAAAA01", Some("reader"), "10.0.2.1").await;
    assert_eq!(next_json(&mut member, "sync").await, slow());
    // The bucket refills: 1 token a second.
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    let mut later = viewer(&w, 5, "10.0.2.1").await;
    next_json(&mut later, "sync").await.expect("refilled");
}

/// H5 (D-121.5): a forged X-Real-IP from an untrusted peer is ignored; from a trusted peer it is used.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn h5_x_real_ip_is_believed_only_from_a_trusted_peer() {
    let w = real_with(100, "").await;
    let mut headers = HeaderMap::new();
    headers.insert("x-real-ip", "6.6.6.6".parse().unwrap());
    let ip_for = |peer: &str| {
        let w = &w;
        let headers = headers.clone();
        let peer = std::net::SocketAddr::new(peer.parse().unwrap(), 5000);
        async move {
            let q = "v=3&session=viewer000000AAAA&shareToken=rl";
            let d = prepare(&w.state, &format!("/ws/yjs/{PROJECT}/main.typ"), Some(q), &headers, Some(peer)).await;
            d.ok().map(|a| a.client_ip)
        }
    };
    assert_eq!(ip_for("10.0.9.1").await.as_deref(), Some("10.0.9.1"));
    assert_eq!(ip_for("127.0.0.1").await.as_deref(), Some("6.6.6.6"));
}

/// D-118 G4: with no X-Real-IP the client IP is the TCP peer, so readers from different peers
/// have their own buckets (here a burst of 1) instead of all sharing "unknown".
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn g4_readers_without_x_real_ip_are_keyed_by_their_peer() {
    let w = real_with(100, "reader_ip_burst=1,reader_ip_refill_per_s=1").await;
    let peer = |ip: &str| Some(std::net::SocketAddr::new(ip.parse().unwrap(), 5000));
    let at = |n: usize, p: Option<std::net::SocketAddr>| {
        let w = &w;
        async move {
            let q = format!("v=3&session=viewer{n:06}AAAA&shareToken=rl");
            let d = prepare(&w.state, &format!("/ws/yjs/{PROJECT}/main.typ"), Some(&q), &HeaderMap::new(), p).await;
            assert_eq!(d.as_ref().ok().map(|a| a.client_ip.clone()), p.map(|p| p.ip().to_string()));
            start(&w.collab, d)
        }
    };
    let mut first = at(0, peer("10.0.9.1")).await;
    next_json(&mut first, "sync").await.expect("first peer");
    let mut other = at(1, peer("10.0.9.2")).await;
    next_json(&mut other, "sync").await.expect("another peer has its own bucket");
    let mut again = at(2, peer("10.0.9.1")).await;
    assert_eq!(next_json(&mut again, "sync").await, slow());
}

/// D-094: an empty reader pool (25% of the process bucket) refuses NEW reader connects with 1013;
/// an open reader stays and keeps receiving edits, and writers connect and edit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_empty_reader_pool_refuses_new_readers_only() {
    let w = real_with(100, "process_capacity_ms=1000,process_refill_ms=0").await;
    let mut open_reader = viewer(&w, 1, "10.0.3.1").await;
    next_json(&mut open_reader, "sync").await.expect("the pool is full");
    let mut writer = open_ip(&w, "v=3&session=ownerAAAA0002", Some("owner"), "10.0.3.9").await;
    let sync = next_json(&mut writer, "sync").await.expect("writer");
    // Readers spend more than the pool's 250 ms.
    w.collab.budgets().charge_rebuild(Some("read:link:l1"), 300.0);
    let mut refused = viewer(&w, 2, "10.0.3.2").await;
    assert_eq!(next_json(&mut refused, "sync").await, slow());
    let mut member = open_ip(&w, "v=3&session=readerAAAA02", Some("reader"), "10.0.3.3").await;
    assert_eq!(next_json(&mut member, "sync").await, slow());
    // Writers are unaffected: a new one connects, the open one edits, and the open reader sees it.
    let mut writer2 = open_ip(&w, "v=3&session=writerAAAA02", Some("writer"), "10.0.3.4").await;
    next_json(&mut writer2, "sync").await.expect("a new writer connects");
    let (d, t) = ydoc(&sync, 77);
    t.insert(&mut d.transact_mut(), 0, "x");
    writer.send_raw(Ok(upd(&d, 1)));
    next_json(&mut writer, "saved").await.expect("the writer edits on");
    next_json(&mut open_reader, "update").await.expect("the open reader is served");
}

/// D-118 G5 (amends D-115.2; this test asserted the old coupling under R3-C2 as
/// `r3_process_debt_sheds_new_readers_first`): with the process bucket in debt from a writer's
/// spend and the reader pool full, a new reader connects; a writer who is not the heaviest spender
/// connects too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r3_process_debt_does_not_shed_new_readers() {
    let w = real_with(100, "process_capacity_ms=100,process_refill_ms=0").await;
    w.collab.budgets().charge_rebuild(Some("user:writer"), 200.0);
    let mut reader = viewer(&w, 1, "10.0.4.1").await;
    next_json(&mut reader, "sync").await.expect("a new reader is admitted while the process is in debt");
    let mut owner = open_ip(&w, "v=3&session=ownerAAAA0003", Some("owner"), "10.0.4.1").await;
    next_json(&mut owner, "sync").await.expect("a writer who spent nothing is not shed");
}

/// D-086.3: a user in cooldown still reads, because its read socket is
/// `read:user:<id>`, not the writer identity in cooldown.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_read_socket_of_a_user_in_cooldown_connects() {
    let w = real(100).await;
    for _ in 0..2 {
        w.collab.budgets().note_kill("sid", "user:reader");
    }
    assert!(w.collab.budgets().in_cooldown("user:reader"));
    let mut r = w.open_as("main.typ", "v=3&session=readerAAAA2", Some("reader")).await;
    let sync = next_json(&mut r, "sync").await.expect("the reader in cooldown still syncs");
    assert_eq!(sync["readOnly"], true);
}
