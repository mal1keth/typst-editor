//! RF-04: refusals (D-074 cost strikes, HARD and memory refusals, an unreadable file) and the
//! History row of an edit during an in-flight save (I7).

use super::rf_helpers::*;
use super::*;

/// At most one new struct per frame (a frame of two inserts is too costly), and budgets that
/// refill fast, so only the strike rule decides the closes.
const COSTLY: &str = "max_new_structs=1,session_refill_ms=1000000,identity_refill_ms=1000000";

/// A whole-state frame of two new inserts from a client synced to `sync`: too costly under COSTLY.
fn costly_frame(sync: &Value, id: u64, seq: u32) -> Vec<u8> {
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
    let mut b2 = open(&tx2, 4, "v", 74).await;
    let sa2 = a2.next_of("sync").await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    send(&tx2, &a2, costly_frame(&sa2, 73, 1));
    assert_eq!(a2.next_of("never").await, Err((1013, proto::TOO_COSTLY.to_owned())));
    assert!(budgets.in_cooldown("user:u"));
    assert!(!budgets.in_cooldown("user:v"));
    assert!(b2.quiet(300).await.is_none(), "the other socket is left alone");
    assert!(w2.reg.resets.lock().unwrap().is_empty(), "no reset was claimed");
    // The other account keeps editing the same lineage.
    b2.edit(&tx2, 5, "!", 1);
    let saved = b2.next_of("saved").await.unwrap();
    assert_eq!(saved["seq"], 1);
    assert_eq!(saved["lineage"], b2.sync["lineage"]);
    assert_eq!(disk(&w2).as_deref(), Some("Hello!"));
    shutdown(&tx2).await;
}

/// I7 (adopts `review_edit_during_inflight_save_loses_history`): an editor who types while a save
/// is in flight stays a recent editor past that write, so the next save records their edit.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_edit_during_inflight_save_gets_history() {
    let w = world();
    let tx = spawn_doc(&w, 1, 100, 60_000, "");
    let mut a = open(&tx, 1, "u", 11).await;
    a.edit(&tx, 0, "1", 1);
    // Hold the project guard: the debounced save snapshots "1Hello" and waits.
    let g = w.st.project_locks.lock("p").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    a.edit(&tx, 0, "2", 2);
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(g);
    saved_seq(&mut a, 2).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(disk(&w).as_deref(), Some("21Hello"));
    let texts = w.st.db.call_blocking(|c| Ok(crate::history::kept_texts(c))).unwrap();
    assert_eq!(texts, [(Some("Hello".to_owned()), Some("21Hello".to_owned()))]);
    shutdown(&tx).await;
}

/// I7: a snapshot editor who did not type during the save is no longer a recent editor after the
/// write: the next save's row is the one who did.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_unread_editor_dropped_after_write() {
    let w = world();
    let tx = spawn_doc(&w, 1, 100, 60_000, "");
    let mut a = open(&tx, 1, "u", 11).await;
    let b = open(&tx, 2, "v", 12).await;
    // v edits; the save of "vHello" snapshots v and waits on the guard.
    b.edit(&tx, 0, "v", 1);
    let g = w.st.project_locks.lock("p").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // u edits during the save.
    let ub = a.next_of("update").await.unwrap();
    apply(&a.d, &ub);
    a.edit(&tx, 6, "u", 1);
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(g);
    saved_seq(&mut a, 1).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(disk(&w).as_deref(), Some("vHellou"));
    let rows = history_rows(&w).await;
    let users: Vec<Option<String>> = rows.iter().map(|(u, _)| u.clone()).collect();
    assert_eq!(users, vec![Some("v".to_owned()), Some("u".to_owned())], "rows {rows:?}");
    shutdown(&tx).await;
}

/// D-507: a visitor with a write link is an editor like the others, but only by changing the text.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_a_visitors_edits_are_their_own() {
    let w = world();
    let tx = spawn_doc(&w, 1, 100, 60_000, "");
    let visitor = Tab::of(attach(&tx, 1, None, Permission::Write).await, 11).await;
    let mut a = open(&tx, 2, "u", 12).await;
    // The visitor's whole state again, with nothing new in it, takes no credit for the next edit.
    visitor.edit(&tx, 0, "", 1);
    a.edit(&tx, 0, "u", 1);
    saved_seq(&mut a, 1).await;
    // The visitor's save waits on the guard while u types on.
    visitor.edit(&tx, 5, "v", 2);
    let g = w.st.project_locks.lock("p").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    a.edit(&tx, 0, "u", 2);
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(g);
    saved_seq(&mut a, 2).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(disk(&w).as_deref(), Some("uuHellov"));
    let users: Vec<Option<String>> = history_rows(&w).await.into_iter().map(|(u, _)| u).collect();
    assert_eq!(users, [Some("u".to_owned()), None, Some("u".to_owned())]);
    shutdown(&tx).await;
}

/// M3: a file that cannot be read (a directory) answers `Refused` and queues no close on the
/// socket; the route closes it 1008 with no presence.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_unreadable_file_is_refused() {
    let w = world();
    std::fs::create_dir(w.st.storage.project_dir("p").unwrap().join("dir.typ")).unwrap();
    let tx = spawn_at(&w, "p", "dir.typ", 60_000, "");
    let (conn, mut rx) = conn(1, Some("u"), Permission::Write);
    assert_eq!(attach_reply(&tx, conn).await, AttachReply::Refused);
    let got = tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("the conn is dropped");
    assert!(got.is_none(), "no message is queued: {got:?}");
    until(|| w.reg.released.lock().unwrap().iter().any(|(k, g)| k == "p:dir.typ" && *g == 1)).await;
}

/// Limits and a memory budget under which any growth of a document is refused: past the HARD ceiling (I12c, §3.4),
/// and over the memory budget.
const NO_GROWTH: [(&str, u64); 2] = [("soft_structs=0,hard_structs=0,compact_quiet=60000", 1 << 30), ("", 1)];

/// D-074 keeps D-051 for HARD and memory refusals: every socket is reset, and no strike is
/// counted, so the same account's next refusal resets again (no cooldown).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_hard_and_memory_refusals_reset_without_strikes() {
    for (limits, memory) in NO_GROWTH {
        let w = world_with_reset_window(Duration::ZERO);
        let mut budgets = None;
        for gen in 1..=2u64 {
            let (tx, b) = spawn_doc_with(&w, gen, 60_000, 60_000, limits, budgets.clone(), Some(MemoryLedger::new(memory)));
            budgets = Some(b);
            let mut a = open(&tx, 2 * gen, "u", 80 + gen).await;
            let mut v = open(&tx, 2 * gen + 1, "v", 90 + gen).await;
            a.edit(&tx, 0, "x", 1);
            assert_eq!(a.next_of("never").await, size_limit(), "{limits} gen {gen}");
            assert_eq!(v.next_of("never").await, reset(), "{limits} gen {gen}");
            until(|| tx.is_closed()).await;
            assert!(!budgets.as_ref().unwrap().in_cooldown("user:u"), "{limits} gen {gen}");
        }
        assert_eq!(disk(&w).as_deref(), Some("Hello"));
    }
}

/// D-207: a HARD or memory refusal inside the reset window closes only its sender, still SIZE_LIMIT.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf04_hard_and_memory_refusals_without_a_reset_are_size_limit() {
    for (limits, memory) in NO_GROWTH {
        let w = world();
        let (tx1, budgets) = spawn_doc_with(&w, 1, 60_000, 60_000, limits, None, Some(MemoryLedger::new(memory)));
        let mut a = open(&tx1, 1, "u", 91).await;
        a.edit(&tx1, 0, "x", 1);
        assert_eq!(a.next_of("never").await, size_limit(), "{limits}");
        until(|| tx1.is_closed()).await;
        // The second refusal, inside the reset window: no reset is claimed.
        let (tx2, _) = spawn_doc_with(&w, 2, 60_000, 60_000, limits, Some(budgets), Some(MemoryLedger::new(memory)));
        let mut a2 = open(&tx2, 3, "u", 92).await;
        let mut v2 = open(&tx2, 4, "v", 93).await;
        a2.edit(&tx2, 0, "x", 1);
        assert_eq!(a2.next_of("never").await, size_limit(), "{limits}");
        assert!(v2.quiet(300).await.is_none(), "{limits}: the other socket is left alone");
        assert_eq!(w.reg.resets.lock().unwrap().len(), 1, "{limits}: only the first refusal reset");
        shutdown(&tx2).await;
    }
}
