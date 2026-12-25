//! D-211 (Stage C, C3): v3 inbound frames. A v3 writer's binary update is applied or its socket is
//! closed 1008 MALFORMED; v2 keeps its silent ignores; readers' frames are dropped on both.

use super::*;
use crate::ws::doc::frames::charge_mode;
use crate::ws::wire::{self, Wire};

fn send_bin(tx: &mpsc::UnboundedSender<DocCmd>, s: &Sock, bytes: Vec<u8>) {
    tx.send(DocCmd::BinaryFrame { conn_id: s.id, bytes, permit: Default::default() }).unwrap();
}

fn bin_frame(header: &str, update: &[u8], base: Option<&[u8]>) -> Vec<u8> {
    let mut sections: Vec<&[u8]> = vec![header.as_bytes(), update];
    if let Some(b) = base {
        sections.push(b);
    }
    wire::encode_frame(2, &sections)
}

async fn writers(tx: &mpsc::UnboundedSender<DocCmd>, wire: Wire) -> (Sock, Sock, Value) {
    let mut a = attach_wire(tx, 1, Some("u"), Permission::Write, wire, None).await;
    let mut b = attach(tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    (a, b, sa)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_v3_writers_update_is_relayed_and_acknowledged() {
    let w = world();
    let tx = spawn_doc(&w, 1, 200, 60_000, "");
    let (mut a, mut b, sa) = writers(&tx, Wire::V3).await;
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "A");
    send_bin(&tx, &a, bin_frame(r#"{"seq":1}"#, &whole(&da), None));
    let u = b.next_of("update").await.unwrap();
    let (db, tb) = client(&sa, 12);
    db.transact_mut().apply_update(Update::decode_v1(&data(&u)).unwrap()).unwrap();
    assert_eq!(text(&db, &tb), "AHello");
    a.next_of("peers").await.unwrap();
    let Out::Applied(t) = a.next().await else { panic!("applied first") };
    assert_eq!(serde_json::from_str::<Value>(&t).unwrap()["seq"], 1);
    let Out::Saved(t) = a.next().await else { panic!("then saved") };
    assert_eq!(serde_json::from_str::<Value>(&t).unwrap()["seq"], 1);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unreadable_v3_frames_close_1008_malformed() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    // SWARM-PATCH(C4): clippy unused-mut (C3 leftover)
    let (a, mut b, sa) = writers(&tx, Wire::V3).await;
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "A");
    let up = whole(&da);
    let ok = bin_frame(r#"{"seq":1}"#, &up, None);
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("empty", vec![]),
        ("tag 1", wire::encode_frame(1, &[br#"{"seq":1}"#.as_slice(), &up])),
        ("one section", wire::encode_frame(2, &[br#"{"seq":1}"#.as_slice()])),
        ("four sections", wire::encode_frame(2, &[br#"{"seq":1}"#.as_slice(), &up, &[0], &[0]])),
        ("cut short", ok[..ok.len() - 1].to_vec()),
        ("header not json", bin_frame("nope", &up, None)),
        ("header not an object", bin_frame("[1]", &up, None)),
        ("header not utf-8", wire::encode_frame(2, &[&[0xff, 0xfe][..], &up])),
        ("no seq", bin_frame("{}", &up, None)),
        ("negative seq", bin_frame(r#"{"seq":-1}"#, &up, None)),
        ("fractional seq", bin_frame(r#"{"seq":1.5}"#, &up, None)),
        ("string seq", bin_frame(r#"{"seq":"1"}"#, &up, None)),
    ];
    for (name, bytes) in cases {
        let w = world();
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
        let (mut a, mut b, _) = writers(&tx, Wire::V3).await;
        send_bin(&tx, &a, bytes);
        assert_eq!(a.next_of("none").await.unwrap_err(), (1008, crate::ws::protocol::MALFORMED.to_owned()), "{name}");
        assert!(b.quiet(150).await.is_none(), "{name}");
        shutdown(&tx).await;
    }
    // The readable one is not closed.
    send_bin(&tx, &a, ok);
    b.next_of("update").await.unwrap();
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_text_update_closes_a_v3_writer_only() {
    for text_frame in [r#"{"type":"update","data":[0,0],"seq":1}"#, r#"{"type":"update"}"#] {
        let w = world();
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
        let (mut a, mut b, _) = writers(&tx, Wire::V3).await;
        send(&tx, &a, text_frame.to_owned());
        assert_eq!(a.next_of("none").await.unwrap_err(), (1008, crate::ws::protocol::MALFORMED.to_owned()), "{text_frame}");
        assert!(b.quiet(150).await.is_none());
        shutdown(&tx).await;
    }
    // A v2 writer: the empty update is acknowledged; the shapeless one is ignored.
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let (mut a, _b, _) = writers(&tx, Wire::V2).await;
    send(&tx, &a, r#"{"type":"update","data":[0,0],"seq":1}"#.to_owned());
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    send(&tx, &a, r#"{"type":"update"}"#.to_owned());
    assert!(a.quiet(150).await.is_none());
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn other_v3_text_frames_are_ignored_and_the_socket_lives() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let (mut a, mut b, sa) = writers(&tx, Wire::V3).await;
    send(&tx, &a, r#"{"type":"nope"}"#.to_owned());
    assert!(a.quiet(150).await.is_none());
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "A");
    send_bin(&tx, &a, bin_frame(r#"{"seq":1}"#, &whole(&da), None));
    b.next_of("update").await.unwrap();
    assert_eq!(a.next_of("applied").await.unwrap()["seq"], 1);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_undecodable_base_closes_v3_and_is_ignored_on_v2() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let (mut a, _b, _) = writers(&tx, Wire::V3).await;
    send_bin(&tx, &a, bin_frame(r#"{"seq":1}"#, &[0, 0], Some(&[0x80])));
    assert_eq!(a.next_of("none").await.unwrap_err(), (1008, crate::ws::protocol::MALFORMED.to_owned()));
    shutdown(&tx).await;

    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let (mut a, _b, _) = writers(&tx, Wire::V2).await;
    send(&tx, &a, frame(&[0, 0], Some(1), Some(&[0x80]), None));
    assert!(a.quiet(150).await.is_none());
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_v3_restore_over_the_synced_state_is_restored() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let (mut a, _b, sa) = writers(&tx, Wire::V3).await;
    let (da, ta) = client(&sa, 21);
    let base = sv(&da);
    {
        let mut t = da.transact_mut();
        ta.remove_range(&mut t, 0, 5);
        ta.insert(&mut t, 0, "one");
    }
    send_bin(&tx, &a, bin_frame(r#"{"seq":1}"#, &whole(&da), Some(&base)));
    a.next_of("restored").await.unwrap();
    assert_eq!(live_text(&tx).await.as_deref(), Some("one"));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_v3_readers_frames_are_dropped() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut r = attach_wire(&tx, 1, None, Permission::Read, Wire::V3, None).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    r.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    send_bin(&tx, &r, bin_frame(r#"{"seq":1}"#, &[0, 0], None));
    send_bin(&tx, &r, vec![]);
    assert!(r.quiet(150).await.is_none());
    assert!(b.quiet(50).await.is_none());
    shutdown(&tx).await;
}

#[test]
fn v3_frames_charge_their_full_time() {
    use crate::config::V2Charge;
    assert_eq!(charge_mode(Wire::V3, V2Charge::Reduced), V2Charge::Full);
    assert_eq!(charge_mode(Wire::V2, V2Charge::Reduced), V2Charge::Reduced);
    assert_eq!(charge_mode(Wire::V2, V2Charge::Full), V2Charge::Full);
}
