//! D-204: restore relays are marked; one History group per session's replacing restores.

use super::*;
use crate::ws::authorize::tests::collab_deps;
use crate::ws::Collab;

struct GroupReg {
    inner: Arc<Reg>,
    collab: Collab,
}

impl DocRegistry for GroupReg {
    fn release(&self, key: &str, gen: u64) {
        self.inner.release(key, gen)
    }
    fn claim_reset(&self, key: &str) -> bool {
        self.inner.claim_reset(key)
    }
    fn restore_group(&self, doc_key: &str, seq_key: &str) -> Option<String> {
        Some(self.collab.restore_group(doc_key, seq_key))
    }
}

fn spawn_grouped(w: &World) -> Tx {
    let collab = Collab::new(collab_deps(&w.st));
    let reg = Arc::new(GroupReg { inner: w.reg.clone(), collab });
    start_main(1, deps(w, 60_000, 60_000, ""), reg)
}

/// A signed-in writer whose session (seq key) is `session`.
async fn attach_session(tx: &Tx, id: u64, user: &str, session: &str) -> Sock {
    let (conn, rx) = conn(id, Some(user), Permission::Write);
    attach_conn(tx, ConnInit { seq_key: session.into(), owner_sid: format!("sid:{session}"), ..conn }, rx).await
}

/// A restore without a ref over text the tab had not seen: `replaced` is true.
fn replace_with(tx: &Tx, s: &Sock, d: &Doc, t: &TextRef, new: &str) {
    let base = sv(d);
    {
        let mut txn = d.transact_mut();
        let len = t.get_string(&txn).chars().count() as u32;
        t.remove_range(&mut txn, 0, len);
        t.insert(&mut txn, 0, new);
    }
    send(tx, s, frame(&whole(d), None, Some(&base), None));
}

async fn restore_groups(w: &World, n: usize) -> Vec<String> {
    let mut rows = Vec::new();
    for _ in 0..100 {
        rows = w
            .st
            .db
            .call(|c| {
                let mut st = c.prepare("SELECT group_id FROM edit_history WHERE summary = 'Offline edits restored over newer text' ORDER BY rowid")?;
                let rows = st.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .unwrap();
        if rows.len() >= n {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    rows
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sessions_replacing_restores_share_one_history_group_and_relays_are_marked() {
    let w = world();
    let tx = spawn_grouped(&w);
    let mut a = attach_session(&tx, 1, "u", "u:sessA").await;
    let mut b = attach_session(&tx, 2, "v", "v:sessB").await;
    let sa = a.next_of("sync").await.unwrap();
    let sb = b.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 21);
    let (db, tb) = client(&sb, 22);

    replace_with(&tx, &a, &da, &ta, "one");
    assert_eq!(a.next_of("restored").await.unwrap()["replaced"], true);
    // The other socket's relay is marked.
    let u = b.next_of("update").await.unwrap();
    assert_eq!(u["restore"], true);
    assert_eq!(u["replaced"], true);
    apply(&db, &u);
    assert_eq!(text(&db, &tb), "one");

    replace_with(&tx, &a, &da, &ta, "two");
    assert_eq!(a.next_of("restored").await.unwrap()["replaced"], true);
    let u = b.next_of("update").await.unwrap();
    apply(&db, &u);

    replace_with(&tx, &b, &db, &tb, "three");
    assert_eq!(b.next_of("restored").await.unwrap()["replaced"], true);

    let g = restore_groups(&w, 3).await;
    assert_eq!(g.len(), 3);
    assert_eq!(g[0], g[1], "one session, one group");
    assert_ne!(g[1], g[2], "another session, another group");
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restore_that_replaced_nothing_relays_replaced_false() {
    let w = world();
    let tx = spawn_grouped(&w);
    let mut a = attach_session(&tx, 1, "u", "u:sessA").await;
    let mut b = attach_session(&tx, 2, "v", "v:sessB").await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 21);
    let base = sv(&da);
    {
        let mut t = da.transact_mut();
        ta.remove_range(&mut t, 0, 5);
        ta.insert(&mut t, 0, "Restored");
    }
    send(&tx, &a, frame(&whole(&da), None, Some(&base), Some(&text_hash("Hello"))));
    let u = b.next_of("update").await.unwrap();
    assert_eq!(u["restore"], true);
    assert_eq!(u["replaced"], false);
    shutdown(&tx).await;
}
