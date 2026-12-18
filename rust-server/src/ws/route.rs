//! The `/ws/yjs/{project_id}/{*rest}` upgrade and the socket task (H1-H6, O4, L1; plan §2.1).
//!
//! Translated from Node v2's yjs-route.ts (`registerYjsRoute` yr:26-79, the 8 MiB cap yr:85-94)
//! and the connect and close parts of yjs-server.ts's `handleYjsConnection` (ys:720-736,
//! :796-798, :800-807, :918-934), with Phase C's connect budget (PY:607-612): a socket whose
//! identity fails `admit_connect` is refused after auth and before `Collab::open` (readers too,
//! on their own `read:` identity, D-086.3).
//!
//! Every refusal before attach is an upgrade followed by a close, never an HTTP error (D-034).
//! The socket task forwards frames to the document actor as `DocCmd::Frame` and writes the
//! actor's `Out`s; the writer keeps `queued` (bytes handed to it and not yet written).
//!
//! Rust-side redesigns (no Node source): a frame is forwarded only with one of the socket's
//! `SOCKET_INFLIGHT_FRAMES` frame permits and its bytes' permits (at least `FRAME_MIN_PERMITS`)
//! from the socket's, the document's and the process's in-flight semaphores, and the socket is
//! not read while they are short (D-071.1, D-083: Node's `ws` stops reading while `JSON.parse`
//! runs on the event loop; the floor bounds the actor's mailbox even for empty frames); a frame
//! waiting for its permits counts in the ledger (D-089); the reader's selects are biased towards
//! its closes, and a revoked socket's frame is never forwarded (D-088.2); a document whose actor is gone closes its sockets 1011 (D-072); and a close is
//! enforced as `ws`'s `closeTimeout` does (D-075, ws@8.23.1 websocket.js:660, :1386): the
//! connection is dropped `close_timeout` after the server's close unless the peer closed first.

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message};
use axum::http::HeaderMap;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use tokio::sync::{mpsc, watch, Semaphore};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::authorize::{authorize_ws, WsAuth};
use super::budget::BudgetRefusal;
use super::ceilings::MemoryLedger;
use super::protocol::{
    ACCESS_CHANGED, CLOSE_GOING_AWAY, CLOSE_INTERNAL, CLOSE_POLICY, CLOSE_TOO_BIG, CLOSE_TRY_AGAIN, MESSAGE_TOO_BIG, OUT_OF_DATE,
    SEND_BUFFER_FULL, SERVER_ERROR, SHUTTING_DOWN, SLOW_DOWN, UNAUTHORIZED,
};
use super::sessions::session_keys;
use super::wire::{self, Resume, Wire};
use super::types::{ConnInit, DocCmd, FramePermit, Out, Permission};
use super::{canonical_path, Collab};
use crate::http::cookies::get_cookie;
use crate::security::paths::decode_path_tail;
use crate::security::rate_limit::client_ip;
use crate::state::AppState;

/// How long a refused socket waits for the client's answer to its close.
const CLOSE_LINGER: Duration = Duration::from_secs(2);

/// D-083.1: the fewest permits a frame takes from each byte semaphore (above a queued empty
/// frame's real cost of about 300 bytes), so the document's and the process's caps bound the
/// number of queued frames too.
const FRAME_MIN_PERMITS: u64 = 512;

/// D-083.2: frames in flight per socket (read and not yet dropped by the actor).
const SOCKET_INFLIGHT_FRAMES: usize = 1024;

/// A close the socket gets instead of a document.
pub(crate) type Refusal = (u16, &'static str);

/// An authorized socket, before the connect budget and `Collab::open`.
#[derive(Debug, Clone)]
pub(crate) struct Accepted {
    pub project_id: String,
    pub file_path: String,
    pub auth: WsAuth,
    /// `?session=` as sent (H6).
    pub session: Option<String>,
    /// D-094: the client's IP (X-Real-IP, else the TCP peer, by D-022's `client_ip`, D-118 G4), for the reader connect bucket.
    pub client_ip: String,
    /// D-211: the protocol the socket speaks (`?v=2` or `?v=3`).
    pub wire: Wire,
    /// A v3 resume request (`lineage` and `sv`); always None on v2.
    pub resume: Option<Resume>,
    /// D-405: when authorization began, so a revoke that lands after it cancels the socket's join.
    pub authorized_at: std::time::Instant,
}

/// Hands `text` to a socket's writer and counts its bytes as queued (S1, S2, S5). Nothing is
/// counted when the writer has stopped.
pub(crate) fn push_text(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, text: Arc<str>) {
    let n = text.len();
    queued.fetch_add(n, Ordering::SeqCst);
    if out.send(Out::Text(text)).is_err() {
        queued.fetch_sub(n, Ordering::SeqCst);
    }
}

/// S1/S2's send rule: a socket with more than `limit` bytes queued is closed 1013 instead of
/// being sent `text`. False when it was closed.
pub(crate) fn send_checked(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, text: Arc<str>, limit: u64) -> bool {
    if queued.load(Ordering::SeqCst) as u64 > limit {
        let _ = out.send(Out::Close(CLOSE_TRY_AGAIN, SEND_BUFFER_FULL.into()));
        return false;
    }
    push_text(out, queued, text);
    true
}

/// `push_text` for one whole binary message (protocol v3).
pub fn push_binary(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, bytes: bytes::Bytes) {
    let n = bytes.len();
    queued.fetch_add(n, Ordering::SeqCst);
    if out.send(Out::Binary(bytes)).is_err() {
        queued.fetch_sub(n, Ordering::SeqCst);
    }
}

/// `send_checked` for one whole binary message (protocol v3). False when the socket was closed.
pub fn send_checked_binary(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, bytes: bytes::Bytes, limit: u64) -> bool {
    if queued.load(Ordering::SeqCst) as u64 > limit {
        let _ = out.send(Out::Close(CLOSE_TRY_AGAIN, SEND_BUFFER_FULL.into()));
        return false;
    }
    push_binary(out, queued, bytes);
    true
}

/// Hono's `c.req.query(name)`: the first `name=` pair of the raw query, `+` as a space, then
/// percent-decoded; a name without `=` has the value "".
fn query_param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (k == name).then(|| {
            let v = v.replace('+', " ");
            percent_encoding::percent_decode_str(&v).decode_utf8_lossy().into_owned()
        })
    })
}

/// The raw project segment and file tail of `/ws/yjs/<project>/<tail>`.
fn split_target(path: &str) -> Option<(&str, &str)> {
    path.strip_prefix("/ws/yjs/")?.split_once('/')
}

/// The checks of `registerYjsRoute` before the socket opens: the version first (it saves the
/// authorization, H2), then the path, credentials (cookie `token`, else `?token=`, H3) and
/// `authorize_ws` (H4); an error there denies, as Node's catch does. The file path is then made
/// canonical (D-073), after the checks, so a `..` segment is still refused.
pub(crate) async fn prepare(
    state: &AppState,
    path: &str,
    query: Option<&str>,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
) -> Result<Accepted, Refusal> {
    let query = query.unwrap_or("");
    let wire = wire::wire_version(query_param(query, "v").as_deref()).ok_or((CLOSE_POLICY, OUT_OF_DATE))?;
    let unauthorized = (CLOSE_POLICY, UNAUTHORIZED);
    let (project_raw, tail_raw) = split_target(path).ok_or(unauthorized)?;
    let project_id = decode_path_tail(project_raw).map_err(|_| unauthorized)?;
    let file_path = decode_path_tail(tail_raw).map_err(|_| unauthorized)?;
    let token = get_cookie(headers, "token").filter(|t| !t.is_empty()).or_else(|| query_param(query, "token"));
    let share_token = query_param(query, "shareToken");
    let projects_dir = state.storage.projects_dir();
    let authorized_at = std::time::Instant::now();
    let auth = authorize_ws(
        &state.db,
        &state.config.jwt_secret,
        projects_dir,
        &project_id,
        &file_path,
        token.as_deref(),
        share_token.as_deref(),
    )
    .await;
    match auth {
        Ok(Some(auth)) => {
            let file_path = canonical_path(&file_path);
            let client_ip = client_ip(headers, peer, &state.config.trusted_proxies);
            let resume = match wire {
                Wire::V3 => wire::parse_resume(query_param(query, "lineage").as_deref(), query_param(query, "sv").as_deref()),
                Wire::V2 => None,
            };
            Ok(Accepted { project_id, file_path, auth, session: query_param(query, "session"), client_ip, authorized_at, wire, resume })
        }
        Ok(None) => Err(unauthorized),
        Err(e) => {
            tracing::error!("WebSocket authorization failed: {e}");
            Err(unauthorized)
        }
    }
}

/// One in-flight semaphore and its number of permits (D-071.1).
type Inflight = (Arc<Semaphore>, u64);

/// A socket attached to its document.
struct Conn {
    id: u64,
    project_id: String,
    permission: Permission,
    wire: Wire,
    doc: mpsc::UnboundedSender<DocCmd>,
    /// The socket's `SOCKET_INFLIGHT_FRAMES` frame permits, taken before any bytes (D-083.2).
    frames: Arc<Semaphore>,
    /// The in-flight semaphores a frame takes permits from, in this order: the socket's
    /// (`socket_inflight_bytes`), the document's, the process's (the ledger's).
    inflight: [Inflight; 3],
    /// D-219: the same chain for frames of at most `small_frame_bytes` (the socket's own
    /// semaphore, the document's and the process's small ones); none when the lane is off.
    inflight_small: Option<[Inflight; 3]>,
    /// Cancelled when the share link that raised this socket's permission is revoked (D-079).
    revoke: CancellationToken,
    /// The socket's hold on its document for its shed key, released on drop (D-116 G2).
    _slot: super::DocSlot,
}

/// After the route's checks: the shutdown close (§2.7), the connect budget (PY:607-612; every
/// permission, D-086.3; readers through the reader gate, D-094), session keys (H6),
/// `Collab::open` (O1-O4), then presence (ys:796-798).
async fn connect(
    collab: &Collab,
    decision: Result<Accepted, Refusal>,
    out: &mpsc::UnboundedSender<Out>,
    queued: &Arc<AtomicUsize>,
) -> Result<Conn, Refusal> {
    if collab.deps().shutdown.is_triggered() {
        return Err((CLOSE_GOING_AWAY, SHUTTING_DOWN));
    }
    let a = decision?;
    // D-086.3: every connect is gated, Read included; a read socket's identity is its own
    // `read:` one, so a writer's cooldown never refuses it (Phase C's K3). D-094: a reader is
    // gated per client IP and by the reader pool, never as a read link's class.
    let admitted = if a.auth.permission == Permission::Read {
        collab.budgets().admit_reader_connect(&a.auth.identity, &a.client_ip)
    } else {
        collab.budgets().admit_connect(&a.auth.identity)
    };
    match admitted {
        Ok(()) => {}
        Err(BudgetRefusal::SlowDown) => return Err((CLOSE_TRY_AGAIN, SLOW_DOWN)),
        Err(BudgetRefusal::Stop) => return Err((CLOSE_POLICY, SLOW_DOWN)),
    }
    let user_id = a.auth.user.as_ref().map(|u| u.user_id.as_str());
    let (seq_key, owner_sid) = session_keys(user_id, a.auth.link_id.as_deref(), a.session.as_deref());
    let id = collab.next_conn_id();
    let revoke = CancellationToken::new();
    let init = ConnInit {
        id,
        out: out.clone(),
        queued: queued.clone(),
        permission: a.auth.permission,
        user: a.auth.user.clone(),
        identity: a.auth.identity.clone(),
        seq_key,
        owner_sid,
        revoke: revoke.clone(),
        wire: a.wire,
        resume: a.resume.clone(),
    };
    let doc = collab.open(&a.project_id, &a.file_path, init).await?;
    collab.presence().join(&a.project_id, id, a.auth.user, out.clone(), queued.clone(), a.auth.link_id, revoke.clone(), a.auth.session, a.authorized_at);
    let socket_cap = collab.limits().socket_inflight_bytes.min(Semaphore::MAX_PERMITS as u64);
    let socket = (Arc::new(Semaphore::new(socket_cap as usize)), socket_cap);
    let inflight_small = match (doc.inflight_small, collab.inflight_small()) {
        (Some(d), Some(p)) if doc.inflight_small_cap > 0 => Some([socket.clone(), (d, doc.inflight_small_cap), p]),
        _ => None,
    };
    let inflight = [socket, (doc.inflight, doc.inflight_cap), collab.ledger().inflight()];
    let frames = Arc::new(Semaphore::new(SOCKET_INFLIGHT_FRAMES));
    Ok(Conn { id, project_id: a.project_id, permission: a.auth.permission, wire: a.wire, doc: doc.tx, frames, inflight, inflight_small, revoke, _slot: doc.slot })
}

/// D-071.1, D-083: one of the socket's frame permits first, then permits for a frame of `len`
/// bytes from each semaphore in order, `min(max(len, FRAME_MIN_PERMITS), cap)` from each, so a
/// cap below one frame cannot deadlock and an empty frame still costs 512. Dropping the future
/// releases what it took. Once every permit is held, the frame's ledger charge of
/// `Limits::inflight_ledger_weight` x `len` joins them (D-117.1). The permits and the charge are released
/// when the actor drops the frame's command.
async fn take_permits(conn: &Conn, ledger: &MemoryLedger, len: usize, weight: u64, small_frame_bytes: u64) -> FramePermit {
    let mut held = Vec::with_capacity(conn.inflight.len() + 2);
    // D-219: a small frame draws on the small lane's semaphores, so a big frame's wait cannot hold it.
    let chain = match &conn.inflight_small {
        Some(small) if small_frame_bytes > 0 && len as u64 <= small_frame_bytes => small,
        _ => &conn.inflight,
    };
    // Our semaphores are never closed.
    if let Ok(p) = conn.frames.clone().acquire_owned().await {
        held.push(p);
    }
    for (sem, cap) in chain {
        let n = (len as u64).max(FRAME_MIN_PERMITS).min(*cap).min(u64::from(u32::MAX)) as u32;
        if n == 0 {
            continue;
        }
        // Our semaphores are never closed.
        if let Ok(p) = sem.clone().acquire_many_owned(n).await {
            held.push(p);
        }
    }
    held.extend(ledger.charge_weighted((len as u64).saturating_mul(weight)));
    FramePermit(held)
}

/// The writer's backlog (D-075) holding at most one `saved` ack (D-096, X1): a newer ack
/// replaces the waiting one, in its place when nothing was queued after it, otherwise the old one
/// is dropped (its slot left empty) and the new one goes last, so an ack never overtakes what was
/// queued before it. The dropped ack's bytes leave `queued`.
#[derive(Default)]
struct Backlog {
    items: VecDeque<Option<Out>>,
    /// Items popped so far: `items[k]` is item number `popped + k`.
    popped: u64,
    /// The number of the ack waiting in `items`, if one does.
    ack: Option<u64>,
    /// The same for the `applied` ack (D-203), in its own slot.
    applied: Option<u64>,
}

impl Backlog {
    fn pop(&mut self) -> Option<Out> {
        loop {
            let slot = self.items.pop_front()?;
            self.popped += 1;
            if self.ack.is_some_and(|n| n < self.popped) {
                self.ack = None;
            }
            if self.applied.is_some_and(|n| n < self.popped) {
                self.applied = None;
            }
            if slot.is_some() {
                return slot;
            }
        }
    }

    fn push(&mut self, item: Out, queued: &AtomicUsize) {
        let is_applied = matches!(item, Out::Applied(_));
        if matches!(item, Out::Saved(_)) || is_applied {
            let slot = if is_applied { &mut self.applied } else { &mut self.ack };
            if let Some(n) = slot.take() {
                let k = (n - self.popped) as usize;
                if let Some(Out::Saved(old) | Out::Applied(old)) = self.items[k].take() {
                    queued.fetch_sub(old.len(), Ordering::SeqCst);
                }
                if k + 1 == self.items.len() {
                    self.items[k] = Some(item);
                    *(if is_applied { &mut self.applied } else { &mut self.ack }) = Some(n);
                    return;
                }
            }
            let at = self.popped + self.items.len() as u64;
            *(if is_applied { &mut self.applied } else { &mut self.ack }) = Some(at);
        }
        self.items.push_back(Some(item));
    }
}

/// Drains the socket's `Out`s in order: a text is written, then its bytes leave `queued`; a
/// close is written and ends the writer. While a write is pending, the queue is drained into a
/// local backlog, so a close queued behind a blocked write is seen at once (D-075): the first
/// close sets the deadline `now + close_timeout`, published on `close_at` for the reader, and
/// the writer gives up at that deadline. Nothing after a close is taken from the queue. There
/// is no write timeout without a close (Node has none: a slow honest download is never cut).
///
/// D-121.4 (H4): `M` is what the sink takes: `Outbound` for the real socket, which writes a sync
/// with zero-copy slices of its shared data; a plain `Message` sink (tests) gets the joined text.
pub(super) async fn write_loop<S, M>(
    mut sink: S,
    mut rx: mpsc::UnboundedReceiver<Out>,
    queued: Arc<AtomicUsize>,
    close_timeout: Duration,
    close_at: watch::Sender<Option<Instant>>,
) where
    S: Sink<M> + Unpin,
    M: From<Message> + From<super::transport::sink::SyncText> + From<super::transport::sink::SyncBinary>,
{
    let mut backlog = Backlog::default();
    let mut deadline: Option<Instant> = None;
    let mut rx_open = true;
    let note = |item: &Out, deadline: &mut Option<Instant>| {
        if matches!(item, Out::Close(..)) && deadline.is_none() {
            let at = Instant::now() + close_timeout;
            *deadline = Some(at);
            close_at.send_replace(Some(at));
        }
    };
    loop {
        let item = match backlog.pop() {
            Some(item) => item,
            None if rx_open => match rx.recv().await {
                Some(item) => {
                    note(&item, &mut deadline);
                    item
                }
                None => return,
            },
            None => return,
        };
        let (msg, text_bytes) = match item {
            // D-102: the payload is the shared `Arc<str>` itself, never a copy (D-096: the
            // backlog's `Saved` ack is a text like any other).
            Out::Text(text) | Out::Saved(text) | Out::Applied(text) => {
                let n = text.len();
                (M::from(Message::Text(super::transport::sink::shared_text(text))), Some(n))
            }
            // D-121.4: the sync's shared data goes to the sink as is; `queued` holds the head,
            // the tail and one fragment of it (`Out::sync_queued_bytes`, counted by the sender).
            Out::Sync { head, shared, tail } => {
                let n = Out::sync_queued_bytes(&head, &shared, tail);
                (M::from(super::transport::sink::SyncText::new(head, shared, tail)), Some(n))
            }
            Out::Binary(b) => {
                let n = b.len();
                (M::from(Message::Binary(b)), Some(n))
            }
            Out::SyncBin { head, shared, tail } => {
                let n = Out::sync_bin_queued_bytes(&head, &shared, &tail);
                (M::from(super::transport::sink::SyncBinary::new(head, shared, tail)), Some(n))
            }
            Out::Close(code, reason) => (M::from(Message::Close(Some(CloseFrame { code, reason: reason.into() }))), None),
        };
        let send = sink.send(msg);
        tokio::pin!(send);
        let sent = loop {
            let until = deadline;
            tokio::select! {
                biased;
                r = &mut send => break Some(r.is_ok()),
                _ = tokio::time::sleep_until(until.unwrap_or_else(Instant::now)), if until.is_some() => break None,
                next = rx.recv(), if rx_open && until.is_none() => match next {
                    Some(item) => {
                        note(&item, &mut deadline);
                        backlog.push(item, &queued);
                    }
                    None => rx_open = false,
                },
            }
        };
        match (sent, text_bytes) {
            // The close deadline passed before this write finished.
            (None, _) => return,
            (Some(ok), Some(n)) => {
                queued.fetch_sub(n, Ordering::SeqCst);
                if !ok {
                    return;
                }
            }
            (Some(_), None) => return,
        }
    }
}

/// tungstenite's read error for a message or frame over the size limit (H5, D-034).
fn is_capacity_error(e: &axum::Error) -> bool {
    e.to_string().starts_with("Space limit exceeded")
}

/// One message read from a socket, kept as text or (v3 binary) as bytes.
enum Inbound {
    Text(String),
    Binary(Vec<u8>),
}

impl Inbound {
    fn len(&self) -> usize {
        match self {
            Inbound::Text(t) => t.len(),
            Inbound::Binary(b) => b.len(),
        }
    }
}

/// What the reader knows about the socket's close (D-072, D-075).
struct Closing {
    /// No frame is forwarded any more: a close was queued (by the reader or anyone else).
    stopped: bool,
    /// When the connection is dropped unless the peer closed first.
    deadline: Option<Instant>,
    /// The writer still runs (its close watch is open).
    watching: bool,
}

impl Closing {
    /// The writer's close watch changed (or the writer ended).
    fn on_watch(&mut self, changed: Result<(), watch::error::RecvError>, rx: &mut watch::Receiver<Option<Instant>>) {
        if changed.is_err() {
            self.watching = false;
        }
        if let Some(at) = *rx.borrow_and_update() {
            self.deadline = Some(at);
            self.stopped = true;
            self.watching = false;
        }
    }
}

/// Reads the socket until it ends. A frame is forwarded to the document as text (binary
/// frames are read as UTF-8, as `String(event.data)` does) with its in-flight permits, which
/// are taken before the next read (D-071.1); read-only sockets' frames are dropped (C1: not
/// observable). A message over the limit is closed 1009 (ys:800-807, and the transport's
/// capacity error); shutdown closes 1001; a revoked share link closes 1013 ACCESS_CHANGED (D-079); an actor that is gone (its mailbox closed or a send
/// failed) closes 1011 SERVER_ERROR (D-072: an actor ending normally queued its own close
/// first, and the writer ends at the first close). Nothing is forwarded after any close, and
/// the reader returns at the writer's close deadline (D-075) unless the peer ends first.
/// True when the transport failed the read for size: the stream cannot be read any more.
async fn read_loop<S>(
    stream: &mut S,
    collab: &Collab,
    conn: &Conn,
    out: &mpsc::UnboundedSender<Out>,
    mut close_at: watch::Receiver<Option<Instant>>,
) -> bool
where
    S: Stream<Item = Result<Message, axum::Error>> + Unpin,
{
    let max = collab.limits().max_message_bytes;
    let shutdown = collab.deps().shutdown.clone();
    let mut c = Closing { stopped: false, deadline: None, watching: true };
    let close = |c: &mut Closing, code: u16, reason: &str| {
        let _ = out.send(Out::Close(code, reason.into()));
        c.stopped = true;
    };
    loop {
        let deadline = c.deadline;
        // Biased: a close (shutdown, a gone actor, a revoke, the writer's) is seen before the
        // next frame is read (D-088.2).
        let msg = tokio::select! {
            biased;
            _ = shutdown.wait(), if !c.stopped => {
                close(&mut c, CLOSE_GOING_AWAY, SHUTTING_DOWN);
                continue;
            }
            _ = conn.doc.closed(), if !c.stopped => {
                close(&mut c, CLOSE_INTERNAL, SERVER_ERROR);
                continue;
            }
            _ = conn.revoke.cancelled(), if !c.stopped => {
                close(&mut c, CLOSE_TRY_AGAIN, ACCESS_CHANGED);
                continue;
            }
            changed = close_at.changed(), if c.watching => {
                c.on_watch(changed, &mut close_at);
                continue;
            }
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => return false,
            msg = stream.next() => msg,
        };
        let frame = match msg {
            None => return false,
            Some(Err(e)) => {
                let too_big = is_capacity_error(&e);
                if too_big && !c.stopped {
                    let _ = out.send(Out::Close(CLOSE_TOO_BIG, MESSAGE_TOO_BIG.into()));
                }
                return too_big;
            }
            Some(Ok(Message::Text(t))) => Inbound::Text(t.as_str().to_owned()),
            // v2 reads a binary message as UTF-8 text, as `String(event.data)` does; v3 keeps the
            // bytes, copied (a slice would pin tungstenite's read buffer, D-211 Q3).
            Some(Ok(Message::Binary(b))) if conn.wire == Wire::V3 => Inbound::Binary(b.to_vec()),
            Some(Ok(Message::Binary(b))) => Inbound::Text(String::from_utf8_lossy(&b).into_owned()),
            Some(Ok(_)) => continue,
        };
        let len = frame.len();
        if c.stopped {
            continue;
        }
        if len > max {
            close(&mut c, CLOSE_TOO_BIG, MESSAGE_TOO_BIG);
            continue;
        }
        if conn.permission == Permission::Read {
            continue;
        }
        // The socket is not read while the permits are short; a close meanwhile drops the frame.
        // While it waits, the frame counts its real length in the ledger (D-089; D-222
        // amendment: an undecoded waiting frame has not expanded yet). Once it holds its
        // permits, a binary frame is charged `binary_frame_factor` x its length in the permits
        // and the ledger (D-216, D-222); the size check above used the real length.
        let charge_len = match frame {
            Inbound::Binary(_) => len.saturating_mul(usize::try_from(collab.limits().binary_frame_factor).unwrap_or(usize::MAX)),
            Inbound::Text(_) => len,
        };
        let waiting = collab.ledger().note_waiting(len as u64);
        let permit = loop {
            tokio::select! {
                biased;
                _ = shutdown.wait() => {
                    close(&mut c, CLOSE_GOING_AWAY, SHUTTING_DOWN);
                    break None;
                }
                _ = conn.doc.closed() => {
                    close(&mut c, CLOSE_INTERNAL, SERVER_ERROR);
                    break None;
                }
                _ = conn.revoke.cancelled() => {
                    close(&mut c, CLOSE_TRY_AGAIN, ACCESS_CHANGED);
                    break None;
                }
                changed = close_at.changed(), if c.watching => {
                    c.on_watch(changed, &mut close_at);
                    if c.stopped {
                        break None;
                    }
                }
                p = take_permits(conn, collab.ledger(), charge_len, collab.limits().inflight_ledger_weight, collab.limits().small_frame_bytes) => break Some(p),
            }
        };
        drop(waiting);
        let Some(permit) = permit else { continue };
        // A revoke while the permits were taken drops the frame (D-088.2).
        if conn.revoke.is_cancelled() {
            close(&mut c, CLOSE_TRY_AGAIN, ACCESS_CHANGED);
            continue;
        }
        let cmd = match frame {
            Inbound::Text(text) => DocCmd::Frame { conn_id: conn.id, text, permit },
            Inbound::Binary(bytes) => DocCmd::BinaryFrame { conn_id: conn.id, bytes, permit },
        };
        if conn.doc.send(cmd).is_err() {
            close(&mut c, CLOSE_INTERNAL, SERVER_ERROR);
        }
    }
}

/// One socket, from open to close. A refusal is a close with nothing before it; an attached
/// socket is read until it ends, then leaves its document (Detach) and presence (L1).
pub(crate) async fn run_socket<S, M>(socket: S, collab: Collab, decision: Result<Accepted, Refusal>)
where
    S: Stream<Item = Result<Message, axum::Error>> + Sink<M> + Send + 'static,
    <S as Sink<M>>::Error: Send,
    M: From<Message> + From<super::transport::sink::SyncText> + From<super::transport::sink::SyncBinary> + Send + 'static,
{
    let (sink, mut stream) = socket.split::<M>();
    let (out, rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let close_timeout = collab.limits().close_timeout;
    let (close_at, close_rx) = watch::channel(None);
    let mut writer = tokio::spawn(write_loop(sink, rx, queued.clone(), close_timeout, close_at));
    match connect(&collab, decision, &out, &queued).await {
        Err((code, reason)) => {
            let _ = out.send(Out::Close(code, reason.into()));
            drop(out);
            let _ = writer.await;
            // Let the client answer the close, so it sees a clean one.
            let _ = tokio::time::timeout(CLOSE_LINGER, async { while stream.next().await.is_some() {} }).await;
        }
        Ok(conn) => {
            let too_big = read_loop(&mut stream, &collab, &conn, &out, close_rx).await;
            let _ = conn.doc.send(DocCmd::Detach { conn_id: conn.id });
            collab.presence().leave(&conn.project_id, conn.id);
            drop(out);
            drop(conn);
            // The writer ends once every sender is gone, or at its close deadline; one still
            // blocked on a write after `close_timeout` is dropped with the connection.
            if tokio::time::timeout(close_timeout, &mut writer).await.is_err() {
                writer.abort();
            }
            if too_big {
                // The rest of the oversize message stays unread (the transport stopped reading):
                // dropping the connection now would reset it before the client reads the 1009.
                // Hold it open a while, as Node's ws keeps reading after its close (H5).
                tokio::time::sleep(CLOSE_LINGER).await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
