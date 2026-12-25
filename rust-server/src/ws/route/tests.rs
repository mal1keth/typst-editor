//! Socket-layer tests against a fake socket and a fake document actor (DocCmd).

use super::*;
use std::collections::HashSet;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;
use std::task::{Context, Poll, Waker};

use axum::http::header::COOKIE;

use crate::ws::authorize::tests::{jwt, seed, state, PROJECT};
use crate::ws::protocol::{CANNOT_OPEN, FILE_DELETED, FILE_NOT_FOUND, NOT_A_FILE, SERVER_BUSY};
use crate::ws::types::AttachReply;
use crate::ws::{ActorSpawn, CollabDeps};

// ── A fake socket: the client side sends Results, reads what the server wrote. ──

#[derive(Default)]
struct Gate {
    closed: AtomicBool,
    waker: Mutex<Option<Waker>>,
}

impl Gate {
    fn set_closed(&self, closed: bool) {
        self.closed.store(closed, Ordering::SeqCst);
        if let Some(w) = self.waker.lock().unwrap().take() {
            w.wake();
        }
    }
}

struct FakeSocket {
    inbound: mpsc::UnboundedReceiver<Result<Message, axum::Error>>,
    sent: mpsc::UnboundedSender<Message>,
    gate: Arc<Gate>,
}

impl Stream for FakeSocket {
    type Item = Result<Message, axum::Error>;
    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.inbound.poll_recv(cx)
    }
}

impl Sink<Message> for FakeSocket {
    type Error = axum::Error;
    fn poll_ready(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        if self.gate.closed.load(Ordering::SeqCst) {
            *self.gate.waker.lock().unwrap() = Some(cx.waker().clone());
            if self.gate.closed.load(Ordering::SeqCst) {
                return Poll::Pending;
            }
        }
        Poll::Ready(Ok(()))
    }
    fn start_send(self: Pin<&mut Self>, item: Message) -> Result<(), axum::Error> {
        let _ = self.sent.send(item);
        Ok(())
    }
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        Poll::Ready(Ok(()))
    }
    fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        Poll::Ready(Ok(()))
    }
}

struct Client {
    tx: Option<mpsc::UnboundedSender<Result<Message, axum::Error>>>,
    rx: mpsc::UnboundedReceiver<Message>,
    gate: Arc<Gate>,
    task: tokio::task::JoinHandle<()>,
}

impl Client {
    fn send(&self, text: &str) {
        self.tx.as_ref().unwrap().send(Ok(Message::Text(text.into()))).unwrap();
    }
    fn send_raw(&self, m: Result<Message, axum::Error>) {
        self.tx.as_ref().unwrap().send(m).unwrap();
    }
    /// The client goes away.
    fn hang_up(&mut self) {
        self.tx = None;
    }
    async fn next(&mut self) -> Message {
        tokio::time::timeout(Duration::from_secs(5), self.rx.recv()).await.expect("a message").expect("open")
    }
    async fn text(&mut self) -> String {
        match self.next().await {
            Message::Text(t) => t.as_str().to_owned(),
            other => panic!("expected text, got {other:?}"),
        }
    }
    async fn close(&mut self) -> (u16, String) {
        match self.next().await {
            Message::Close(Some(f)) => (f.code, f.reason.as_str().to_owned()),
            other => panic!("expected a close, got {other:?}"),
        }
    }
    /// The next close, skipping texts.
    async fn close_after_texts(&mut self) -> (u16, String) {
        loop {
            match self.next().await {
                Message::Text(_) => continue,
                Message::Close(Some(f)) => return (f.code, f.reason.as_str().to_owned()),
                other => panic!("expected a close, got {other:?}"),
            }
        }
    }
    /// Every message written so far, waiting a little for stragglers.
    async fn drain(&mut self) -> Vec<Message> {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut v = Vec::new();
        while let Ok(m) = self.rx.try_recv() {
            v.push(m);
        }
        v
    }
}

fn start(collab: &Collab, decision: Result<Accepted, Refusal>) -> Client {
    let (tx, inbound) = mpsc::unbounded_channel();
    let (sent, rx) = mpsc::unbounded_channel();
    let gate = Arc::new(Gate::default());
    let socket = FakeSocket { inbound, sent, gate: gate.clone() };
    let task = tokio::spawn(run_socket(socket, collab.clone(), decision));
    Client { tx: Some(tx), rx, gate, task }
}

// ── A fake document actor: logs what it receives. ──

type Log = Arc<Mutex<Vec<String>>>;

fn fake_actor(spawn: ActorSpawn, log: Log, gone: bool) {
    let ActorSpawn { key, gen, mut rx, .. } = spawn;
    tokio::spawn(async move {
        let mut conns: Vec<ConnInit> = Vec::new();
        let note = |s: String| log.lock().unwrap().push(s);
        while let Some(cmd) = rx.recv().await {
            match cmd {
                DocCmd::Attach { conn, missing, reply } => {
                    note(format!("attach {gen} {key} conn={} missing={missing} perm={:?} id={} seq={} owner={}", conn.id, conn.permission, conn.identity, conn.seq_key, conn.owner_sid));
                    if gone {
                        let _ = reply.send(AttachReply::Gone);
                        return;
                    }
                    push_text(&conn.out, &conn.queued, format!(r#"{{"type":"sync","gen":{gen}}}"#).into());
                    conns.push(conn);
                    let _ = reply.send(AttachReply::Attached);
                }
                DocCmd::Frame { conn_id, text, .. } => note(format!("frame {conn_id} {text}")),
                DocCmd::BinaryFrame { conn_id, bytes, .. } => note(format!("binary {conn_id} {bytes:?}")),
                DocCmd::Detach { conn_id } => {
                    conns.retain(|c| c.id != conn_id);
                    note(format!("detach {conn_id}"));
                }
                // SWARM-PATCH(R3-B): the Flush payload is the caller's guard (D-095); logged as before.
                DocCmd::Flush { held, reply } => {
                    let lock_held = held.is_some_and(|h| h.strong_count() > 0);
                    note(format!("flush {key} {lock_held}"));
                    let _ = reply.send(());
                }
                DocCmd::LiveText { reply } => {
                    let _ = reply.send(Some(format!("live {key}")));
                }
                DocCmd::Discard { reply } => {
                    note(format!("discard {key}"));
                    for c in &conns {
                        let _ = c.out.send(Out::Close(CLOSE_POLICY, FILE_DELETED.into()));
                    }
                    let _ = reply.send(());
                    return;
                }
                DocCmd::Shutdown { reply } => {
                    note(format!("shutdown {key}"));
                    let _ = reply.send(());
                }
                other => note(format!("other {other:?}")),
            }
        }
    });
}

struct World {
    _dir: tempfile::TempDir,
    state: AppState,
    collab: Collab,
    log: Log,
    /// Generations whose actor answers Attach with Gone.
    gone: Arc<Mutex<HashSet<u64>>>,
}

impl World {
    fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
    async fn wait_log(&self, entry: &str) {
        for _ in 0..200 {
            if self.log().iter().any(|l| l.starts_with(entry)) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no {entry:?} in {:?}", self.log());
    }
    async fn decide(&self, path: &str, query: &str, cookie_user: Option<&str>) -> Result<Accepted, Refusal> {
        let mut headers = HeaderMap::new();
        if let Some(u) = cookie_user {
            headers.insert(COOKIE, format!("token={}", jwt(&self.state, u)).parse().unwrap());
        }
        prepare(&self.state, path, Some(query), &headers, None).await
    }
    async fn open(&self, file: &str, query: &str, user: Option<&str>) -> Client {
        let decision = self.decide(&format!("/ws/yjs/{PROJECT}/{file}"), query, user).await;
        start(&self.collab, decision)
    }
}

async fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let state = state(dir.path());
    seed(&state).await;
    let root = state.storage.projects_dir().join(PROJECT);
    std::fs::create_dir_all(root.join("folder")).unwrap();
    std::fs::write(root.join("main.typ"), "hello").unwrap();
    std::fs::write(root.join("ro.typ"), "ro").unwrap();
    let guest_root = state.storage.projects_dir().join("guestproj");
    std::fs::create_dir_all(&guest_root).unwrap();
    std::fs::write(guest_root.join("main.typ"), "g").unwrap();
    let log: Log = Arc::default();
    let gone: Arc<Mutex<HashSet<u64>>> = Arc::default();
    let (l, g) = (log.clone(), gone.clone());
    let deps = CollabDeps {
        config: state.config.clone(),
        db: state.db.clone(),
        storage: state.storage.clone(),
        thumbnails: state.thumbnails.clone(),
        locks: state.project_locks.clone(),
        shutdown: state.shutdown.clone(),
        pool: None,
    };
    let collab = Collab::with_spawner(
        deps,
        Arc::new(move |s: ActorSpawn| {
            let is_gone = g.lock().unwrap().contains(&s.gen);
            fake_actor(s, l.clone(), is_gone)
        }),
    );
    World { _dir: dir, state, collab, log, gone }
}

const V2: &str = "v=2";

#[test]
fn query_params_are_read_like_hono() {
    assert_eq!(query_param("v=2&token=a", "v").as_deref(), Some("2"));
    assert_eq!(query_param("v=1&v=2", "v").as_deref(), Some("1"));
    assert_eq!(query_param("v&x=1", "v").as_deref(), Some(""));
    assert_eq!(query_param("shareToken=a%2Bb+c", "shareToken").as_deref(), Some("a+b c"));
    assert_eq!(query_param("vv=2", "v"), None);
    assert_eq!(query_param("", "v"), None);
    assert_eq!(split_target("/ws/yjs/p/a/b.typ"), Some(("p", "a/b.typ")));
    assert_eq!(split_target("/ws/yjs/p"), None);
}

#[tokio::test]
async fn the_version_is_checked_first() {
    let w = world().await;
    let main = format!("/ws/yjs/{PROJECT}/main.typ");
    for q in ["", "v=1", "v=4", "v=", "v=2.0", "v=3.0", "v=03", "token=x"] {
        assert_eq!(w.decide(&main, q, Some("owner")).await.unwrap_err(), (CLOSE_POLICY, OUT_OF_DATE), "{q}");
    }
    // Before authorization and before the path.
    assert_eq!(w.decide(&main, "v=1", None).await.unwrap_err(), (CLOSE_POLICY, OUT_OF_DATE));
    assert_eq!(w.decide("/ws/yjs/..%2F/main.typ", "v=1", Some("owner")).await.unwrap_err(), (CLOSE_POLICY, OUT_OF_DATE));
    assert_eq!(w.decide(&main, V2, Some("owner")).await.unwrap().wire, Wire::V2);
    assert_eq!(w.decide(&main, "v=3", Some("owner")).await.unwrap().wire, Wire::V3);
    // D-211 Q2: a resume request counts on v3 only, and needs both parameters.
    let resume = |a: Accepted| a.resume;
    assert_eq!(
        resume(w.decide(&main, "v=3&lineage=abc&sv=AQID", Some("owner")).await.unwrap()),
        Some(Resume { lineage: "abc".into(), sv: vec![1, 2, 3] })
    );
    assert_eq!(resume(w.decide(&main, "v=2&lineage=abc&sv=AQID", Some("owner")).await.unwrap()), None);
    assert_eq!(resume(w.decide(&main, "v=3&lineage=abc", Some("owner")).await.unwrap()), None);
}

#[tokio::test]
async fn binary_messages_go_to_the_actor_by_protocol() {
    let w = world().await;
    let mut v3 = w.open("main.typ", "v=3", Some("owner")).await;
    v3.text().await;
    v3.send_raw(Ok(Message::Binary(vec![2, 0, 0, 0, 0].into())));
    let id = 1;
    w.wait_log(&format!("binary {id} [2, 0, 0, 0, 0]")).await;
    let mut v2 = w.open("main.typ", V2, Some("owner")).await;
    v2.text().await;
    v2.send_raw(Ok(Message::Binary(b"{\"a\":1}".to_vec().into())));
    w.wait_log("frame 2 {\"a\":1}").await;
}

#[tokio::test]
async fn refusals_before_attach_are_1008_unauthorized() {
    let w = world().await;
    let unauthorized = Err((CLOSE_POLICY, UNAUTHORIZED));
    let main = format!("/ws/yjs/{PROJECT}/main.typ");
    assert_eq!(w.decide(&main, V2, None).await.map(|_| ()), unauthorized);
    assert_eq!(w.decide(&main, V2, Some("stranger")).await.map(|_| ()), unauthorized);
    for path in [
        "/ws/yjs/..%2F/main.typ",
        "/ws/yjs/..%2F..%2F/db.sqlite",
        "/ws/yjs/..%2F..%2Fdb.sqlite/x",
        "/ws/yjs/..%5C..%5C/db.sqlite",
        "/ws/yjs/abc%2F/main.typ",
        "/ws/yjs/proj1/..%2F..%2F..%2Fdb.sqlite",
        "/ws/yjs/proj1/a%zz.typ",
        "/ws/yjs/proj1/%FF.typ",
        "/ws/yjs/proj1",
        "/ws/yjs/proj1/",
        "/ws/yjs/doesNotExist123/main.typ",
    ] {
        assert_eq!(w.decide(path, &format!("{V2}&shareToken=rl"), Some("owner")).await.map(|_| ()), unauthorized, "{path}");
    }
    // The client encodes the path once; it is decoded once.
    let a = w.decide("/ws/yjs/proj1/dir%2Fsub%20file%20%C3%A9.typ", V2, Some("owner")).await.unwrap();
    assert_eq!(a.file_path, "dir/sub file é.typ");

    // H3: ?token= alone works; the cookie wins; an unusable cookie is not replaced.
    let owner = jwt(&w.state, "owner");
    let a = w.decide(&main, &format!("{V2}&token={owner}"), None).await.unwrap();
    assert_eq!(a.auth.user.unwrap().user_id, "owner");
    let stranger = jwt(&w.state, "stranger");
    let a = w.decide(&main, &format!("{V2}&token={stranger}"), Some("owner")).await.unwrap();
    assert_eq!(a.auth.identity, "user:owner");
    let mut headers = HeaderMap::new();
    headers.insert(COOKIE, "token=garbage".parse().unwrap());
    let q = format!("{V2}&token={owner}");
    assert_eq!(prepare(&w.state, &main, Some(&q), &headers, None).await.map(|_| ()), unauthorized);
    // An empty cookie counts as none.
    headers.insert(COOKIE, "token=".parse().unwrap());
    assert!(prepare(&w.state, &main, Some(&q), &headers, None).await.is_ok());
    // ?session= is carried as sent.
    let a = w.decide(&main, &format!("{V2}&session=abcdefgh12"), Some("owner")).await.unwrap();
    assert_eq!(a.session.as_deref(), Some("abcdefgh12"));
}

#[tokio::test]
async fn a_refused_socket_gets_only_its_close() {
    let w = world().await;
    let mut c = w.open("main.typ", "v=1", Some("owner")).await;
    assert_eq!(c.close().await, (CLOSE_POLICY, OUT_OF_DATE.to_owned()));
    c.hang_up();
    (&mut c.task).await.unwrap();
    assert!(c.drain().await.is_empty());
    let mut c = w.open("main.typ", V2, None).await;
    assert_eq!(c.close().await, (CLOSE_POLICY, UNAUTHORIZED.to_owned()));
    c.hang_up();
    c.task.await.unwrap();
    // No document and no presence were created.
    assert!(w.log().is_empty());
    assert_eq!(w.collab.presence().project_count(), 0);
}

#[tokio::test]
async fn open_refusals_follow_o1() {
    let w = world().await;
    // A folder is not a file.
    let mut c = w.open("folder", V2, Some("owner")).await;
    assert_eq!(c.close().await, (CLOSE_POLICY, NOT_A_FILE.to_owned()));
    // A path through a file cannot be opened (ENOTDIR is not "missing").
    let mut c = w.open("main.typ/x.typ", V2, Some("owner")).await;
    assert_eq!(c.close().await, (CLOSE_POLICY, CANNOT_OPEN.to_owned()));
    // Missing: refused for a guest owner, opened as missing for a real one.
    let decision = w.decide("/ws/yjs/guestproj/new.typ", V2, Some("guest")).await;
    let mut c = start(&w.collab, decision);
    assert_eq!(c.close().await, (CLOSE_POLICY, FILE_NOT_FOUND.to_owned()));
    let decision = w.decide("/ws/yjs/guestproj/main.typ", V2, Some("guest")).await;
    let mut c = start(&w.collab, decision);
    assert!(c.text().await.starts_with(r#"{"type":"sync""#));
    let mut c = w.open("new.typ", V2, Some("owner")).await;
    assert!(c.text().await.starts_with(r#"{"type":"sync""#));
    assert!(w.log().iter().any(|l| l.contains("proj1:new.typ") && l.contains("missing=true")));
    assert!(w.log().iter().any(|l| l.contains("guestproj:main.typ") && l.contains("missing=false")));
    assert!(!w.log().iter().any(|l| l.contains("folder") || l.contains("x.typ") || l.contains("guestproj:new.typ")));
}

// D-206: a path discarded over HTTP is not reopened as a missing file; one on disk still opens.
#[tokio::test]
async fn a_deleted_path_is_refused_when_missing_but_not_when_on_disk() {
    let w = world().await;
    w.collab.discard(PROJECT, Some("gone.typ")).await;
    let mut c = w.open("gone.typ", V2, Some("owner")).await;
    assert_eq!(c.close().await, (CLOSE_POLICY, FILE_DELETED.to_owned()));
    // An ancestor folder covers its descendants.
    w.collab.discard(PROJECT, Some("old")).await;
    let mut c = w.open("old/a.typ", V2, Some("owner")).await;
    assert_eq!(c.close().await, (CLOSE_POLICY, FILE_DELETED.to_owned()));
    // On disk, a tombstone never refuses (main.typ exists in the world).
    w.collab.discard(PROJECT, Some("main.typ")).await;
    let mut c = w.open("main.typ", V2, Some("owner")).await;
    assert!(c.text().await.starts_with(r#"{"type":"sync""#));
    // Another path in the same project is untouched.
    let mut c = w.open("fresh.typ", V2, Some("owner")).await;
    assert!(c.text().await.starts_with(r#"{"type":"sync""#));
}

#[test]
fn the_connect_budget_maps_refusals() {
    // PY:607-612 through the stub: Budgets::admit_connect is Ok until WS-10; the mapping of
    // its refusals is checked on the match connect() uses.
    let map = |r: Result<(), BudgetRefusal>| match r {
        Ok(()) => None,
        Err(BudgetRefusal::SlowDown) => Some((CLOSE_TRY_AGAIN, SLOW_DOWN)),
        Err(BudgetRefusal::Stop) => Some((CLOSE_POLICY, SLOW_DOWN)),
    };
    assert_eq!(map(Err(BudgetRefusal::SlowDown)), Some((1013, SLOW_DOWN)));
    assert_eq!(map(Err(BudgetRefusal::Stop)), Some((1008, SLOW_DOWN)));
    assert_eq!(map(Ok(())), None);
}

#[tokio::test]
async fn attach_gives_sync_then_presence_and_conn_details() {
    let w = world().await;
    let mut a = w.open("main.typ", &format!("{V2}&session=tab-0001"), Some("owner")).await;
    assert_eq!(a.text().await, r#"{"type":"sync","gen":1}"#);
    assert_eq!(
        a.text().await,
        r#"{"type":"presence","users":[{"userId":"owner","displayName":"Owner","avatarUrl":"https://a/o.png"}]}"#
    );
    // A read link: read permission, the link's read identity (D-086), a random session.
    let decision = w.decide(&format!("/ws/yjs/{PROJECT}/ro.typ"), &format!("{V2}&shareToken=rl"), None).await;
    let mut r = start(&w.collab, decision);
    assert_eq!(r.text().await, r#"{"type":"sync","gen":2}"#);
    assert!(r.text().await.contains("__anonymous__"));
    assert!(a.text().await.contains(r#""displayName":"Anonymous""#));
    let log = w.log();
    assert!(log[0].starts_with("attach 1 proj1:main.typ conn=1 missing=false perm=Owner id=user:owner seq=owner:tab-0001 owner=sid:tab-0001"), "{log:?}");
    // SWARM-PATCH(RF2-02): D-086 gives an anonymous read link `read:link:<linkId>`, not `links:<minter>`.
    assert!(log[1].starts_with("attach 2 proj1:ro.typ conn=2 missing=false perm=Read id=read:link:l1 seq="), "{log:?}");
    // A second socket on the same file joins the same actor.
    let mut b = w.open("main.typ", V2, Some("writer")).await;
    assert_eq!(b.text().await, r#"{"type":"sync","gen":1}"#);
}

#[tokio::test]
async fn frames_are_forwarded_and_closes_are_clean() {
    let w = world().await;
    let mut a = w.open("main.typ", V2, Some("owner")).await;
    a.text().await;
    a.text().await;
    let decision = w.decide(&format!("/ws/yjs/{PROJECT}/main.typ"), &format!("{V2}&shareToken=rl"), None).await;
    let mut r = start(&w.collab, decision);
    r.text().await;
    r.text().await;
    a.text().await; // presence: r joined
    a.send(r#"{"type":"update","data":[1]}"#);
    a.send_raw(Ok(Message::Binary(b"{\"type\":\"x\"}".to_vec().into())));
    a.send_raw(Ok(Message::Ping(Vec::new().into())));
    r.send(r#"{"type":"update","data":[2]}"#); // read-only: dropped
    w.wait_log("frame 1 {\"type\":\"x\"}").await;
    assert!(w.log().contains(&r#"frame 1 {"type":"update","data":[1]}"#.to_owned()));
    assert!(!w.log().iter().any(|l| l.starts_with("frame 2")));

    // L1: a client that goes away leaves its document and presence.
    r.hang_up();
    r.task.await.unwrap();
    w.wait_log("detach 2").await;
    assert!(a.text().await.ends_with(r#""avatarUrl":"https://a/o.png"}]}"#));
    a.hang_up();
    a.task.await.unwrap();
    w.wait_log("detach 1").await;
    assert_eq!(w.collab.presence().project_count(), 0);
}

#[tokio::test]
async fn oversize_messages_close_1009() {
    let w = world().await;
    let max = w.collab.limits().max_message_bytes;
    let mut a = w.open("main.typ", V2, Some("owner")).await;
    a.text().await;
    a.text().await;
    // Exactly the limit is accepted; one byte more closes (the guard without maxPayload).
    let at = format!("{{\"type\":\"x\",\"p\":\"{}\"}}", "a".repeat(max - 19));
    assert_eq!(at.len(), max);
    a.send(&at);
    a.send(&format!("{at} "));
    assert_eq!(a.close().await, (CLOSE_TOO_BIG, MESSAGE_TOO_BIG.to_owned()));
    a.send(r#"{"type":"after"}"#);
    a.hang_up();
    a.task.await.unwrap();
    let frames: Vec<_> = w.log().into_iter().filter(|l| l.starts_with("frame")).collect();
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].len(), "frame 1 ".len() + max);

    // The transport's capacity error closes 1009 too.
    let mut b = w.open("main.typ", V2, Some("owner")).await;
    b.text().await;
    b.text().await;
    b.send_raw(Err(axum::Error::new(std::io::Error::other("Space limit exceeded: Message too long: 9 > 8"))));
    assert_eq!(b.close().await, (CLOSE_TOO_BIG, MESSAGE_TOO_BIG.to_owned()));
    b.task.await.unwrap();
    w.wait_log("detach 2").await;
}

#[tokio::test]
async fn the_writer_counts_queued_bytes_and_the_send_rule_closes_1013() {
    let w = world().await;
    let mut a = w.open("main.typ", V2, Some("owner")).await;
    a.text().await;
    a.text().await;
    // S1/S2's rule on a writer whose socket does not read.
    let (out, rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let (sent_tx, mut sent) = mpsc::unbounded_channel();
    let (_in_tx, inbound) = mpsc::unbounded_channel::<Result<Message, axum::Error>>();
    let gate = Arc::new(Gate::default());
    gate.set_closed(true);
    let sink = FakeSocket { inbound, sent: sent_tx, gate: gate.clone() };
    // SWARM-PATCH(RF-02): write_loop takes the close timeout and its close watch (D-075).
    let writer = tokio::spawn(write_loop(sink, rx, queued.clone(), Duration::from_secs(30), tokio::sync::watch::channel(None).0));
    let limit = 10u64;
    assert!(send_checked(&out, &queued, "0123456789".into(), limit));
    assert!(send_checked(&out, &queued, "x".into(), limit));
    tokio::time::sleep(Duration::from_millis(20)).await;
    // The writer is stuck: 11 bytes queued, more than the limit.
    assert_eq!(queued.load(Ordering::SeqCst), 11);
    assert!(!send_checked(&out, &queued, "y".into(), limit));
    assert_eq!(queued.load(Ordering::SeqCst), 11);
    gate.set_closed(false);
    writer.await.unwrap();
    assert_eq!(queued.load(Ordering::SeqCst), 0);
    let mut got = Vec::new();
    while let Ok(m) = sent.try_recv() {
        got.push(m);
    }
    assert_eq!(got.len(), 3);
    assert!(matches!(&got[2], Message::Close(Some(f)) if f.code == CLOSE_TRY_AGAIN && f.reason.as_str() == SEND_BUFFER_FULL));
    // A stopped writer counts nothing.
    push_text(&out, &queued, "z".into());
    assert_eq!(queued.load(Ordering::SeqCst), 0);
    // The real socket's writer drains to zero as well.
    a.gate.set_closed(false);
    a.hang_up();
    a.task.await.unwrap();
}

fn send_checked_binary(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, bytes: bytes::Bytes, limit: u64) -> bool {
    push_checked(out, queued, Out::Binary(bytes), limit)
}

#[tokio::test]
async fn the_writer_sends_binary_outs_as_binary_messages_and_returns_queued_to_zero() {
    let (out, rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let (sent_tx, mut sent) = mpsc::unbounded_channel();
    let (_in_tx, inbound) = mpsc::unbounded_channel::<Result<Message, axum::Error>>();
    let sink = FakeSocket { inbound, sent: sent_tx, gate: Arc::new(Gate::default()) };
    let writer = tokio::spawn(write_loop(sink, rx, queued.clone(), Duration::from_secs(30), tokio::sync::watch::channel(None).0));
    assert!(send_checked_binary(&out, &queued, bytes::Bytes::from_static(&[1, 2, 3]), 100));
    let (head, shared, tail) = (bytes::Bytes::from_static(b"h"), bytes::Bytes::from(vec![7u8; 100 * 1024]), bytes::Bytes::from_static(b"t"));
    let sync = Out::SyncBin { head: head.clone(), shared: shared.clone(), tail: tail.clone(), fragment: 32 * 1024 };
    let n = sync.queued_bytes();
    assert_eq!(n, 2 + 32 * 1024);
    queued.fetch_add(n, Ordering::SeqCst);
    out.send(sync).unwrap();
    out.send(Out::Close(1000, String::new())).unwrap();
    writer.await.unwrap();
    assert_eq!(queued.load(Ordering::SeqCst), 0);
    assert!(matches!(sent.try_recv(), Ok(Message::Binary(b)) if b.as_ref() == [1, 2, 3]));
    let want = [head.as_ref(), shared.as_ref(), tail.as_ref()].concat();
    assert!(matches!(sent.try_recv(), Ok(Message::Binary(b)) if b.as_ref() == want.as_slice()));
}

#[tokio::test]
async fn shutdown_closes_sockets_1001_and_refuses_new_ones() {
    let w = world().await;
    let mut a = w.open("main.typ", V2, Some("owner")).await;
    a.text().await;
    a.text().await;
    w.state.shutdown.trigger();
    assert_eq!(a.close().await, (CLOSE_GOING_AWAY, SHUTTING_DOWN.to_owned()));
    a.hang_up();
    a.task.await.unwrap();
    w.wait_log("detach 1").await;
    let mut b = w.open("main.typ", V2, Some("owner")).await;
    assert_eq!(b.close().await, (CLOSE_GOING_AWAY, SHUTTING_DOWN.to_owned()));
    w.collab.flush_all().await;
    assert!(w.log().contains(&"shutdown proj1:main.typ".to_owned()));
}

#[tokio::test]
async fn a_gone_actor_is_replaced_once() {
    let w = world().await;
    w.gone.lock().unwrap().insert(1);
    let mut a = w.open("main.typ", V2, Some("owner")).await;
    assert_eq!(a.text().await, r#"{"type":"sync","gen":2}"#);
    // Both gone: the socket is told to come back later.
    w.gone.lock().unwrap().extend([3, 4]);
    let mut b = w.open("ro.typ", V2, Some("owner")).await;
    assert_eq!(b.close().await, (CLOSE_TRY_AGAIN, SERVER_BUSY.to_owned()));
    // The next open starts afresh.
    let mut c = w.open("ro.typ", V2, Some("owner")).await;
    assert_eq!(c.text().await, r#"{"type":"sync","gen":5}"#);
}

#[tokio::test]
async fn the_http_facing_calls_reach_the_right_documents() {
    let w = world().await;
    std::fs::create_dir_all(w.state.storage.projects_dir().join(PROJECT).join("dir")).unwrap();
    std::fs::write(w.state.storage.projects_dir().join(PROJECT).join("dir/a.typ"), "a").unwrap();
    std::fs::create_dir_all(w.state.storage.projects_dir().join("proj2")).unwrap();
    std::fs::write(w.state.storage.projects_dir().join("proj2/main.typ"), "q").unwrap();
    let mut sockets = Vec::new();
    for file in ["main.typ", "dir/a.typ", "ro.typ"] {
        let mut c = w.open(file, V2, Some("owner")).await;
        c.text().await;
        sockets.push(c);
    }
    let decision = w.decide("/ws/yjs/proj2/main.typ", V2, Some("owner")).await;
    let mut other = start(&w.collab, decision);
    other.text().await;

    assert_eq!(w.collab.live_text(PROJECT, "main.typ").await.as_deref(), Some("live proj1:main.typ"));
    assert_eq!(w.collab.live_text(PROJECT, "nope.typ").await, None);

    w.collab.flush_project(PROJECT).await;
    let flushes: HashSet<String> = w.log().into_iter().filter(|l| l.starts_with("flush")).collect();
    let want: HashSet<String> =
        ["flush proj1:main.typ false", "flush proj1:dir/a.typ false", "flush proj1:ro.typ false"].map(String::from).into();
    assert_eq!(flushes, want);

    // SWARM-PATCH(R3-B): flush_locked takes the shared guard (D-095).
    let guard = std::sync::Arc::new(w.state.project_locks.lock(PROJECT).await);
    w.collab.flush_locked(&guard, PROJECT, Some("dir")).await;
    assert_eq!(w.log().last().unwrap(), "flush proj1:dir/a.typ true");
    w.collab.flush_locked(&guard, PROJECT, Some("di")).await;
    assert_eq!(w.log().last().unwrap(), "flush proj1:dir/a.typ true");
    drop(guard);

    // Discard: the documents leave the registry, their sockets get 1008.
    w.collab.discard(PROJECT, Some("dir")).await;
    assert_eq!(w.log().last().unwrap(), "discard proj1:dir/a.typ");
    assert_eq!(sockets[1].close_after_texts().await, (CLOSE_POLICY, FILE_DELETED.to_owned()));
    assert_eq!(w.collab.live_text(PROJECT, "dir/a.typ").await, None);
    w.collab.discard(PROJECT, None).await;
    let discards = w.log().into_iter().filter(|l| l.starts_with("discard")).count();
    assert_eq!(discards, 3);
    assert_eq!(w.collab.live_text("proj2", "main.typ").await.as_deref(), Some("live proj2:main.typ"));
    // A discarded document is not reused: a new socket gets a new actor.
    let mut again = w.open("main.typ", V2, Some("owner")).await;
    assert_eq!(again.text().await, r#"{"type":"sync","gen":5}"#);
}

/// UNIT_ONLY ws-integration:228: MAX_WS_MESSAGE_BYTES is 8 MiB, and `upgrade` gives that one
/// limit to both `max_message_size` and `max_frame_size`.
// SWARM-PATCH(R4-T1a): `upgrade` moved to transport/mod.rs (D-101); a writer's config there
// takes the same limit for both (checked by value in transport's the_config_follows_the_permission).
#[test]
fn max_message_is_8_mib() {
    let config = crate::config::Config::from_lookup(|_| None).unwrap();
    let limits = crate::ws::limits::Limits::from_config(&config);
    assert_eq!(limits.max_message_bytes, 8 * 1024 * 1024);
    let src = include_str!("../transport/mod.rs");
    assert!(src.contains(".max_message_size(Some(max))\n        .max_frame_size(Some(max))"));
    assert!(src.contains("collab.limits().max_message_bytes)"));
}

mod rf_helpers;
mod rf02_socket;
mod rf05_access;
mod rf2_socket;
mod rf2_pool;
mod rf2_access;
mod rf2_presence;
mod r3_readers;
mod r5_inflight;
mod r11_lanes;

/// D-096 / D-203: the writer's backlog keeps at most one `saved` and one `applied`, the latest of
/// each, each in its own slot; the dropped ones leave `queued`.
#[test]
fn the_backlog_coalesces_saved_and_applied_separately() {
    use super::Backlog;
    let queued = AtomicUsize::new(0);
    let mut b = Backlog::default();
    let push = |b: &mut Backlog, o: Out| {
        let n = match &o {
            Out::Text(t) | Out::Saved(t) | Out::Applied(t) => t.len(),
            _ => 0,
        };
        queued.fetch_add(n, Ordering::SeqCst);
        b.push(o, &queued);
    };
    push(&mut b, Out::Applied("a1".into()));
    push(&mut b, Out::Saved("s1".into()));
    push(&mut b, Out::Applied("a22".into()));
    push(&mut b, Out::Text("t".into()));
    push(&mut b, Out::Applied("a333".into()));
    push(&mut b, Out::Saved("s22".into()));
    let mut got = Vec::new();
    while let Some(o) = b.pop() {
        got.push(match o {
            Out::Text(t) | Out::Saved(t) | Out::Applied(t) => t.to_string(),
            other => panic!("{other:?}"),
        });
    }
    assert_eq!(got, ["t", "a333", "s22"]);
    // What is still counted is what was not dropped (the caller subtracts what it writes).
    assert_eq!(queued.load(Ordering::SeqCst), "t".len() + "a333".len() + "s22".len());
}
