//! D-211 (Stage C, C4): v3 outbound. The shared binary full sync, the private state-vector diff,
//! and per-protocol relays.

use std::sync::atomic::Ordering;

use super::*;
use crate::ws::transport::sink::FRAGMENT_BYTES;
use super::rf_helpers::vu;
use crate::ws::wire::{self, Resume, Wire};

fn send_bin(tx: &mpsc::UnboundedSender<DocCmd>, s: &Sock, bytes: Vec<u8>) {
    tx.send(DocCmd::BinaryFrame { conn_id: s.id, bytes, permit: Default::default() }).unwrap();
}

/// The first sync-ish message of a v3 socket: its joined bytes, and whether it was a SyncBin.
async fn first_bin(s: &mut Sock) -> (Vec<u8>, bool, Option<(bytes::Bytes, bytes::Bytes, bytes::Bytes)>) {
    match s.next().await {
        Out::SyncBin { head, shared, tail, .. } => {
            let mut all = head.to_vec();
            all.extend_from_slice(&shared);
            all.extend_from_slice(&tail);
            (all, true, Some((head, shared, tail)))
        }
        Out::Binary(b) => (b.to_vec(), false, None),
        other => panic!("expected a binary sync, got {other:?}"),
    }
}

/// tag, header JSON, update, sv of a sync frame.
fn parse_sync(all: &[u8]) -> (Value, Vec<u8>, Vec<u8>) {
    let (tag, sections) = wire::split_frame(all, 4).unwrap();
    assert_eq!(tag, 1);
    assert_eq!(sections.len(), 3);
    (serde_json::from_slice(sections[0]).unwrap(), sections[1].to_vec(), sections[2].to_vec())
}

fn doc_from(update: &[u8], id: u64) -> (Doc, TextRef) {
    let (d, t) = new_doc(id);
    d.transact_mut().apply_update(Update::decode_v1(update).unwrap()).unwrap();
    (d, t)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_v3_attach_gets_the_binary_full_sync_with_the_v2_header() {
    for perm in [Permission::Write, Permission::Read] {
        let w = world();
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
        let mut v2 = attach_wire(&tx, 1, Some("u"), perm, Wire::V2, None).await;
        let mut v3 = attach_wire(&tx, 2, Some("u"), perm, Wire::V3, None).await;
        let j2 = v2.next_of("sync").await.unwrap();
        let (all, is_bin, _) = first_bin(&mut v3).await;
        assert!(is_bin);
        let (header, update, svb) = parse_sync(&all);
        let mut expect = j2.as_object().unwrap().clone();
        expect.remove("type");
        expect.remove("data");
        expect.insert("full".into(), Value::Bool(true));
        assert_eq!(header, Value::Object(expect), "{perm:?}");
        let (d, t) = doc_from(&update, 31);
        assert_eq!(text(&d, &t), "Hello");
        assert_eq!(svb, wire::section(&sv(&d))[4..].to_vec());
        shutdown(&tx).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_v3_sockets_share_the_full_sync_and_queue_the_formula() {
    for (limits, fragment) in [("", FRAGMENT_BYTES), ("ws_fragment_bytes=10", 10)] {
        v3_sockets_share_the_full_sync(limits, fragment).await;
    }
}

async fn v3_sockets_share_the_full_sync(limits: &str, fragment: usize) {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, limits);
    let (out, mut rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let conn = ConnInit {
        id: 1,
        out,
        queued: queued.clone(),
        heard: Arc::default(),
        permission: Permission::Write,
        user: Some(WsUser { user_id: "u".into(), display_name: "u".into(), avatar_url: None }),
        identity: "user:u".into(),
        seq_key: "u:session0001".into(),
        owner_sid: "sid:session0001".into(),
        revoke: Default::default(),
        wire: Wire::V3,
        resume: None,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    let Out::SyncBin { head, shared, tail, .. } = rx.recv().await.unwrap() else { panic!("sync") };
    assert_eq!(queued.load(Ordering::SeqCst), head.len() + tail.len() + shared.len().min(fragment));
    assert!(shared.len() > 10);
    let mut b = attach_wire(&tx, 2, Some("v"), Permission::Write, Wire::V3, None).await;
    let (_, _, parts) = first_bin(&mut b).await;
    let (_, shared2, _) = parts.unwrap();
    assert_eq!(shared.as_ptr(), shared2.as_ptr());
    shutdown(&tx).await;
}

/// The v3 web client reads no JSON `update`: a reload sent as one never reached an open editor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_reaches_every_socket_in_its_own_protocol() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut v2 = attach_wire(&tx, 1, Some("u"), Permission::Write, Wire::V2, None).await;
    let mut v3 = attach_wire(&tx, 2, Some("v"), Permission::Write, Wire::V3, None).await;
    let (d2, t2) = client(&v2.next_of("sync").await.unwrap(), 31);
    let (d3, t3) = doc_from(&parse_sync(&first_bin(&mut v3).await.0).1, 32);
    w.st.storage.write_file("p", "main.typ", b"Written elsewhere").unwrap();
    reload(&tx).await;
    apply(&d2, &v2.next_of("update").await.unwrap());
    assert_eq!(text(&d2, &t2), "Written elsewhere");
    let relayed = loop {
        match v3.next().await {
            Out::Binary(b) => break b,
            Out::Text(m) if !m.contains(r#""update""#) => {}
            other => panic!("expected a binary update, got {other:?}"),
        }
    };
    let (tag, sections) = wire::split_frame(&relayed, 4).unwrap();
    assert_eq!((tag, sections.len()), (2, 2));
    d3.transact_mut().apply_update(Update::decode_v1(sections[1]).unwrap()).unwrap();
    assert_eq!(text(&d3, &t3), "Written elsewhere");
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resume_gets_a_private_diff_and_a_later_stale_restore_a_full_sync() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach_wire(&tx, 1, Some("u"), Permission::Write, Wire::V3, None).await;
    let (all, _, _) = first_bin(&mut a).await;
    let (head, update, _) = parse_sync(&all);
    let lineage = head["lineage"].as_str().unwrap().to_owned();
    let (dc, tc) = doc_from(&update, 41);
    let client_sv = sv(&dc);
    // Another writer types.
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sb = b.next_of("sync").await.unwrap();
    let (db, tb) = client(&sb, 42);
    tb.insert(&mut db.transact_mut(), 0, "B");
    send(&tx, &b, frame(&whole(&db), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("BHello"));
    // The resume.
    let mut c = attach_wire(&tx, 3, Some("u"), Permission::Write, Wire::V3, Some(Resume { lineage: lineage.clone(), sv: client_sv })).await;
    let (all, is_bin, _) = first_bin(&mut c).await;
    assert!(is_bin, "D-226: a private diff goes out through the fragmented sync path");
    let (h, diff, svb) = parse_sync(&all);
    assert_eq!(h["full"], false);
    assert_eq!(h["lineage"], lineage.as_str());
    dc.transact_mut().apply_update(Update::decode_v1(&diff).unwrap()).unwrap();
    assert_eq!(text(&dc, &tc), "BHello");
    assert_eq!(svb, sv(&dc));
    // A stale-base restore earns a full sync, never a diff.
    c.next_of("peers").await.unwrap();
    let stale = sv(&new_doc(99).0);
    let fr = wire::encode_frame(2, &[br#"{"seq":1}"#.as_slice(), &[0, 0], &stale]);
    // `stale` is an empty state vector; the server's is not.
    send_bin(&tx, &c, fr);
    let (all, is_bin, _) = first_bin(&mut c).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bad_resume_is_answered_with_a_full_sync() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach_wire(&tx, 1, Some("u"), Permission::Write, Wire::V3, None).await;
    let (all, _, _) = first_bin(&mut a).await;
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    // Wrong lineage.
    let r = Resume { lineage: "other".into(), sv: vec![0] };
    let mut s = attach_wire(&tx, 2, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, is_bin, _) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    // An undecodable sv.
    let r = Resume { lineage: lineage.clone(), sv: vec![0x80] };
    let mut s = attach_wire(&tx, 3, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, is_bin, _) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    // A client at 2^60: no panic, a diff.
    let mut sv60 = vec![1];
    vu(&mut sv60, 1u64 << 60);
    vu(&mut sv60, 1);
    let r = Resume { lineage, sv: sv60 };
    let mut s = attach_wire(&tx, 4, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], false);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_diff_over_the_cap_is_the_full_sync() {
    let w = world();
    let body: String = (0..300_000u32).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
    w.st.storage.write_file("p", "main.typ", body.as_bytes()).unwrap();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach_wire(&tx, 1, Some("u"), Permission::Write, Wire::V3, None).await;
    let (all, _, _) = first_bin(&mut a).await;
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    let r = Resume { lineage, sv: vec![0] };
    let mut s = attach_wire(&tx, 2, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, is_bin, _) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_diff_over_32_kib_is_the_shared_full_sync_and_a_small_one_stays_private() {
    // D-226: 40,000 characters encode to more than 32 KiB.
    let w = world();
    let body: String = (0..40_000u32).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
    w.st.storage.write_file("p", "main.typ", body.as_bytes()).unwrap();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach_wire(&tx, 1, Some("u"), Permission::Write, Wire::V3, None).await;
    let (all, _, parts) = first_bin(&mut a).await;
    let (_, full_update, _) = parse_sync(&all);
    assert!(full_update.len() > wire::DIFF_SYNC_MAX_BYTES, "{}", full_update.len());
    let (_, a_shared, _) = parts.unwrap();
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    // An empty sv: the diff is the whole document, so the shared full sync.
    let r = Resume { lineage: lineage.clone(), sv: vec![0] };
    let mut s = attach_wire(&tx, 2, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, is_bin, parts) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    let (_, shared, _) = parts.unwrap();
    assert_eq!(shared.as_ptr(), a_shared.as_ptr(), "the cached update is shared, not copied");
    // A client holding the whole document needs a tiny diff: still private.
    let (dc, _) = doc_from(&full_update, 41);
    let r = Resume { lineage, sv: sv(&dc) };
    let mut s = attach_wire(&tx, 3, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, _, _) = first_bin(&mut s).await;
    let (h, diff, _) = parse_sync(&all);
    assert_eq!(h["full"], false);
    assert!(diff.len() < wire::DIFF_SYNC_MAX_BYTES);
    shutdown(&tx).await;
}

fn encodes_of(lineage: &str) -> usize {
    crate::ws::doc::DIFF_ENCODES.lock().unwrap().get(lineage).copied().unwrap_or(0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resume_clearly_behind_skips_the_diff_encode() {
    // D-228: 40,000 clock units missing is over the cap, so no diff is encoded.
    let w = world();
    let body: String = (0..40_000u32).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
    w.st.storage.write_file("p", "main.typ", body.as_bytes()).unwrap();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach_wire(&tx, 1, Some("u"), Permission::Write, Wire::V3, None).await;
    let (all, _, _) = first_bin(&mut a).await;
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    let (_, full_update, _) = parse_sync(&all);
    let r = Resume { lineage: lineage.clone(), sv: vec![0] };
    let mut s = attach_wire(&tx, 2, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], true);
    assert_eq!(encodes_of(&lineage), 0, "no diff encode for an sv this far behind");
    // A client holding everything still encodes, and gets a private diff.
    let (dc, _) = doc_from(&full_update, 41);
    let r = Resume { lineage: lineage.clone(), sv: sv(&dc) };
    let mut s = attach_wire(&tx, 3, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], false);
    assert_eq!(encodes_of(&lineage), 1);
    // A gap just under the threshold still encodes (the lower bound does not exceed the cap).
    let mut remote = yrs::StateVector::decode_v1(&sv(&dc)).unwrap();
    let (cid, clock) = remote.iter().next().map(|(c, k)| (*c, *k)).unwrap();
    remote.set_min(cid, clock - wire::DIFF_SYNC_MAX_BYTES as u32);
    let r = Resume { lineage: lineage.clone(), sv: yrs::updates::encoder::Encode::encode_v1(&remote) };
    let mut s = attach_wire(&tx, 4, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    first_bin(&mut s).await;
    assert_eq!(encodes_of(&lineage), 2);
    // One unit more than the cap: skipped.
    remote.set_min(cid, clock - wire::DIFF_SYNC_MAX_BYTES as u32 - 1);
    let r = Resume { lineage: lineage.clone(), sv: yrs::updates::encoder::Encode::encode_v1(&remote) };
    let mut s = attach_wire(&tx, 5, Some("u"), Permission::Write, Wire::V3, Some(r)).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], true);
    assert_eq!(encodes_of(&lineage), 2);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn relays_follow_each_receivers_protocol() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut o3 = attach_wire(&tx, 2, Some("v"), Permission::Write, Wire::V3, None).await;
    let mut o2 = attach(&tx, 3, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    first_bin(&mut o3).await;
    o3.next_of("peers").await.unwrap();
    o2.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 51);
    ta.insert(&mut da.transact_mut(), 0, "A");
    let u = whole(&da);
    send(&tx, &a, frame(&u, Some(1), None, None));
    let Out::Binary(b) = o3.next().await else { panic!("binary relay") };
    let j = o2.next_of("update").await.unwrap();
    let (tag, sections) = wire::split_frame(&b, 4).unwrap();
    assert_eq!(tag, 2);
    assert_eq!(sections[0], b"{}");
    assert_eq!(b.to_vec(), wire::relay_frame(sections[1], None));
    assert_eq!(sections[1], data(&j).as_slice());

    // A v3 restore over the synced state: the v3 observer gets the restore header, v2 the JSON.
    let mut r3 = attach_wire(&tx, 4, Some("u"), Permission::Write, Wire::V3, None).await;
    let (all, _, _) = first_bin(&mut r3).await;
    let (_, up, svb) = parse_sync(&all);
    let (dr, tr) = doc_from(&up, 52);
    {
        let mut t = dr.transact_mut();
        tr.remove_range(&mut t, 0, 1);
    }
    let hdr = format!(r#"{{"seq":1,"ref":"{}"}}"#, crate::ws::persist::text_hash("AHello"));
    send_bin(&tx, &r3, wire::encode_frame(2, &[hdr.as_bytes(), &whole(&dr), &svb]));
    let Out::Binary(b) = o3.next().await else { panic!("restore relay") };
    let (_, sections) = wire::split_frame(&b, 4).unwrap();
    assert_eq!(sections[0], br#"{"restore":true,"replaced":false}"#);
    let j = o2.next_of("update").await.unwrap();
    assert_eq!(j["restore"], true);
    assert_eq!(j["replaced"], false);
    shutdown(&tx).await;
}
