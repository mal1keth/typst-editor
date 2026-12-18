//! RF2-02: access (N3, N6; D-086)

use super::rf_helpers::*;

/// N6 under D-094 (which replaced D-086.3's read-link gate): a read link's viewer is charged to the
/// reader pool, not to the link's identity, so the link being in debt never refuses it: the viewer
/// syncs, and so does a write link of the same project. The reader gate is in r3_readers.rs.
// SWARM-PATCH(R3-C2): D-094 replaces D-086.3's read-link gate (X3): a read link's spend goes to
// the reader pool and never refuses its viewers; the reader gate is in r3_readers.rs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_read_link_viewer_is_charged_and_syncs_despite_debt() {
    let w = real_with(100, "identity_capacity_ms=1,identity_refill_ms=0").await;
    assert_eq!(w.collab.budgets().charge("sid", "read:link:l1", 10.0), Ok(()));
    let mut r = w.open_as("main.typ", "v=2&session=readerAAAA1&shareToken=rl", None).await;
    next_json(&mut r, "sync").await.expect("D-094: a read link is never refused as a class");
    // A write link of the same project has its own identity and connects.
    let mut wl = w.open_as("main.typ", "v=2&session=holderAAAA1&shareToken=wl", None).await;
    next_json(&mut wl, "sync").await.expect("the write link is not the read link's debt");
}

/// Phase C's K3 under D-086.3: a user in cooldown still reads, because its read socket is
/// `read:user:<id>`, not the writer identity in cooldown.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf2_read_socket_of_a_user_in_cooldown_connects() {
    let w = real(100).await;
    for _ in 0..2 {
        w.collab.budgets().note_kill("sid", "user:reader");
    }
    assert!(w.collab.budgets().in_cooldown("user:reader"));
    let mut r = w.open_as("main.typ", "v=2&session=readerAAAA2", Some("reader")).await;
    let sync = next_json(&mut r, "sync").await.expect("the reader in cooldown still syncs");
    assert_eq!(sync["readOnly"], true);
}
