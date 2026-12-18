//! D-217: the fair actor mailbox. Frames queue per identity and are served round robin; control
//! commands see exactly the frames that arrived before them; one socket's frames never reorder.

use super::*;

/// The client ids an update relay carries structs of.
fn relay_clients(v: &Value) -> Vec<u64> {
    let u = Update::decode_v1(&data(v)).unwrap();
    let sv = u.state_vector_lower();
    [100u64, 200, 11, 12].into_iter().filter(|c| sv.contains_client(&ClientID::new(*c))).collect()
}

/// Insert "x" at the end of `d` and return the whole-state frame.
fn typed(d: &Doc, t: &TextRef, ch: &str) -> String {
    let n = t.get_string(&d.transact()).len() as u32;
    t.insert(&mut d.transact_mut(), n, ch);
    frame(&whole(d), None, None, None)
}

/// A, B, observer O attached; A sleeps the actor, then sends 20 frames, then B one. Returns the
/// clients of O's relays, in order.
async fn run_ab(limits: &str) -> Vec<u64> {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, limits);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let mut o = attach(&tx, 3, Some("o"), Permission::Read).await;
    let sa = a.next_of("sync").await.unwrap();
    let sb = b.next_of("sync").await.unwrap();
    o.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 100);
    let (db, tb) = client(&sb, 200);
    send(&tx, &a, SLEEP_FRAME.into());
    for _ in 0..20 {
        let f = typed(&da, &ta, "a");
        send(&tx, &a, f);
    }
    let f = typed(&db, &tb, "b");
    send(&tx, &b, f);
    let mut order = Vec::new();
    for _ in 0..21 {
        let v = o.next_of("update").await.unwrap();
        order.push(*relay_clients(&v).first().unwrap());
    }
    shutdown(&tx).await;
    order
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_identitys_frame_waits_one_turn_not_the_queue() {
    let order = run_ab("").await;
    let at = order.iter().position(|c| *c == 200).unwrap();
    assert!(at <= 1, "B's frame was relayed at index {at}: {order:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fair_mailbox_off_is_fifo() {
    let order = run_ab("fair_mailbox=0").await;
    assert_eq!(order.iter().position(|c| *c == 200), Some(20), "{order:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_detach_runs_that_sockets_queued_frames_first() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut o = attach(&tx, 3, Some("o"), Permission::Read).await;
    let sa = a.next_of("sync").await.unwrap();
    o.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 100);
    send(&tx, &a, SLEEP_FRAME.into());
    for _ in 0..3 {
        let f = typed(&da, &ta, "a");
        send(&tx, &a, f);
    }
    tx.send(DocCmd::Detach { conn_id: a.id }).unwrap();
    for _ in 0..3 {
        o.next_of("update").await.unwrap();
    }
    assert_eq!(live_text(&tx).await.as_deref(), Some("Helloaaa"));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_barrier_sees_the_frames_before_it_and_not_after() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 100);
    send(&tx, &a, SLEEP_FRAME.into());
    for _ in 0..5 {
        let f = typed(&da, &ta, "a");
        send(&tx, &a, f);
    }
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::LiveText { reply }).unwrap();
    let f = typed(&da, &ta, "z");
    send(&tx, &a, f);
    let got = r.await.unwrap();
    assert_eq!(got.as_deref(), Some("Helloaaaaa"));
    assert_eq!(live_text(&tx).await.as_deref(), Some("Helloaaaaaz"));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_identitys_two_sockets_keep_send_order() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a1 = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut a2 = attach(&tx, 2, Some("u"), Permission::Write).await;
    let mut o = attach(&tx, 3, Some("o"), Permission::Read).await;
    let s1 = a1.next_of("sync").await.unwrap();
    let s2 = a2.next_of("sync").await.unwrap();
    o.next_of("sync").await.unwrap();
    let (d1, t1) = client(&s1, 11);
    let (d2, t2) = client(&s2, 12);
    send(&tx, &a1, SLEEP_FRAME.into());
    let mut want = Vec::new();
    for i in 0..5 {
        if i % 2 == 0 {
            let f = typed(&d1, &t1, "p");
            send(&tx, &a1, f);
            want.push(11);
        } else {
            let f = typed(&d2, &t2, "q");
            send(&tx, &a2, f);
            want.push(12);
        }
    }
    let mut got = Vec::new();
    for _ in 0..5 {
        let v = o.next_of("update").await.unwrap();
        got.push(*relay_clients(&v).first().unwrap());
    }
    assert_eq!(got, want);
    shutdown(&tx).await;
}
