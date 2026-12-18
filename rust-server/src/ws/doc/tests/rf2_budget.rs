//! RF2-02: budgets (N3, D-086)

use super::rf_helpers::*;
use super::*;
use crate::ws::budget::BudgetRefusal;

async fn attach_as(tx: &mpsc::UnboundedSender<DocCmd>, id: u64, identity: &str, seq_key: &str) -> Sock {
    let (out, rx) = mpsc::unbounded_channel();
    let conn = ConnInit {
        id,
        out,
        queued: Arc::new(AtomicUsize::new(0)),
        permission: Permission::Write,
        user: None,
        identity: identity.into(),
        seq_key: seq_key.into(),
        owner_sid: format!("sid:{seq_key}"),
        revoke: Default::default(),
        wire: crate::ws::wire::Wire::V2,
        resume: None,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    Sock { id, rx, seen: Vec::new() }
}

fn server_client(sync: &Value) -> u64 {
    let (d, _) = client(sync, 50);
    let c = d.transact().state_vector().iter().next().map(|(c, _)| c.get()).unwrap();
    c
}

/// N3, D-086.1 (adopts `review_links_identity_cooldown_by_two_cheap_frames`): two cheap
/// estimate refusals from holders of one write link reset the document once, then cool that
/// link down; the minter's other link still connects and edits, and so does the minter.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_links_identity_cooldown_is_per_link() {
    // Charges are measured wall time: on a slow runner a budget refusal could win over the cost
    // refusal this row pins. Capacities this large keep every bucket out of debt, so only the
    // cost/strike logic decides.
    const NO_DEBT: &str = "session_capacity_ms=1000000,session_refill_ms=1000000,\
        identity_capacity_ms=1000000,identity_refill_ms=1000000,\
        process_capacity_ms=1000000,process_refill_ms=1000000";
    let w1 = world();
    let (tx1, budgets) = spawn_doc_with(&w1, 1, 60_000, 60_000, NO_DEBT, None, None);
    let mut atk = attach_as(&tx1, 1, "links:owner:lA", "anon:atkAAAA1").await;
    let mut same = attach_as(&tx1, 2, "links:owner:lA", "anon:honAAAA1").await;
    let s = atk.next_of("sync").await.unwrap();
    same.next_of("sync").await.unwrap();
    send(&tx1, &atk, frame(&siblings(server_client(&s), 9001, 1001), Some(1), None, None));
    let reset = Err((1013, proto::DOC_RESET.to_owned()));
    // D-133: the sender of the resetting frame gets its own reason.
    assert_eq!(atk.next_of("never").await, Err((1013, proto::TOO_COSTLY_RESET.to_owned())));
    assert_eq!(same.next_of("never").await, reset);
    until(|| tx1.is_closed()).await;
    assert!(!budgets.in_cooldown("links:owner:lA"));

    let w2 = world();
    let (tx2, _) = spawn_doc_with(&w2, 1, 100, 60_000, NO_DEBT, Some(budgets.clone()), None);
    let mut atk2 = attach_as(&tx2, 3, "links:owner:lA", "anon:atkAAAA2").await;
    let mut other = attach_as(&tx2, 4, "links:owner:lB", "anon:othAAAA1").await;
    let s2 = atk2.next_of("sync").await.unwrap();
    let so = other.next_of("sync").await.unwrap();
    send(&tx2, &atk2, frame(&siblings(server_client(&s2), 9002, 1001), Some(1), None, None));
    assert_eq!(atk2.next_of("never").await, Err((1013, proto::TOO_COSTLY.to_owned())));

    // Holders of the same link share its cooldown (the link is the unit of trust) ...
    assert!(budgets.in_cooldown("links:owner:lA"));
    assert_eq!(budgets.admit_connect("links:owner:lA"), Err(BudgetRefusal::SlowDown));
    // ... the minter's other link and the minter itself are not touched.
    assert!(!budgets.in_cooldown("links:owner"));
    assert_eq!(budgets.admit_connect("links:owner:lB"), Ok(()));
    assert_eq!(budgets.admit_frame("anon:othAAAA1", "links:owner:lB"), Ok(()));
    assert_eq!(budgets.admit_connect("user:owner"), Ok(()));
    let (d, t) = client(&so, 74);
    t.insert(&mut d.transact_mut(), 5, "!");
    send(&tx2, &other, frame(&whole(&d), Some(1), None, None));
    assert_eq!(other.next_of("saved").await.unwrap()["seq"], 1);
    shutdown(&tx2).await;
}
