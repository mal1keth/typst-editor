//! RF-02: socket layer

use super::rf_helpers::*;
use super::*;
use crate::ws::protocol::{CLOSE_INTERNAL, SERVER_ERROR};
use crate::ws::types::ConnInit;
use yrs::{Text, Transact};

/// Adopts `review_dot_segment_alias_forks_the_file` (I2, D-073): "%2E/main.typ" is the same
/// document as "main.typ": one lineage, relays both ways, one discard closes both, and the
/// deleted file stays deleted.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_dot_segment_alias_is_the_same_document() {
    let w = real(100).await;
    let mut a = w.open("main.typ", "sessionAAAA2").await;
    let mut b = w.open("%2E/main.typ", "sessionBBBB2").await;
    let sa = next_json(&mut a, "sync").await.unwrap();
    let sb = next_json(&mut b, "sync").await.unwrap();
    assert_eq!(sa["lineage"], sb["lineage"], "an alias is the same document");
    let (da, ta) = ydoc(&sa, 21);
    let (db, tb) = ydoc(&sb, 22);
    ta.insert(&mut da.transact_mut(), 5, "Y");
    a.send(&upd(&da, 1));
    next_json(&mut a, "saved").await.unwrap();
    next_json(&mut b, "update").await.expect("the alias gets A's edit");
    tb.insert(&mut db.transact_mut(), 0, "X");
    b.send(&upd(&db, 1));
    next_json(&mut b, "saved").await.unwrap();
    next_json(&mut a, "update").await.expect("A gets the alias's edit");
    for _ in 0..300 {
        if w.disk().as_deref() == Some("XhelloY") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(w.disk().as_deref(), Some("XhelloY"), "one document saved both edits");
    // Deleting main.typ drops the one document: both sockets are closed.
    w.collab.discard(PROJECT, Some("main.typ")).await;
    std::fs::remove_file(w.state.storage.projects_dir().join(PROJECT).join("main.typ")).unwrap();
    assert_eq!(next_json(&mut a, "never").await, Err((CLOSE_POLICY, FILE_DELETED.to_owned())));
    assert_eq!(next_json(&mut b, "never").await, Err((CLOSE_POLICY, FILE_DELETED.to_owned())));
    tb.insert(&mut db.transact_mut(), 0, "W");
    let _ = b.tx.as_ref().unwrap().send(Ok(Message::Text(upd(&db, 2).into())));
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(w.disk(), None, "the file stays deleted");

    // prepare maps aliases to one canonical path; ".." is still refused.
    let mut headers = HeaderMap::new();
    headers.insert(COOKIE, format!("token={}", jwt(&w.state, "owner")).parse().unwrap());
    for (raw, want) in [("%2E/main.typ", "main.typ"), ("main.typ/", "main.typ"), ("a//b.typ", "a/b.typ"), ("./a/./b.typ", "a/b.typ")] {
        let d = prepare(&w.state, &format!("/ws/yjs/{PROJECT}/{raw}"), Some("v=2"), &headers, None).await.unwrap();
        assert_eq!(d.file_path, want, "{raw}");
    }
    for raw in ["a/../b", "a/..%2Fb", "%2E%2E/main.typ"] {
        let d = prepare(&w.state, &format!("/ws/yjs/{PROJECT}/{raw}"), Some("v=2"), &headers, None).await;
        assert_eq!(d.map(|_| ()), Err((CLOSE_POLICY, UNAUTHORIZED)), "{raw}");
    }
}

/// Adopts `review_server_close_is_not_enforced` (I4, D-075): a client that never answers the
/// server's close is dropped `close_timeout` after it, even while it keeps sending.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_server_close_is_enforced() {
    let w = real_with(60_000, "close_timeout=500").await;
    let mut a = w.open("main.typ", "sessionAAAA3").await;
    next_json(&mut a, "sync").await.unwrap();
    a.send(r#"{"type":"update","data":["x"]}"#);
    let c = next_json(&mut a, "never").await;
    assert!(c.is_err(), "the server closed: {c:?}");
    let t0 = std::time::Instant::now();
    let mut done = false;
    for _ in 0..30 {
        let _ = a.tx.as_ref().unwrap().send(Ok(Message::Text(r#"{"type":"update","data":[1,2,3]}"#.into())));
        tokio::time::sleep(Duration::from_millis(100)).await;
        if a.task.is_finished() {
            done = true;
            break;
        }
    }
    assert!(done, "the socket task is still running 3 s after the server's close");
    assert!(t0.elapsed() < Duration::from_millis(2500), "{:?}", t0.elapsed());
}

// ── A fake actor that holds every frame's permits until told to release them. ──

const DIE: &str = r#"{"type":"__rf02_die__"}"#;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    Hold,
    Refuse,
}

#[derive(Default)]
pub(super) struct Seen {
    held: Mutex<Vec<FramePermit>>,
    frames: AtomicUsize,
    attaches: AtomicUsize,
}

pub(super) struct Fake {
    _dir: tempfile::TempDir,
    pub(super) state: AppState,
    pub(super) collab: Collab,
    pub(super) seen: Arc<Seen>,
}

/// Attach answers a sync (or `Refused`); a frame is counted and its permits kept; `DIE` ends the
/// actor without closing anything, as a panicked actor's thread does.
pub(super) fn holding_actor(spawn: ActorSpawn, mode: Mode, seen: Arc<Seen>) {
    let ActorSpawn { gen, mut rx, .. } = spawn;
    tokio::spawn(async move {
        let mut conns: Vec<ConnInit> = Vec::new();
        while let Some(cmd) = rx.recv().await {
            match cmd {
                DocCmd::Attach { conn, reply, .. } => {
                    seen.attaches.fetch_add(1, Ordering::SeqCst);
                    if mode == Mode::Refuse {
                        let _ = reply.send(AttachReply::Refused);
                        continue;
                    }
                    push_text(&conn.out, &conn.queued, format!(r#"{{"type":"sync","gen":{gen}}}"#).into());
                    conns.push(conn);
                    let _ = reply.send(AttachReply::Attached);
                }
                DocCmd::Frame { text, permit, .. } => {
                    if text == DIE {
                        return;
                    }
                    seen.held.lock().unwrap().push(permit);
                    seen.frames.fetch_add(1, Ordering::SeqCst);
                }
                DocCmd::BinaryFrame { permit, .. } => {
                    seen.held.lock().unwrap().push(permit);
                    seen.frames.fetch_add(1, Ordering::SeqCst);
                }
                DocCmd::Detach { conn_id } => conns.retain(|c| c.id != conn_id),
                _ => {}
            }
        }
    });
}

pub(super) async fn fake(test_limits: &str, mode: Mode) -> Fake {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_string_lossy().into_owned();
    let limits = test_limits.to_owned();
    let config = crate::config::Config::from_lookup(move |k| match k {
        "DATA_DIR" => Some(data.clone()),
        "YJS_TEST_LIMITS" => Some(limits.clone()),
        _ => None,
    })
    .unwrap();
    let state = AppState::new(config).unwrap();
    seed(&state).await;
    let root = state.storage.projects_dir().join(PROJECT);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("main.typ"), "hello").unwrap();
    std::fs::write(root.join("other.typ"), "other").unwrap();
    let deps = CollabDeps {
        config: state.config.clone(),
        db: state.db.clone(),
        storage: state.storage.clone(),
        thumbnails: state.thumbnails.clone(),
        locks: state.project_locks.clone(),
        shutdown: state.shutdown.clone(),
        pool: None,
    };
    let seen: Arc<Seen> = Arc::default();
    let s = seen.clone();
    let collab = Collab::with_spawner(deps, Arc::new(move |spawn: ActorSpawn| holding_actor(spawn, mode, s.clone())));
    Fake { _dir: dir, state, collab, seen }
}

impl Fake {
    pub(super) async fn open(&self, file: &str, user: &str) -> Client {
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, format!("token={}", jwt(&self.state, user)).parse().unwrap());
        let d = prepare(&self.state, &format!("/ws/yjs/{PROJECT}/{file}"), Some(V2), &headers, None).await;
        start(&self.collab, d)
    }
    /// Like `open`, speaking v3.
    pub(super) async fn open_v3(&self, file: &str, user: &str) -> Client {
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, format!("token={}", jwt(&self.state, user)).parse().unwrap());
        let d = prepare(&self.state, &format!("/ws/yjs/{PROJECT}/{file}"), Some("v=3"), &headers, None).await;
        start(&self.collab, d)
    }
    /// Opens `file` and reads its sync and presence.
    pub(super) async fn attached(&self, file: &str, user: &str) -> Client {
        let mut c = self.open(file, user).await;
        assert!(c.text().await.starts_with(r#"{"type":"sync""#));
        assert!(c.text().await.starts_with(r#"{"type":"presence""#));
        c
    }
    pub(super) fn frames(&self) -> usize {
        self.seen.frames.load(Ordering::SeqCst)
    }
    pub(super) async fn wait_frames(&self, n: usize) {
        for _ in 0..500 {
            if self.frames() >= n {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{} frames, want {n}", self.frames());
    }
    /// The actor drops every frame it holds.
    pub(super) fn release(&self) {
        self.seen.held.lock().unwrap().clear();
    }
}

/// A frame of exactly 600 bytes (over `FRAME_MIN_PERMITS`, so it takes its length).
pub(super) fn frame600() -> String {
    let f = format!(r#"{{"type":"x","p":"{}"}}"#, "a".repeat(600 - 19));
    assert_eq!(f.len(), 600);
    f
}

/// D-071.1: with `limits`, sockets `a` and `b` (on `files`) send `per` frames each; three are
/// held (1800 bytes) and the rest wait until the actor drops the held ones. The ledger counts
/// `inflight` bytes: 1800, or the whole 2000 when the process semaphore is the short one (tokio
/// gives a waiting acquire the permits left, and the waiting frame is in memory too), and the
/// waiting frame's 600 bytes as waiting (D-089).
async fn three_then_the_rest(limits: &str, files: [&str; 2], per: [usize; 2], inflight: u64) {
    let f = fake(limits, Mode::Hold).await;
    let a = f.attached(files[0], "owner").await;
    let b = f.attached(files[1], "writer").await;
    for _ in 0..per[0] {
        a.send(&frame600());
    }
    for _ in 0..per[1] {
        b.send(&frame600());
    }
    let total = per[0] + per[1];
    f.wait_frames(3).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(f.frames(), 3, "{limits}: the 4th frame waits for permits");
    assert_eq!(f.collab.ledger().inflight_bytes(), inflight, "{limits}");
    assert_eq!(f.collab.ledger().waiting_bytes(), 600, "{limits}: the 4th frame is read and waiting");
    f.release();
    f.wait_frames(total).await;
    assert_eq!(f.collab.ledger().inflight_bytes(), 600 * (total as u64 - 3), "{limits}");
    f.release();
    assert_eq!(f.collab.ledger().inflight_bytes(), 0, "{limits}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_reader_waits_for_inflight_permits() {
    // The socket's cap: one socket's five frames.
    three_then_the_rest("socket_inflight_bytes=2000,small_frame_bytes=0", ["main.typ", "main.typ"], [5, 0], 1800).await;
    // The document's cap: two sockets on one document.
    three_then_the_rest("doc_inflight_bytes=2000,small_frame_bytes=0", ["main.typ", "main.typ"], [2, 2], 1800).await;
    // The process's cap: two documents.
    three_then_the_rest("process_inflight_bytes=2000,small_frame_bytes=0", ["main.typ", "other.typ"], [2, 2], 2000).await;

    // A cap below one frame takes the whole cap: the frame still goes through.
    let f = fake("socket_inflight_bytes=100,small_frame_bytes=0", Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    a.send(&frame600());
    a.send(&frame600());
    f.wait_frames(1).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(f.frames(), 1);
    f.release();
    f.wait_frames(2).await;
}

/// D-072: an actor that ends without closing (a panic) closes every socket of its document
/// 1011, and the next socket gets a new actor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_actor_death_closes_1011() {
    let f = fake("", Mode::Hold).await;
    let mut a = f.attached("main.typ", "owner").await;
    let mut b = f.attached("main.typ", "writer").await;
    a.send(DIE);
    assert_eq!(a.close_after_texts().await, (CLOSE_INTERNAL, SERVER_ERROR.to_owned()));
    assert_eq!(b.close_after_texts().await, (CLOSE_INTERNAL, SERVER_ERROR.to_owned()));
    let mut c = f.open("main.typ", "owner").await;
    assert_eq!(c.text().await, r#"{"type":"sync","gen":2}"#);
}

/// M3: an actor that answers `Refused` is 1008 CANNOT_OPEN, with no retry and no presence.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_refused_attach_never_joins_presence() {
    let f = fake("", Mode::Refuse).await;
    let mut a = f.open("main.typ", "owner").await;
    assert_eq!(a.close().await, (CLOSE_POLICY, CANNOT_OPEN.to_owned()));
    assert_eq!(f.collab.presence().project_count(), 0);
    assert_eq!(f.seen.attaches.load(Ordering::SeqCst), 1, "no retry");
}

/// D-075: a socket whose writer is blocked is dropped `close_timeout` after its close.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_blocked_writer_is_dropped_after_close() {
    let f = fake("close_timeout=500", Mode::Hold).await;
    let mut a = f.attached("main.typ", "owner").await;
    a.gate.set_closed(true);
    // `a`'s writer is now stuck writing `b`'s presence.
    let mut b = f.attached("main.typ", "writer").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let t0 = std::time::Instant::now();
    f.state.shutdown.trigger();
    tokio::time::timeout(Duration::from_secs(2), &mut a.task).await.expect("dropped after its close").unwrap();
    assert!(t0.elapsed() >= Duration::from_millis(450), "{:?}", t0.elapsed());
    // `b` reads its close but never answers it: it is dropped too.
    assert_eq!(b.close().await, (CLOSE_GOING_AWAY, SHUTTING_DOWN.to_owned()));
    tokio::time::timeout(Duration::from_secs(2), &mut b.task).await.expect("dropped after its close").unwrap();
}

/// I4: presence follows the send rule: a socket past `sync_buffer_bytes` is closed 1013.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rf02_presence_over_the_limit_closes_1013() {
    let f = fake("sync_buffer_bytes=100", Mode::Hold).await;
    let mut a = f.attached("main.typ", "owner").await;
    a.gate.set_closed(true);
    let _b = f.attached("main.typ", "writer").await;
    let _c = f.attached("other.typ", "writer").await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    a.gate.set_closed(false);
    assert!(a.text().await.starts_with(r#"{"type":"presence""#));
    assert_eq!(a.close().await, (CLOSE_TRY_AGAIN, SEND_BUFFER_FULL.to_owned()));
}
