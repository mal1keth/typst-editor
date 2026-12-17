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
                Out::Text(t) => {
                    let v: Value = serde_json::from_str(&t).unwrap();
                    if v["type"] == kind {
                        return Ok(v);
                    }
                }
            }
        }
    }
    async fn quiet(&mut self, ms: u64) -> Option<Out> {
        tokio::time::timeout(Duration::from_millis(ms), self.rx.recv()).await.ok().flatten()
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
    tx.send(DocCmd::Frame { conn_id: s.id, text }).unwrap();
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
    let tx = spawn_doc(&w, 1, 300, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 31);
    let t0 = Instant::now();
    ta.insert(&mut da.transact_mut(), 5, "1");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    tokio::time::sleep(Duration::from_millis(100)).await;
    ta.insert(&mut da.transact_mut(), 6, "2");
    send(&tx, &a, frame(&whole(&da), Some(2), None, None));
    // One timer, armed by the first change and not restarted by the second.
    let saved = a.next_of("saved").await.unwrap();
    let at = t0.elapsed();
    assert!(at >= Duration::from_millis(290) && at < Duration::from_millis(390), "{at:?}");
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
    assert!(tx.is_closed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reset_gives_every_socket_a_new_lineage() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = attach(&tx, 1, Some("u"), Permission::Write).await;
    let mut b = attach(&tx, 2, Some("v"), Permission::Write).await;
    let sa = a.next_of("sync").await.unwrap();
    b.next_of("sync").await.unwrap();
    let (da, ta) = client(&sa, 61);
    ta.insert(&mut da.transact_mut(), 5, " world");
    send(&tx, &a, frame(&whole(&da), Some(1), None, None));
    b.next_of("update").await.unwrap();
    // The root safety net: a root other than "content" (PY:920-928).
    let (dx, _) = client(&sa, 62);
    dx.get_or_insert_text("other").insert(&mut dx.transact_mut(), 0, "x");
    send(&tx, &a, frame(&whole(&dx), Some(2), None, None));
    let reset = Err((1013, proto::DOC_RESET.to_owned()));
    assert_eq!(a.next_of("never").await, reset);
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
    assert!(tx.is_closed());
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
    tx.send(DocCmd::Flush { lock_held: true, reply }).unwrap();
    tokio::time::timeout(Duration::from_secs(5), r).await.expect("flush answered").unwrap();
    assert_eq!(disk(&w).as_deref(), Some("FHello"));
    drop(guard);
    assert_eq!(a.next_of("saved").await.unwrap()["seq"], 1);
    shutdown(&tx).await;
}
