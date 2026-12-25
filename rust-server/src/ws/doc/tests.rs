//! The actor driven through `DocCmd` with yrs-built clients (WS-08b).

use std::collections::HashMap;
use std::sync::atomic::AtomicUsize;

use serde_json::Value;
use yrs::updates::encoder::Encode;

use super::*;
use crate::config::Config;
use crate::state::AppState;
use crate::ws::persist::text_hash;
use crate::ws::protocol::bytes_json;

struct Reg {
    released: Mutex<Vec<(String, u64)>>,
    resets: Mutex<HashMap<String, Instant>>,
    window: Duration,
}

impl DocRegistry for Reg {
    fn release(&self, key: &str, gen: u64) {
        self.released.lock().unwrap().push((key.to_owned(), gen));
    }
    fn claim_reset(&self, key: &str) -> bool {
        let mut r = self.resets.lock().unwrap();
        let now = Instant::now();
        if r.get(key).is_some_and(|t| now.duration_since(*t) <= self.window) {
            return false;
        }
        r.insert(key.to_owned(), now);
        true
    }
}

struct World {
    _dir: tempfile::TempDir,
    st: AppState,
    reg: Arc<Reg>,
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_string_lossy().into_owned();
    let st = AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap();
    st.db
        .call_blocking(|c| {
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'github', 'u', 'U')",
                [],
            )?;
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('v', 'github', 'v', 'V')",
                [],
            )?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES ('p', 'P', 'u')", [])?;
            Ok(())
        })
        .unwrap();
    st.storage.ensure_project_dir("p").unwrap();
    st.storage.write_file("p", "main.typ", b"Hello").unwrap();
    let reg = Arc::new(Reg { released: Mutex::default(), resets: Mutex::default(), window: Duration::from_secs(10) });
    World { _dir: dir, st, reg }
}

fn spawn_doc(w: &World, gen: u64, save_ms: u64, gc_ms: u64, limits: &str) -> mpsc::UnboundedSender<DocCmd> {
    let mut l = Limits::from_config(&w.st.config);
    l.apply_overrides(limits);
    let (tx, rx) = mpsc::unbounded_channel();
    let deps = DocDeps {
        save_debounce: Duration::from_millis(save_ms),
        gc_delay: Duration::from_millis(gc_ms),
        budgets: Budgets::new(&l),
        limits: l,
        persist: PersistDeps {
            db: w.st.db.clone(),
            storage: w.st.storage.clone(),
            locks: w.st.project_locks.clone(),
            thumbnails: w.st.thumbnails.clone(),
            shutdown: w.st.shutdown.clone(),
        },
        saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(100))),
        ledger: MemoryLedger::new(1 << 30),
        pool: None,
        handle: Handle::current(),
    };
    start("p:main.typ".into(), "p".into(), "main.typ".into(), gen, rx, deps, w.reg.clone()).unwrap();
    tx
}

struct Sock {
    id: u64,
    rx: mpsc::UnboundedReceiver<Out>,
    seen: Vec<Out>,
}

async fn attach(tx: &mpsc::UnboundedSender<DocCmd>, id: u64, user: Option<&str>, perm: Permission) -> Sock {
    attach_wire(tx, id, user, perm, crate::ws::wire::Wire::V2, None).await
}

async fn attach_wire(
    tx: &mpsc::UnboundedSender<DocCmd>,
    id: u64,
    user: Option<&str>,
    perm: Permission,
    wire: crate::ws::wire::Wire,
    resume: Option<crate::ws::wire::Resume>,
) -> Sock {
    let (out, rx) = mpsc::unbounded_channel();
    let conn = ConnInit {
        id,
        out,
        queued: Arc::new(AtomicUsize::new(0)),
        permission: perm,
        user: user.map(|u| WsUser { user_id: u.into(), display_name: u.into(), avatar_url: None }),
        identity: format!("user:{}", user.unwrap_or("x")),
        seq_key: format!("{}:session{id:04}", user.unwrap_or("anon")),
        owner_sid: format!("sid:session{id:04}"),
        revoke: Default::default(),
        wire,
        resume,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    Sock { id, rx, seen: Vec::new() }
}

impl Sock {
    async fn next(&mut self) -> Out {
        let o = tokio::time::timeout(Duration::from_secs(5), self.rx.recv()).await.expect("no message").expect("closed");
        self.seen.push(o.clone());
        o
    }
    /// The next message of `kind`, or a close.
    async fn next_of(&mut self, kind: &str) -> Result<Value, (u16, String)> {
        loop {
            match self.next().await {
                Out::Close(c, r) => return Err((c, r)),
                Out::Binary(_) => {}
                // SWARM-PATCH(C4): a v3 connect sync is `Out::SyncBin` now; shown as the v2 sync JSON
                // (header fields, `type`, `data`) so v3 tests read it like a v2 sync.
                Out::SyncBin { head, shared, .. } => {
                    let hlen = u32::from_be_bytes(head[1..5].try_into().unwrap()) as usize;
                    let mut v: Value = serde_json::from_slice(&head[5..5 + hlen]).unwrap();
                    v["type"] = "sync".into();
                    v["data"] = shared.iter().map(|b| Value::from(*b)).collect::<Vec<_>>().into();
                    if kind == "sync" {
                        return Ok(v);
                    }
                }
                // SWARM-PATCH(R3-C1): C7's ack is `Out::Saved` now (D-096), a text on the wire.
                // SWARM-PATCH(R6-S): the connect sync is `Out::Sync` (D-121.4), one text on the wire.
                o @ (Out::Text(_) | Out::Saved(_) | Out::Applied(_) | Out::Sync { .. }) => {
                    let t = match o {
                        Out::Text(t) | Out::Saved(t) | Out::Applied(t) => t.to_string(),
                        Out::Sync { head, shared, tail, .. } => format!("{head}{shared}{tail}"),
                        Out::Close(..) | Out::Binary(_) | Out::SyncBin { .. } => unreachable!(),
                    };
                    let v: Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == kind {
                        return Ok(v);
                    }
                }
            }
        }
    }
    /// The next message within `ms`, other than who is here (`peers`, D-501; pinned in cursors.rs).
    async fn quiet(&mut self, ms: u64) -> Option<Out> {
        let next = async {
            loop {
                match self.rx.recv().await {
                    Some(Out::Text(t)) if t.starts_with(r#"{"type":"peers""#) => {}
                    o => return o,
                }
            }
        };
        tokio::time::timeout(Duration::from_millis(ms), next).await.ok().flatten()
    }
}

fn data(v: &Value) -> Vec<u8> {
    v["data"].as_array().unwrap().iter().map(|n| n.as_u64().unwrap() as u8).collect()
}

/// A yrs client that synced `sync`.
fn client(sync: &Value, id: u64) -> (Doc, TextRef) {
    let (d, t) = new_doc(id);
    d.transact_mut().apply_update(Update::decode_v1(&data(sync)).unwrap()).unwrap();
    (d, t)
}

fn whole(d: &Doc) -> Vec<u8> {
    d.transact().encode_state_as_update_v1(&StateVector::default())
}

fn sv(d: &Doc) -> Vec<u8> {
    d.transact().state_vector().encode_v1()
}

fn text(d: &Doc, t: &TextRef) -> String {
    t.get_string(&d.transact())
}

fn frame(update: &[u8], seq: Option<u32>, base: Option<&[u8]>, ref_: Option<&str>) -> String {
    let mut s = format!(r#"{{"type":"update","data":{}"#, bytes_json(update));
    if let Some(n) = seq {
        s += &format!(r#","seq":{n}"#);
    }
    if let Some(b) = base {
        s += &format!(r#","base":{}"#, bytes_json(b));
    }
    if let Some(r) = ref_ {
        s += &format!(r#","ref":"{r}""#);
    }
    s + "}"
}

fn send(tx: &mpsc::UnboundedSender<DocCmd>, s: &Sock, text: String) {
    tx.send(DocCmd::Frame { conn_id: s.id, text, permit: Default::default() }).unwrap();
}

fn disk(w: &World) -> Option<String> {
    w.st.storage.read_text("p", "main.typ").unwrap()
}

async fn live_text(tx: &mpsc::UnboundedSender<DocCmd>) -> Option<String> {
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::LiveText { reply }).unwrap();
    r.await.unwrap()
}

async fn shutdown(tx: &mpsc::UnboundedSender<DocCmd>) {
    let (reply, r) = oneshot::channel();
    if tx.send(DocCmd::Shutdown { reply }).is_ok() {
        let _ = r.await;
    }
}

async fn until(mut f: impl FnMut() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("condition never held");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_writers_converge() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let sb = b.next_of("sync").await.unwrap();
    assert_eq!(sa["lineage"], sb["lineage"]);
    assert_eq!(sa["diskHash"], text_hash("Hello"));
    let (da, ta) = client(&sa, 11);
    let (db, tb) = client(&sb, 12);
    ta.insert(&mut da.transact_mut(), 0, "A");
    tb.insert(&mut db.transact_mut(), 5, "B");
    // v2 frames carry the whole state.
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    send(&tx, &b, frame(&whole(&db), Some(1), None, None));
    let ub = b.next_of("update").await.unwrap();
    db.transact_mut().apply_update(Update::decode_v1(&data(&ub)).unwrap()).unwrap();
    let ua = a.next_of("update").await.unwrap();
    da.transact_mut().apply_update(Update::decode_v1(&data(&ua)).unwrap()).unwrap();
    assert_eq!(text(&da, &ta), text(&db, &tb));
    assert_eq!(live_text(&tx).await.as_deref(), Some(text(&da, &ta).as_str()));
    assert_eq!(text(&da, &ta), "AHelloB");
    // A repeated full state relays nothing.
    send(&tx, &a, frame(&whole(&da), None, None, None));
    // D-203: b's own `applied` (seq 1) is still queued; then nothing.
    b.next_of("applied").await.unwrap();
    assert!(b.quiet(150).await.is_none());
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("AHelloB"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refused_restores_inside_the_window_close_with_1013() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    let other = {
        let (d, t) = new_doc(77);
        t.insert(&mut d.transact_mut(), 0, "x");
        sv(&d)
    };
    for _ in 0..5 {
        send(&tx, &a, frame(&[0, 0], None, Some(&other), None));
        a.next_of("sync").await.expect("a refused restore gets a sync");
    }
    send(&tx, &a, frame(&[0, 0], None, Some(&other), None));
    assert_eq!(a.next_of("sync").await, Err((1013, proto::TOO_MANY_RESTORES.to_owned())));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restores_outside_the_window_are_served() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "restore_window=200");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    let other = {
        let (d, t) = new_doc(77);
        t.insert(&mut d.transact_mut(), 0, "x");
        sv(&d)
    };
    for _ in 0..5 {
        send(&tx, &a, frame(&[0, 0], None, Some(&other), None));
        a.next_of("sync").await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
    send(&tx, &a, frame(&[0, 0], None, Some(&other), None));
    a.next_of("sync").await.expect("the window slid");
    // An undecodable base is ignored but still counted.
    send(&tx, &a, frame(&[0, 0], None, Some(&[0xff]), None));
    assert!(a.quiet(150).await.is_none());
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn based_restore_is_applied_relayed_and_labelled() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let sb = b.next_of("sync").await.unwrap();
    // With the ref of the text it last saw: an ordinary edit.
    let (da, ta) = client(&sa, 21);
    let base = sv(&da);
    {
        let mut t = da.transact_mut();
        ta.remove_range(&mut t, 0, 5);
        ta.insert(&mut t, 0, "Restored");
    }
    send(&tx, &a, frame(&whole(&da), Some(1), Some(&base), Some(&text_hash("Hello"))));
    let u = b.next_of("update").await.unwrap();
    let (db, tb) = client(&sb, 22);
    db.transact_mut().apply_update(Update::decode_v1(&data(&u)).unwrap()).unwrap();
    assert_eq!(text(&db, &tb), "Restored");
    assert_eq!(a.next_of("restored").await.unwrap()["replaced"], false);
    // Without a ref, over text it did not see: replaced.
    let base = sv(&db);
    {
        let mut t = db.transact_mut();
        tb.remove_range(&mut t, 0, 8);
        tb.insert(&mut t, 0, "Mine");
    }
    send(&tx, &b, frame(&whole(&db), Some(1), Some(&base), None));
    assert_eq!(b.next_of("restored").await.unwrap()["replaced"], true);
    assert_eq!(live_text(&tx).await.as_deref(), Some("Mine"));
    // History: the first restore (no unsaved part), then the second.
    let st = w.st.clone();
    let mut n = 0;
    for _ in 0..100 {
        n = st
            .db
            .call(|c| Ok(c.query_row("SELECT count(*) FROM edit_history_files", [], |r| r.get::<_, i64>(0))?))
            .await
            .unwrap();
        if n == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(n, 2);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn save_debounce_and_ack_order() {
    let w = world();
    let debounce = Duration::from_secs(3);
    let tx = spawn_doc(&w, 1, 3_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 31);
    let first = Instant::now();
    ta.insert(&mut da.transact_mut(), 5, "1");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(debounce / 2).await;
    ta.insert(&mut da.transact_mut(), 6, "2");
    let second = Instant::now();
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    // One timer, armed by the first change and not restarted by the second (that save would come
    // `debounce` after it). Half the debounce is left on each side for a busy machine.
    let saved = a.next_of("saved").await.unwrap();
    assert!(first.elapsed() >= debounce && second.elapsed() < debounce, "{:?}, {:?}", first.elapsed(), second.elapsed());
    assert_eq!(saved["seq"], 2);
    assert_eq!(saved["lineage"], sa["lineage"]);
    assert_eq!(saved["diskHash"], text_hash("Hello12"));
    assert_eq!(disk(&w).as_deref(), Some("Hello12"));
    // A frame that changes nothing while clean is acknowledged at once (C7).
    send(&tx, &a, frame(&whole(&da), Some(3), None, None));
    let saved = a.next_of("saved").await.unwrap();
    assert_eq!(saved["seq"], 3);
    assert_eq!(live_text(&tx).await, None);
    // A later sync carries the session's saved seq.
    let mut b = attach(&tx, 1, Some("u"), Permission::Write).await;
    assert_eq!(b.next_of("sync").await.unwrap()["savedSeq"], 3);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unload_after_the_gc_delay_saves_and_releases() {
    let w = world();
    let tx = spawn_doc(&w, 7, 60_000, 150, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 41);
    ta.insert(&mut da.transact_mut(), 0, "G");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    until(|| disk(&w).as_deref() == Some("Hello") && !tx.is_closed()).await;
    // A new socket within the delay keeps the document.
    tx.send(DocCmd::Detach { conn_id: 1 }).unwrap();
    let mut b = attach(&tx, 2, Some("u"), Permission::Write).await;
    assert_eq!(b.next_of("sync").await.unwrap()["lineage"], sa["lineage"]);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(w.reg.released.lock().unwrap().is_empty());
    tx.send(DocCmd::Detach { conn_id: 2 }).unwrap();
    until(|| tx.is_closed()).await;
    assert_eq!(disk(&w).as_deref(), Some("GHello"));
    assert_eq!(*w.reg.released.lock().unwrap(), vec![("p:main.typ".to_owned(), 7)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_flushes_and_closes_1001() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 51);
    ta.insert(&mut da.transact_mut(), 5, "!");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("Hello!"));
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("Hello!"));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    assert_eq!(a.next_of("saved").await, Err((1001, proto::SHUTTING_DOWN.to_owned())));
    // The actor drops its receiver just after the close it sends (CI flake): wait, as the test above does.
    until(|| tx.is_closed()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reset_gives_every_socket_a_new_lineage() {
    let w = world();
    // At most one new struct per frame: a frame of two text inserts is too costly (§3.5).
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "max_new_structs=1");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 61);
    ta.insert(&mut da.transact_mut(), 5, " world");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    b.next_of("update").await.unwrap();
    // A frame that changes only the text but is refused as too costly: the first refusal in the
    // reset window resets the document (§3.5, PY:540-552).
    {
        let mut txn = da.transact_mut();
        ta.insert(&mut txn, 0, "x");
        ta.insert(&mut txn, 12, "y");
    }
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    let reset = Err((1013, proto::DOC_RESET.to_owned()));
    // D-133: the sender of the resetting frame gets its own reason.
    assert_eq!(a.next_of("never").await, Err((1013, proto::TOO_COSTLY_RESET.to_owned())));
    assert_eq!(b.next_of("never").await, reset);
    until(|| tx.is_closed()).await;
    assert_eq!(disk(&w).as_deref(), Some("Hello world"));
    assert_eq!(*w.reg.released.lock().unwrap(), vec![("p:main.typ".to_owned(), 1)]);
    let tx2 = spawn_doc(&w, 2, 60_000, 60_000, "");
    let mut a2 = attach(&tx2, 3, Some("u"), Permission::Write).await;
    let mut b2 = attach(&tx2, 4, Some("v"), Permission::Write).await;
    let s2a = a2.next_of("sync").await.unwrap();
    assert_eq!(s2a["lineage"], b2.next_of("sync").await.unwrap()["lineage"]);
    assert_ne!(s2a["lineage"], sa["lineage"]);
    let (d2, t2) = client(&s2a, 63);
    assert_eq!(text(&d2, &t2), "Hello world");
    shutdown(&tx2).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn incomplete_and_malformed_updates_close_1008() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("u"), Permission::Write).await;
    let mut r = attach(&tx, 3, None, Permission::Read).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    assert_eq!(r.next_of("sync").await.unwrap()["readOnly"], true);
    let (da, ta) = client(&sa, 71);
    ta.insert(&mut da.transact_mut(), 0, "a");
    let first = sv(&da);
    ta.insert(&mut da.transact_mut(), 1, "b");
    let gap = da.transact().encode_state_as_update_v1(&StateVector::decode_v1(&first).unwrap());
    // A read-only socket's frames are dropped.
    send(&tx, &r, frame(&gap, Some(1), None, None));
    assert!(r.quiet(100).await.is_none());
    send(&tx, &a, frame(&gap, Some(1), None, None));
    assert_eq!(a.next_of("saved").await, Err((1008, proto::INCOMPLETE.to_owned())));
    // Its later frames are dropped.
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    assert!(b.quiet(100).await.is_none());
    send(&tx, &b, frame(&[1, 2, 3], Some(1), None, None));
    assert_eq!(b.next_of("saved").await, Err((1008, proto::MALFORMED.to_owned())));
    assert_eq!(live_text(&tx).await, None);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn discard_saves_nothing_and_closes_1008() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 81);
    ta.insert(&mut da.transact_mut(), 0, "D");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    until(|| true).await;
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Discard { reply }).unwrap();
    r.await.unwrap();
    assert_eq!(a.next_of("never").await, Err((1008, proto::FILE_DELETED.to_owned())));
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    // The actor drops its receiver just after the close it sends: wait for it rather than race it.
    until(|| tx.is_closed()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_after_the_project_was_deleted_brings_nothing_back() {
    let w = world();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 82);
    w.st.db.call_blocking(|c| Ok(c.execute("DELETE FROM projects WHERE id = 'p'", [])?)).unwrap();
    w.st.storage.delete_project_dir("p").unwrap();
    ta.insert(&mut da.transact_mut(), 0, "D");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(a.next_of("saved").await, Err((1008, proto::FILE_DELETED.to_owned())));
    until(|| tx.is_closed()).await;
    assert!(!w.st.storage.project_dir("p").unwrap().exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_flush_under_the_callers_guard_writes_without_waiting() {
    let w = world();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    // The caller holds the guard: the debounced save waits for it and is cancelled by the flush.
    let guard = w.st.project_locks.lock("p").await;
    let (da, ta) = client(&sa, 91);
    ta.insert(&mut da.transact_mut(), 0, "F");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(150)).await;
    let (reply, r) = oneshot::channel();
    // SWARM-PATCH(R3-B): the Flush payload is the caller's guard (D-095).
    let guard = Arc::new(guard);
    tx.send(DocCmd::Flush { held: Some(Arc::downgrade(&guard)), reply }).unwrap();
    tokio::time::timeout(Duration::from_secs(5), r).await.expect("flush answered").unwrap();
    assert_eq!(disk(&w).as_deref(), Some("FHello"));
    drop(guard);
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    shutdown(&tx).await;
}

// ── UNIT_ONLY rows (tests/parity/UNIT_ONLY.md, WS-08c) ─────────────

/// Every WARN and ERROR event of the process, one formatted record each, so tests can check the
/// log lines of actor threads and runtime workers alike (a thread-local subscriber sees neither).
mod logs {
    use std::sync::{Mutex, OnceLock};

    static RECORDS: Mutex<Vec<String>> = Mutex::new(Vec::new());

    struct Sink;

    impl std::io::Write for Sink {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            RECORDS.lock().unwrap_or_else(|e| e.into_inner()).push(String::from_utf8_lossy(b).into_owned());
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    pub fn install() {
        static ONCE: OnceLock<()> = OnceLock::new();
        ONCE.get_or_init(|| {
            let sub = tracing_subscriber::fmt()
                .with_writer(|| Sink)
                .with_ansi(false)
                .with_max_level(tracing::Level::WARN)
                .finish();
            let _ = tracing::subscriber::set_global_default(sub);
        });
    }

    /// The records that contain `marker` (a project id unique to one test).
    pub fn with(marker: &str) -> Vec<String> {
        RECORDS.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|r| r.contains(marker)).cloned().collect()
    }
}

/// A world with a real user `u` and a guest `g`; `project` is owned by one of them and holds `files`.
fn world_at(project: &str, guest_owner: bool, files: &[(&str, &[u8])]) -> World {
    logs::install();
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_string_lossy().into_owned();
    let st = AppState::new(Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap()).unwrap();
    let (p, owner) = (project.to_owned(), if guest_owner { "g" } else { "u" });
    st.db
        .call_blocking(move |c| {
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('u', 'github', 'u', 'U')",
                [],
            )?;
            c.execute(
                "INSERT INTO users (id, auth_provider, auth_provider_id, display_name) VALUES ('g', 'guest', 'g', 'G')",
                [],
            )?;
            c.execute("INSERT INTO projects (id, name, owner_id) VALUES (?1, 'P', ?2)", [p.as_str(), owner])?;
            Ok(())
        })
        .unwrap();
    st.storage.ensure_project_dir(project).unwrap();
    for (f, content) in files {
        st.storage.write_file(project, f, content).unwrap();
    }
    let reg = Arc::new(Reg { released: Mutex::default(), resets: Mutex::default(), window: Duration::from_secs(10) });
    World { _dir: dir, st, reg }
}

fn spawn_at(w: &World, project: &str, file: &str, save_ms: u64) -> mpsc::UnboundedSender<DocCmd> {
    let l = Limits::from_config(&w.st.config);
    let (tx, rx) = mpsc::unbounded_channel();
    let deps = DocDeps {
        save_debounce: Duration::from_millis(save_ms),
        gc_delay: Duration::from_secs(60),
        budgets: Budgets::new(&l),
        limits: l,
        persist: PersistDeps {
            db: w.st.db.clone(),
            storage: w.st.storage.clone(),
            locks: w.st.project_locks.clone(),
            thumbnails: w.st.thumbnails.clone(),
            shutdown: w.st.shutdown.clone(),
        },
        saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(100))),
        ledger: MemoryLedger::new(1 << 30),
        pool: None,
        handle: Handle::current(),
    };
    start(doc_key(project, file), project.into(), file.into(), 1, rx, deps, w.reg.clone()).unwrap();
    tx
}

/// Makes every owner lookup fail (`users` disappears) or work again.
fn break_owner_lookups(w: &World, broken: bool) {
    let sql = if broken { "ALTER TABLE users RENAME TO users_off" } else { "ALTER TABLE users_off RENAME TO users" };
    w.st.db.call_blocking(move |c| c.execute_batch(sql).map_err(Into::into)).unwrap();
}

fn disk_at(w: &World, project: &str, file: &str) -> Option<String> {
    w.st.storage.read_text(project, file).unwrap()
}

/// More than the guest project cap on its own: any save of the project is over it.
fn filler() -> Vec<u8> {
    vec![b'x'; crate::guests::GUEST_MAX_PROJECT_BYTES as usize]
}

/// UNIT_ONLY ws-review:563 (Node's throw in a save): a failing step after the write is logged on
/// one line naming the path and project, nothing hangs, and the next edit is saved.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn panic_in_save_is_logged_once_and_next_edit_saves() {
    let w = world_at("pthrow", false, &[("main.typ", b"Hello")]);
    let tx = spawn_at(&w, "pthrow", "main.typ", 100);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 41);
    super::save::tests_hook::fail_after_write("pthrow");
    ta.insert(&mut da.transact_mut(), 0, "A");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    until(|| !logs::with("pthrow").is_empty()).await;
    assert_eq!(disk_at(&w, "pthrow", "main.typ").as_deref(), Some("AHello"));
    let lines = logs::with("pthrow");
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("\"main.typ\""), "{}", lines[0]);
    assert!(!lines[0].trim_end().contains('\n'), "{}", lines[0]);

    ta.insert(&mut da.transact_mut(), 0, "B");
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 2);
    assert_eq!(disk_at(&w, "pthrow", "main.typ").as_deref(), Some("BAHello"));
    assert_eq!(logs::with("pthrow").len(), 1);
    shutdown(&tx).await;
}

/// UNIT_ONLY ws-guest-limit:403: a failed owner lookup at open counts as a guest owner; the
/// client is synced, and an oversized save re-checks the owner, finds a real user and writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_lookup_failure_at_open_assumes_guest() {
    let w = world_at("popen", false, &[("main.typ", b"Hello"), ("filler.bin", &filler())]);
    break_owner_lookups(&w, true);
    let tx = spawn_at(&w, "popen", "main.typ", 100);
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    break_owner_lookups(&w, false);
    let (da, ta) = client(&sa, 42);
    assert_eq!(text(&da, &ta), "Hello");
    assert_eq!(logs::with("popen").len(), 1);

    ta.insert(&mut da.transact_mut(), 0, "y");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    assert_eq!(disk_at(&w, "popen", "main.typ").as_deref(), Some("yHello"));
    assert_eq!(logs::with("popen").len(), 1);
    shutdown(&tx).await;
}

/// UNIT_ONLY ws-guest-limit:426: a failed owner re-check at an oversized save skips that save
/// without closing (still dirty); the next save writes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_lookup_failure_at_save_skips_and_stays_dirty() {
    let w = world_at("psave", true, &[("main.typ", b"Hello"), ("filler.bin", &filler())]);
    let tx = spawn_at(&w, "psave", "main.typ", 100);
    let mut a = attach(&tx, 1, Some("g"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    // Claimed while open, so the oversized save must re-check the owner.
    w.st.db.call_blocking(|c| c.execute("UPDATE projects SET owner_id = 'u' WHERE id = 'psave'", []).map_err(Into::into)).unwrap();
    break_owner_lookups(&w, true);
    let (da, ta) = client(&sa, 43);
    ta.insert(&mut da.transact_mut(), 0, "y");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    until(|| !logs::with("psave").is_empty()).await;
    assert_eq!(logs::with("psave").len(), 1);
    assert_eq!(disk_at(&w, "psave", "main.typ").as_deref(), Some("Hello"));
    // D-203: the update is acknowledged as applied, not saved.
    assert_eq!(a.next_of("applied").await.unwrap()["seq"], 1);
    assert!(a.quiet(300).await.is_none(), "no close, no saved");
    assert_eq!(live_text(&tx).await.as_deref(), Some("yHello"));

    break_owner_lookups(&w, false);
    ta.insert(&mut da.transact_mut(), 0, "z");
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 2);
    assert_eq!(disk_at(&w, "psave", "main.typ").as_deref(), Some("zyHello"));
    assert_eq!(logs::with("psave").len(), 1);
    shutdown(&tx).await;
}

/// UNIT_ONLY ws-guest-limit "a newline in a path cannot forge a second log line": a path through
/// a file is refused 1008 "File cannot be opened" (O1), and its one log line quotes the path.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_error_log_line_escapes_newlines() {
    let w = world_at("pnewline", false, &[("main.typ", b"Hello")]);
    let (out, _rx) = mpsc::unbounded_channel();
    let conn = ConnInit {
        id: 1,
        out,
        queued: Arc::new(AtomicUsize::new(0)),
        permission: Permission::Owner,
        user: None,
        identity: "user:u".into(),
        seq_key: "u:session0001".into(),
        owner_sid: "session0001".into(),
        revoke: Default::default(),
        wire: crate::ws::wire::Wire::V2,
        resume: None,
    };
    let refused = w.st.collab.open("pnewline", "main.typ/x\nYjs: forged line", conn).await;
    assert_eq!(refused.err(), Some((proto::CLOSE_POLICY, proto::CANNOT_OPEN)));
    let lines = logs::with("pnewline");
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains(r#""main.typ/x\nYjs: forged line""#), "{}", lines[0]);
    assert!(!lines[0].trim_end().contains('\n'), "{}", lines[0]);
}

/// UNIT_ONLY ws-guest-limit's log lines: one warn naming the project for an over-cap save (1009);
/// one error line with the quoted path and the error code, never the text, for a failed write (1011).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refusal_and_failure_log_lines() {
    // Over the guest cap.
    let w = world_at("pcap", true, &[("main.typ", b"Hello"), ("filler.bin", &filler())]);
    let tx = spawn_at(&w, "pcap", "main.typ", 100);
    let mut a = attach(&tx, 1, Some("g"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 44);
    ta.insert(&mut da.transact_mut(), 0, "draft-cap-text ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(a.next_of("saved").await, Err((proto::CLOSE_TOO_BIG, proto::DOC_TOO_LARGE.to_owned())));
    let lines = logs::with("pcap");
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("WARN"), "{}", lines[0]);
    assert!(!lines[0].contains("draft-cap-text"), "{}", lines[0]);
    shutdown(&tx).await;

    // The file became a folder (EISDIR), and a parent folder became a file.
    for (project, file, spoil) in [("peisdir", "main.typ", "main.typ"), ("pparent", "d/a.typ", "d")] {
        let w = world_at(project, false, &[(file, b"Hello")]);
        let tx = spawn_at(&w, project, file, 100);
        let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
        let sa = a.next_of("sync").await.unwrap();
        let root = w.st.storage.projects_dir().join(project);
        std::fs::remove_dir_all(root.join("d")).ok();
        std::fs::remove_file(root.join(spoil)).ok();
        if spoil == "d" {
            std::fs::write(root.join("d"), b"not a folder").unwrap();
        } else {
            std::fs::create_dir(root.join(spoil)).unwrap();
        }
        let (da, ta) = client(&sa, 45);
        ta.insert(&mut da.transact_mut(), 0, "draft-write-text ");
        send(&tx, &a, frame(&whole(&da), Some(1), None, None));
        assert_eq!(a.next_of("saved").await, Err((proto::CLOSE_INTERNAL, proto::SAVE_FAILED.to_owned())));
        let lines = logs::with(project);
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("ERROR"), "{}", lines[0]);
        assert!(lines[0].contains(&format!("{file:?}")), "{}", lines[0]);
        assert!(lines[0].contains("(E"), "{}", lines[0]);
        assert!(!lines[0].contains("draft-write-text"), "{}", lines[0]);
        if spoil == "main.typ" {
            assert!(lines[0].contains("EISDIR"), "{}", lines[0]);
        }
        shutdown(&tx).await;
    }
}

mod rf_helpers;
// SWARM-PATCH(R6-S): registers the leaf's new test module (D-121.4's shared sync).
mod r6_sync;
mod rf01_frames;
mod rf03_actor;
mod rf04_refusals;
mod rf2_actor;
mod rf2_recovery;
// SWARM-PATCH(QF2): registers the leaf's new test module.
mod qf2_quota;
// SWARM-PATCH(WF1): registers the leaf's new test module.
mod wf1_recovery;
mod rf2_budget;
// SWARM-PATCH(R3-B): registers the leaf's new test module.
mod r3_save;
// R3-C1: X1 (D-096) and D-108.1.
mod r3_frames;
// SWARM-PATCH(R4-H1): registers the leaf's new test module.
mod r4_h1;

// ── Outside writes (D-300) ──

async fn reload(tx: &mpsc::UnboundedSender<DocCmd>) {
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Reload { reply }).unwrap();
    tokio::time::timeout(Duration::from_secs(5), r).await.expect("reload answered").unwrap();
}

fn apply(d: &Doc, v: &Value) {
    d.transact_mut().apply_update(Update::decode_v1(&data(v)).unwrap()).unwrap();
}

/// The next `saved` whose seq is `seq` (earlier acks are skipped).
async fn saved_seq(s: &mut Sock, seq: u32) -> Value {
    loop {
        let v = s.next_of("saved").await.unwrap();
        if v["seq"] == seq {
            return v;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_sends_the_disk_text_to_every_socket_and_leaves_the_document_clean() {
    let w = world();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 31);
    let (db, tb) = client(&b.next_of("sync").await.unwrap(), 32);
    ta.insert(&mut da.transact_mut(), 0, "A");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    apply(&db, &b.next_of("update").await.unwrap());
    saved_seq(&mut a, 1).await;
    assert_eq!(disk(&w).as_deref(), Some("AHello"));
    let new = "A brand 😀 new text";
    w.st.storage.write_file("p", "main.typ", new.as_bytes()).unwrap();
    reload(&tx).await;
    apply(&da, &a.next_of("update").await.unwrap());
    apply(&db, &b.next_of("update").await.unwrap());
    assert_eq!(text(&da, &ta), new);
    assert_eq!(text(&db, &tb), new);
    assert_eq!(a.next_of("saved").await.unwrap()["diskHash"], text_hash(new));
    assert_eq!(b.next_of("saved").await.unwrap()["diskHash"], text_hash(new));
    assert_eq!(live_text(&tx).await, None);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(disk(&w).as_deref(), Some(new));
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some(new));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_drops_the_dirty_text_so_a_flush_writes_nothing_stale() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 33);
    ta.insert(&mut da.transact_mut(), 0, "DIRTY ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("DIRTY Hello"));
    w.st.storage.write_file("p", "main.typ", b"outside").unwrap();
    reload(&tx).await;
    apply(&da, &a.next_of("update").await.unwrap());
    assert_eq!(text(&da, &ta), "outside");
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Flush { held: None, reply }).unwrap();
    tokio::time::timeout(Duration::from_secs(5), r).await.expect("flush answered").unwrap();
    assert_eq!(disk(&w).as_deref(), Some("outside"));
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("outside"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_of_a_crlf_file_serves_lf_and_saves_crlf() {
    let w = world();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 34);
    w.st.storage.write_file("p", "main.typ", b"a\r\nb\r\n").unwrap();
    reload(&tx).await;
    apply(&da, &a.next_of("update").await.unwrap());
    assert_eq!(text(&da, &ta), "a\nb\n");
    ta.insert(&mut da.transact_mut(), 0, "X");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    saved_seq(&mut a, 1).await;
    assert_eq!(disk(&w).as_deref(), Some("Xa\r\nb\r\n"));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_of_a_deleted_file_discards_an_edited_document() {
    let w = world();
    let tx = spawn_doc(&w, 4, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 35);
    ta.insert(&mut da.transact_mut(), 0, "E");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("EHello"));
    w.st.storage.delete("p", "main.typ").unwrap();
    reload(&tx).await;
    assert_eq!(a.next_of("never").await, Err((1008, proto::FILE_DELETED.to_owned())));
    assert_eq!(*w.reg.released.lock().unwrap(), vec![("p:main.typ".to_owned(), 4)]);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(disk(&w), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_of_a_still_missing_path_changes_nothing() {
    let w = world();
    w.st.storage.delete("p", "main.typ").unwrap();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    reload(&tx).await;
    assert!(a.quiet(150).await.is_none(), "no message, no close");
    assert!(w.reg.released.lock().unwrap().is_empty());
    assert_eq!(disk(&w), None);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_cancels_a_save_waiting_for_the_guard() {
    let w = world();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 36);
    // The caller holds the guard: the debounced save starts and waits for it.
    let guard = w.st.project_locks.lock("p").await;
    ta.insert(&mut da.transact_mut(), 0, "STALE ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(150)).await;
    w.st.storage.write_file("p", "main.typ", b"fresh").unwrap();
    reload(&tx).await;
    drop(guard);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(disk(&w).as_deref(), Some("fresh"));
    apply(&da, &a.next_of("update").await.unwrap());
    assert_eq!(text(&da, &ta), "fresh");
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("fresh"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_keeps_the_replaced_unsaved_text_in_history() {
    // D-315.3: a dirty document, the disk rewritten, then Reload.
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 37);
    ta.insert(&mut da.transact_mut(), 0, "MINE ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("MINE Hello"));
    w.st.storage.write_file("p", "main.typ", b"outside").unwrap();
    reload(&tx).await;
    assert_eq!(live_text(&tx).await, None, "the document is clean");
    let mut rows: Vec<(Option<String>, String)> = Vec::new();
    for _ in 0..100 {
        rows = w
            .st
            .db
            .call(|c| {
                let mut s = c.prepare(
                    "SELECT h.user_id, f.unified_diff FROM edit_history h JOIN edit_history_files f ON f.history_id = h.id",
                )?;
                let r = s.query_map([], |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default())))?;
                Ok(r.collect::<Result<Vec<_>, _>>()?)
            })
            .await
            .unwrap();
        if !rows.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0.as_deref(), Some("u"));
    assert!(rows[0].1.contains("MINE"), "diff holds the client's edit: {}", rows[0].1);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(disk(&w).as_deref(), Some("outside"));
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("outside"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_of_a_path_that_became_a_directory_discards_the_document() {
    // D-315.2: read_text fails (not a file): discard like a missing file.
    let w = world();
    let tx = spawn_doc(&w, 5, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 38);
    ta.insert(&mut da.transact_mut(), 0, "E");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("EHello"));
    w.st.storage.delete("p", "main.typ").unwrap();
    w.st.storage.create_dir("p", "main.typ").unwrap();
    reload(&tx).await;
    assert_eq!(a.next_of("never").await, Err((1008, proto::FILE_DELETED.to_owned())));
    assert_eq!(*w.reg.released.lock().unwrap(), vec![("p:main.typ".to_owned(), 5)]);
}

// ── Failed outside writes (D-319) ──

/// Rewrite under `guard`, answered once the text is on disk.
async fn rewrite(tx: &mpsc::UnboundedSender<DocCmd>, guard: &Arc<tokio::sync::OwnedMutexGuard<()>>) {
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Rewrite { held: Arc::downgrade(guard), reply }).unwrap();
    tokio::time::timeout(Duration::from_secs(5), r).await.expect("rewrite answered").unwrap();
}

/// Reads what the socket was sent until it is quiet; panics on a close.
async fn assert_open(s: &mut Sock) {
    while let Some(o) = s.quiet(150).await {
        if let Out::Close(c, r) = o {
            panic!("socket closed {c} {r}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rewrite_writes_a_clean_documents_text_back_under_the_held_guard() {
    let w = world();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 41);
    ta.insert(&mut da.transact_mut(), 0, "A");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    saved_seq(&mut a, 1).await;
    assert_eq!(live_text(&tx).await, None, "clean and synced");
    // A failed import removed the file.
    w.st.storage.delete("p", "main.typ").unwrap();
    let guard = Arc::new(w.st.project_locks.lock("p").await);
    rewrite(&tx, &guard).await;
    assert_eq!(disk(&w).as_deref(), Some("AHello"), "on disk when the reply arrives");
    assert_open(&mut a).await;
    assert!(w.reg.released.lock().unwrap().is_empty());
    assert_eq!(Arc::strong_count(&guard), 1, "the test still holds the guard alone");
    assert!(
        tokio::time::timeout(Duration::from_millis(50), w.st.project_locks.lock("p")).await.is_err(),
        "the guard is still held"
    );
    drop(guard);
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("AHello"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rewrite_of_an_unedited_missing_path_writes_nothing() {
    let w = world();
    w.st.storage.delete("p", "main.typ").unwrap();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    a.next_of("sync").await.unwrap();
    let guard = Arc::new(w.st.project_locks.lock("p").await);
    rewrite(&tx, &guard).await;
    assert!(a.quiet(150).await.is_none(), "no message, no close");
    assert_eq!(disk(&w), None);
    drop(guard);
    shutdown(&tx).await;
    assert_eq!(disk(&w), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rewrite_of_a_dirty_document_writes_its_live_text() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let (da, ta) = client(&a.next_of("sync").await.unwrap(), 42);
    ta.insert(&mut da.transact_mut(), 0, "UNSAVED ");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    assert_eq!(live_text(&tx).await.as_deref(), Some("UNSAVED Hello"));
    // A failed import half-rewrote the file.
    w.st.storage.write_file("p", "main.typ", b"half pulled").unwrap();
    let guard = Arc::new(w.st.project_locks.lock("p").await);
    rewrite(&tx, &guard).await;
    assert_eq!(disk(&w).as_deref(), Some("UNSAVED Hello"));
    assert_open(&mut a).await;
    assert_eq!(Arc::strong_count(&guard), 1);
    drop(guard);
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("UNSAVED Hello"));
}
mod r5_recovery;
mod r6_saves;
mod r7_restores;
mod r9_v3_in;
mod r10_v3_out;
mod r11_scan_meter;
mod r12_fair;
mod cursors;
