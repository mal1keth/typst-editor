//! RF-04: refusals (D-074 cost strikes, HARD and memory refusals, an unreadable file) and the
//! History row of an edit during an in-flight save (I7).

use super::rf_helpers::*;
use super::*;

/// At most one new struct per frame (a frame of two inserts is too costly), and budgets that
/// refill fast, so only the strike rule decides the closes.
const COSTLY: &str = "max_new_structs=1,session_refill_ms=1000000,identity_refill_ms=1000000";

/// A whole-state frame of two new inserts from a client synced to `sync`: too costly under COSTLY.
fn costly_frame(sync: &Value, id: u64, seq: u32) -> String {
    let (d, t) = client(sync, id);
    {
        let mut txn = d.transact_mut();
        t.insert(&mut txn, 0, "x");
        t.insert(&mut txn, 3, "y");
    }
    frame(&whole(&d), Some(seq), None, None)
}

fn reset() -> Result<Value, (u16, String)> {
    Err((1013, proto::DOC_RESET.to_owned()))
}

/// D-133: the sender of the frame that reset the document gets its own reason, so the web client
/// counts only refusals of its own frame; every other socket gets `reset()`.
fn sender_reset() -> Result<Value, (u16, String)> {
    Err((1013, proto::TOO_COSTLY_RESET.to_owned()))
}

/// D-207: the sender of a HARD or memory refusal gets SIZE_LIMIT, with a reset or without one.
fn size_limit() -> Result<Value, (u16, String)> {
    Err((1013, proto::SIZE_LIMIT.to_owned()))
}

/// D-074: an account's first strike resets the document for every socket, and starts no cooldown.
/// D-133: the sender is closed with TOO_COSTLY_RESET, the bystander with DOC_RESET.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_first_strike_still_resets() {
    let w = world();
    let (tx, budgets) = spawn_doc_with(&w, 1, 60_000, 60_000, COSTLY, None, None);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    send(&tx, &a, costly_frame(&sa, 71, 1));
    assert_eq!(a.next_of("never").await, sender_reset());
    assert_eq!(b.next_of("never").await, reset());
    until(|| tx.is_closed()).await;
    assert!(!budgets.in_cooldown("user:u"));
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
}

/// D-074 (adopts `review_cheap_frame_resets_everyone`): the same account's second strike within
/// `kill_window` closes only its sender (1013 TOO_COSTLY) and starts its cooldown, even where the
/// reset window would allow another reset; the other socket keeps editing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_second_strike_closes_only_the_sender() {
    // 1st strike, on a first document: a reset.
    let w1 = world();
    let (tx1, budgets) = spawn_doc_with(&w1, 1, 60_000, 60_000, COSTLY, None, None);
    let mut a = attach(&tx1, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx1, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    send(&tx1, &a, costly_frame(&sa, 72, 1));
    assert_eq!(a.next_of("never").await, sender_reset());
    assert_eq!(b.next_of("never").await, reset());
    until(|| tx1.is_closed()).await;
    assert!(!budgets.in_cooldown("user:u"));

    // 2nd strike, on a second document whose reset window is 0 (a reset would be allowed).
    let w2 = world_with_reset_window(Duration::ZERO);
    let (tx2, _) = spawn_doc_with(&w2, 1, 100, 60_000, COSTLY, Some(budgets.clone()), None);
    let mut a2 = attach(&tx2, 3, Some("u"), Permission::Write).await;
    let mut b2 = attach(&tx2, 4, Some("v"), Permission::Write).await;
    let sa2 = a2.next_of("sync").await.unwrap();
    let sb2 = b2.next_of("sync").await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    send(&tx2, &a2, costly_frame(&sa2, 73, 1));
    assert_eq!(a2.next_of("never").await, Err((1013, proto::TOO_COSTLY.to_owned())));
    assert!(budgets.in_cooldown("user:u"));
    assert!(!budgets.in_cooldown("user:v"));
    assert!(b2.quiet(300).await.is_none(), "the other socket is left alone");
    assert!(w2.reg.resets.lock().unwrap().is_empty(), "no reset was claimed");
    // The other account keeps editing the same lineage.
    let (db, tb) = client(&sb2, 74);
    tb.insert(&mut db.transact_mut(), 5, "!");
    send(&tx2, &b2, frame(&whole(&db), Some(1), None, None));
    let saved = b2.next_of("saved").await.unwrap();
    assert_eq!(saved["seq"], 1);
    assert_eq!(saved["lineage"], sb2["lineage"]);
    assert_eq!(disk(&w2).as_deref(), Some("Hello!"));
    shutdown(&tx2).await;
}

/// I7 (adopts `review_edit_during_inflight_save_loses_history`): an editor who types while a save
/// is in flight stays a recent editor past that write, so the next save records their edit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_edit_during_inflight_save_gets_history() {
    let w = world();
    let tx = spawn_doc(&w, 1, 100, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 11);
    ta.insert(&mut da.transact_mut(), 0, "1");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    // Hold the project guard: the debounced save snapshots "1Hello" and waits.
    let g = w.st.project_locks.lock("p").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    ta.insert(&mut da.transact_mut(), 0, "2");
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(g);
    loop {
        let s = a.next_of("saved").await.unwrap();
        if s["seq"] == 2 {
            break;
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(disk(&w).as_deref(), Some("21Hello"));
    let rows = history_rows(&w).await;
    let users: Vec<Option<String>> = rows.iter().map(|(u, _)| u.clone()).collect();
    assert_eq!(users, vec![Some("u".to_owned()), Some("u".to_owned())], "rows {rows:?}");
    shutdown(&tx).await;
}

/// I7: a snapshot editor who did not type during the save is no longer a recent editor after the
/// write: the next save's row is the one who did.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_unread_editor_dropped_after_write() {
    let w = world();
    let tx = spawn_doc(&w, 1, 100, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let sb = b.next_of("sync").await.unwrap();
    // v edits; the save of "vHello" snapshots v and waits on the guard.
    let (db, tb) = client(&sb, 12);
    tb.insert(&mut db.transact_mut(), 0, "v");
    send(&tx, &b, frame(&whole(&db), Some(1), None, None));
    let g = w.st.project_locks.lock("p").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // u edits during the save.
    let (da, ta) = client(&sa, 11);
    let ub = a.next_of("update").await.unwrap();
    da.transact_mut().apply_update(Update::decode_v1(&data(&ub)).unwrap()).unwrap();
    ta.insert(&mut da.transact_mut(), 6, "u");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(g);
    loop {
        let s = a.next_of("saved").await.unwrap();
        if s["seq"] == 1 {
            break;
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(disk(&w).as_deref(), Some("vHellou"));
    let rows = history_rows(&w).await;
    let users: Vec<Option<String>> = rows.iter().map(|(u, _)| u.clone()).collect();
    assert_eq!(users, vec![Some("v".to_owned()), Some("u".to_owned())], "rows {rows:?}");
    shutdown(&tx).await;
}

/// M3: a file that cannot be read (a directory) answers `Refused` and queues no close on the
/// socket; the route closes it 1008 with no presence.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_unreadable_file_is_refused() {
    let w = world();
    std::fs::create_dir(w.st.storage.project_dir("p").unwrap().join("dir.typ")).unwrap();
    let tx = spawn_at(&w, "p", "dir.typ", 60_000);
    let (out, mut rx) = mpsc::unbounded_channel();
    let conn = ConnInit {
        id: 1,
        out,
        queued: Arc::new(AtomicUsize::new(0)),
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
    assert_eq!(r.await.unwrap(), AttachReply::Refused);
    let got = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("the conn is dropped");
    assert!(got.is_none(), "no message is queued: {got:?}");
    until(|| w.reg.released.lock().unwrap().iter().any(|(k, g)| k == "p:dir.typ" && *g == 1)).await;
}

/// The frames of `sync`'s next whole state with one more insert.
fn one_insert(sync: &Value, id: u64) -> String {
    let (d, t) = client(sync, id);
    t.insert(&mut d.transact_mut(), 0, "x");
    frame(&whole(&d), Some(1), None, None)
}

/// D-074 keeps D-051 for HARD and memory refusals: every socket is reset, and no strike is
/// counted, so the same account's next refusal resets again (no cooldown).
async fn resets_without_strikes(limits: &str, ledger: impl Fn() -> MemoryLedger) {
    let w = world_with_reset_window(Duration::ZERO);
    let mut budgets = None;
    for gen in 1..=2u64 {
        let (tx, b) = spawn_doc_with(&w, gen, 60_000, 60_000, limits, budgets.clone(), Some(ledger()));
        budgets = Some(b);
        let mut a = attach(&tx, 2 * gen, Some("u"), Permission::Write).await;
        let mut v = attach(&tx, 2 * gen + 1, Some("v"), Permission::Write).await;
        let sa = a.next_of("sync").await.unwrap();
        v.next_of("sync").await.unwrap();
        send(&tx, &a, one_insert(&sa, 80 + gen));
        assert_eq!(a.next_of("never").await, size_limit(), "gen {gen}");
        assert_eq!(v.next_of("never").await, reset(), "gen {gen}");
        until(|| tx.is_closed()).await;
        assert!(!budgets.as_ref().unwrap().in_cooldown("user:u"), "gen {gen}");
    }
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
}

/// I12c: past the HARD ceiling a growing frame resets the document (§3.4), with no strike.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_hard_ceiling_resets() {
    resets_without_strikes("soft_structs=0,hard_structs=0,compact_quiet=60000", || MemoryLedger::new(1 << 30)).await;
}

/// I12c: over the memory budget, growth of the largest document is refused like HARD (§3.4).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_memory_growth_refused() {
    resets_without_strikes("", || MemoryLedger::new(1)).await;
}

/// D-207: a HARD or memory refusal inside the reset window closes only its sender, still SIZE_LIMIT.
async fn size_refusal_without_reset(limits: &str, ledger: impl Fn() -> MemoryLedger) {
    let w = world();
    let (tx1, budgets) = spawn_doc_with(&w, 1, 60_000, 60_000, limits, None, Some(ledger()));
    let mut a = attach(&tx1, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    send(&tx1, &a, one_insert(&sa, 91));
    assert_eq!(a.next_of("never").await, size_limit());
    until(|| tx1.is_closed()).await;
    // The second refusal, inside the reset window: no reset is claimed.
    let (tx2, _) = spawn_doc_with(&w, 2, 60_000, 60_000, limits, Some(budgets), Some(ledger()));
    let mut a2 = attach(&tx2, 3, Some("u"), Permission::Write).await;
    let mut v2 = attach(&tx2, 4, Some("v"), Permission::Write).await;
    let sa2 = a2.next_of("sync").await.unwrap();
    v2.next_of("sync").await.unwrap();
    send(&tx2, &a2, one_insert(&sa2, 92));
    assert_eq!(a2.next_of("never").await, size_limit());
    assert!(v2.quiet(300).await.is_none(), "the other socket is left alone");
    assert_eq!(w.reg.resets.lock().unwrap().len(), 1, "only the first refusal reset");
    shutdown(&tx2).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_hard_ceiling_without_reset_is_size_limit() {
    size_refusal_without_reset("soft_structs=0,hard_structs=0,compact_quiet=60000", || MemoryLedger::new(1 << 30)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_memory_growth_without_reset_is_size_limit() {
    size_refusal_without_reset("", || MemoryLedger::new(1)).await;
}
