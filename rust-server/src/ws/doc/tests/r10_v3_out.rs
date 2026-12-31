//! D-211 (Stage C, C4): outbound. The full sync, the private state-vector diff, and relays.

use std::sync::atomic::Ordering;

use super::*;
use crate::ws::transport::sink::FRAGMENT_BYTES;
use super::rf_helpers::vu;
use crate::ws::wire::{self, Resume};

async fn attach_resuming(tx: &Tx, id: u64, user: &str, resume: Resume) -> Sock {
    let (conn, rx) = conn(id, Some(user), Permission::Write);
    attach_conn(tx, ConnInit { resume: Some(resume), ..conn }, rx).await
}

/// A socket's first message: its joined bytes, and whether it was the shared `Out::Sync`.
async fn first_bin(s: &mut Sock) -> (Vec<u8>, bool, Option<(bytes::Bytes, bytes::Bytes, bytes::Bytes)>) {
    match s.next().await {
        Out::Sync { head, shared, tail, .. } => {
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
async fn an_attach_gets_the_full_sync() {
    for perm in [Permission::Write, Permission::Read] {
        let w = world();
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
        let mut a = attach(&tx, 1, Some("u"), perm).await;
        let (all, shared, _) = first_bin(&mut a).await;
        assert!(shared);
        let (header, update, svb) = parse_sync(&all);
        let mut expect = serde_json::json!({
            "lineage": header["lineage"].as_str().unwrap(),
            "full": true,
            "diskHash": crate::ws::persist::text_hash("Hello"),
        });
        expect[if perm == Permission::Read { "readOnly" } else { "ackApplied" }] = true.into();
        assert_eq!(header, expect, "{perm:?}");
        let (d, t) = doc_from(&update, 31);
        assert_eq!(text(&d, &t), "Hello");
        assert_eq!(svb, wire::section(&sv(&d))[4..].to_vec());
        shutdown(&tx).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_reaches_every_socket() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = open(&tx, 1, "u", 31).await;
    let mut b = open(&tx, 2, "v", 32).await;
    w.st.storage.write_file("p", "main.typ", b"Written elsewhere").unwrap();
    reload(&tx).await;
    for tab in [&mut a, &mut b] {
        let u = tab.next_of("update").await.unwrap();
        apply(&tab.d, &u);
        assert_eq!(tab.text(), "Written elsewhere");
    }
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resume_gets_a_private_diff_and_a_later_stale_restore_a_full_sync() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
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
    let mut c = attach_resuming(&tx, 3, "u", Resume { lineage: lineage.clone(), sv: client_sv }).await;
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
    send(&tx, &c, fr);
    let (all, is_bin, _) = first_bin(&mut c).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bad_resume_is_answered_with_a_full_sync() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (all, _, _) = first_bin(&mut a).await;
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    // Wrong lineage.
    let r = Resume { lineage: "other".into(), sv: vec![0] };
    let mut s = attach_resuming(&tx, 2, "u", r).await;
    let (all, is_bin, _) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    // An undecodable sv.
    let r = Resume { lineage: lineage.clone(), sv: vec![0x80] };
    let mut s = attach_resuming(&tx, 3, "u", r).await;
    let (all, is_bin, _) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    // A client at 2^60: no panic, a diff.
    let mut sv60 = vec![1];
    vu(&mut sv60, 1u64 << 60);
    vu(&mut sv60, 1);
    let r = Resume { lineage, sv: sv60 };
    let mut s = attach_resuming(&tx, 4, "u", r).await;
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
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (all, _, _) = first_bin(&mut a).await;
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    let r = Resume { lineage, sv: vec![0] };
    let mut s = attach_resuming(&tx, 2, "u", r).await;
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
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (all, _, parts) = first_bin(&mut a).await;
    let (_, full_update, _) = parse_sync(&all);
    assert!(full_update.len() > wire::DIFF_SYNC_MAX_BYTES, "{}", full_update.len());
    let (_, a_shared, _) = parts.unwrap();
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    // An empty sv: the diff is the whole document, so the shared full sync.
    let r = Resume { lineage: lineage.clone(), sv: vec![0] };
    let mut s = attach_resuming(&tx, 2, "u", r).await;
    let (all, is_bin, parts) = first_bin(&mut s).await;
    assert!(is_bin);
    assert_eq!(parse_sync(&all).0["full"], true);
    let (_, shared, _) = parts.unwrap();
    assert_eq!(shared.as_ptr(), a_shared.as_ptr(), "the cached update is shared, not copied");
    // A client holding the whole document needs a tiny diff: still private.
    let (dc, _) = doc_from(&full_update, 41);
    let r = Resume { lineage, sv: sv(&dc) };
    let mut s = attach_resuming(&tx, 3, "u", r).await;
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
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (all, _, _) = first_bin(&mut a).await;
    let lineage = parse_sync(&all).0["lineage"].as_str().unwrap().to_owned();
    let (_, full_update, _) = parse_sync(&all);
    let r = Resume { lineage: lineage.clone(), sv: vec![0] };
    let mut s = attach_resuming(&tx, 2, "u", r).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], true);
    assert_eq!(encodes_of(&lineage), 0, "no diff encode for an sv this far behind");
    // A client holding everything still encodes, and gets a private diff.
    let (dc, _) = doc_from(&full_update, 41);
    let r = Resume { lineage: lineage.clone(), sv: sv(&dc) };
    let mut s = attach_resuming(&tx, 3, "u", r).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], false);
    assert_eq!(encodes_of(&lineage), 1);
    // A gap just under the threshold still encodes (the lower bound does not exceed the cap).
    let mut remote = yrs::StateVector::decode_v1(&sv(&dc)).unwrap();
    let (cid, clock) = remote.iter().next().map(|(c, k)| (*c, *k)).unwrap();
    remote.set_min(cid, clock - wire::DIFF_SYNC_MAX_BYTES as u32);
    let r = Resume { lineage: lineage.clone(), sv: yrs::updates::encoder::Encode::encode_v1(&remote) };
    let mut s = attach_resuming(&tx, 4, "u", r).await;
    first_bin(&mut s).await;
    assert_eq!(encodes_of(&lineage), 2);
    // One unit more than the cap: skipped.
    remote.set_min(cid, clock - wire::DIFF_SYNC_MAX_BYTES as u32 - 1);
    let r = Resume { lineage: lineage.clone(), sv: yrs::updates::encoder::Encode::encode_v1(&remote) };
    let mut s = attach_resuming(&tx, 5, "u", r).await;
    let (all, _, _) = first_bin(&mut s).await;
    assert_eq!(parse_sync(&all).0["full"], true);
    assert_eq!(encodes_of(&lineage), 2);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn relays_carry_the_update_and_a_restores_header() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let a = open(&tx, 1, "u", 51).await;
    let mut o = attach(&tx, 2, Some("v"), Permission::Write).await;
    o.next_of("sync").await.unwrap();
    o.next_of("peers").await.unwrap();
    a.edit(&tx, 0, "A", 1);
    let Out::Binary(b) = o.next().await else { panic!("the relay") };
    let (tag, sections) = wire::split_frame(&b, 4).unwrap();
    assert_eq!((tag, sections[0]), (2, b"{}".as_slice()));
    assert_eq!(b.to_vec(), wire::relay_frame(sections[1], None));

    // A restore over the synced state.
    let mut r = open(&tx, 4, "u", 52).await;
    let base = sv(&r.d);
    r.t.remove_range(&mut r.d.transact_mut(), 0, 1);
    send(&tx, &r, frame(&whole(&r.d), Some(1), Some(&base), Some(&crate::ws::persist::text_hash("AHello"))));
    r.next_of("restored").await.unwrap();
    let u = o.next_of("update").await.unwrap();
    assert_eq!((&u["restore"], &u["replaced"]), (&true.into(), &false.into()));
    shutdown(&tx).await;
}
