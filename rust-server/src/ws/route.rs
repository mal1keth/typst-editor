//! The `/ws/yjs/{project_id}/{*rest}` upgrade and the socket task.
//!
//! Every refusal before attach is an upgrade followed by a close, never an HTTP error (D-034).
//! The socket task forwards frames to the document actor and writes the actor's `Out`s; the writer
//! keeps `queued` (bytes handed to it and not yet written).
//!
//! A frame is forwarded only with its in-flight permits, and the socket is not read while they are
//! short (D-071.1, D-083; `take_permits`). The reader's selects are biased towards its closes. The
//! connection is dropped `close_timeout` after the server's close unless the peer closed first
//! (D-075).

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
use super::limits::Limits;
use super::protocol::{
    ACCESS_CHANGED, CLOSE_GOING_AWAY, CLOSE_INTERNAL, CLOSE_POLICY, CLOSE_TOO_BIG, CLOSE_TRY_AGAIN, MESSAGE_TOO_BIG, OUT_OF_DATE,
    SEND_BUFFER_FULL, SERVER_ERROR, SHUTTING_DOWN, SLOW_DOWN, UNAUTHORIZED,
};
use super::sessions::session_keys;
use super::transport::sink::{shared_text, SyncBinary, SyncText};
use super::types::{ConnInit, DocCmd, FramePermit, Out, Permission};
use super::wire::{self, Resume, Wire};
use super::{canonical_path, Collab};
use crate::http::cookies::get_cookie;
use crate::security::paths::decode_path_tail;
use crate::security::rate_limit::client_ip;
use crate::state::{AppState, Shutdown};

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
    /// `?session=` as sent.
    pub session: Option<String>,
    /// D-094: the client's IP (`client_ip`), for the reader connect bucket.
    pub client_ip: String,
    /// D-211: the protocol the socket speaks (`?v=2` or `?v=3`).
    pub wire: Wire,
    /// A v3 resume request (`lineage` and `sv`); always None on v2.
    pub resume: Option<Resume>,
    /// D-405: when authorization began, so a revoke that lands after it cancels the socket's join.
    pub authorized_at: std::time::Instant,
}

/// Hands `item` to a socket's writer and counts its bytes as queued. Nothing is counted when the
/// writer has stopped.
fn push(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, item: Out) {
    let n = item.queued_bytes();
    queued.fetch_add(n, Ordering::SeqCst);
    if out.send(item).is_err() {
        queued.fetch_sub(n, Ordering::SeqCst);
    }
}

/// The send rule: a socket with more than `limit` bytes queued is closed 1013 instead of being
/// sent `item`. False when it was closed.
pub(super) fn push_checked(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, item: Out, limit: u64) -> bool {
    if queued.load(Ordering::SeqCst) as u64 > limit {
        let _ = out.send(Out::Close(CLOSE_TRY_AGAIN, SEND_BUFFER_FULL.into()));
        return false;
    }
    push(out, queued, item);
    true
}

/// `push` for a text.
pub(crate) fn push_text(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, text: Arc<str>) {
    push(out, queued, Out::Text(text));
}

/// `push_checked` for a text.
pub(crate) fn send_checked(out: &mpsc::UnboundedSender<Out>, queued: &AtomicUsize, text: Arc<str>, limit: u64) -> bool {
    push_checked(out, queued, Out::Text(text), limit)
}

/// The first `name=` pair of the raw query, `+` as a space, then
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

/// The checks before the socket opens: the version first (it saves the authorization), then the
/// path, credentials (cookie `token`, else `?token=`) and `authorize_ws`; an error there denies.
/// The file path is then made canonical (D-073), after the checks, so a `..` segment is still
/// refused.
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
    /// `ConnInit::heard`.
    heard: Arc<AtomicBool>,
    /// The socket's hold on its document for its shed key, released on drop (D-116).
    _slot: super::DocSlot,
}

/// After the route's checks: the shutdown close, the connect budget, session keys, `Collab::open`,
/// then presence.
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
    // `read:` one, so a writer's cooldown never refuses it. D-094: a reader is gated per client IP
    // and by the reader pool, never as a read link's class.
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
    let heard = Arc::new(AtomicBool::new(true));
    let init = ConnInit {
        id,
        out: out.clone(),
        queued: queued.clone(),
        heard: heard.clone(),
        permission: a.auth.permission,
        user: a.auth.user.clone(),
        identity: a.auth.identity.clone(),
        seq_key,
        owner_sid,
        revoke: revoke.clone(),
        wire: a.wire,
        resume: a.resume,
    };
    collab.settled(&a.project_id).await;
    let doc = collab.open(&a.project_id, &a.file_path, init).await?;
    collab.presence().join(&a.project_id, id, a.auth.user, a.auth.permission >= Permission::Write, out.clone(), queued.clone(), a.auth.link_id, revoke.clone(), a.auth.session, a.authorized_at);
    let socket_cap = collab.limits().socket_inflight_bytes.min(Semaphore::MAX_PERMITS as u64);
    let socket = (Arc::new(Semaphore::new(socket_cap as usize)), socket_cap);
    let inflight_small = match (doc.inflight_small, collab.inflight_small()) {
        (Some(d), Some(p)) if doc.inflight_small_cap > 0 => Some([socket.clone(), (d, doc.inflight_small_cap), p]),
        _ => None,
    };
    let inflight = [socket, (doc.inflight, doc.inflight_cap), collab.ledger().inflight()];
    let frames = Arc::new(Semaphore::new(SOCKET_INFLIGHT_FRAMES));
    Ok(Conn { id, project_id: a.project_id, permission: a.auth.permission, wire: a.wire, doc: doc.tx, frames, inflight, inflight_small, revoke, heard, _slot: doc.slot })
}

/// D-071.1, D-083: one of the socket's frame permits first, then permits for a frame of `len`
/// bytes from each semaphore in order, `min(max(len, FRAME_MIN_PERMITS), cap)` from each, so a
/// cap below one frame cannot deadlock and an empty frame still costs 512. Dropping the future
/// releases what it took. Once every permit is held, the frame's ledger charge of
/// `Limits::inflight_ledger_weight` x `len` joins them (D-117.1). The permits and the charge are released
/// when the actor drops the frame's command.
async fn take_permits(conn: &Conn, ledger: &MemoryLedger, limits: &Limits, len: usize) -> FramePermit {
    let mut held = Vec::with_capacity(conn.inflight.len() + 2);
    // D-219: a small frame draws on the small lane's semaphores, so a big frame's wait cannot hold it.
    let chain = match &conn.inflight_small {
        Some(small) if limits.small_frame_bytes > 0 && len as u64 <= limits.small_frame_bytes => small,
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
        if let Ok(p) = sem.clone().acquire_many_owned(n).await {
            held.push(p);
        }
    }
    held.extend(ledger.charge_weighted((len as u64).saturating_mul(limits.inflight_ledger_weight)));
    FramePermit(held)
}

/// The writer's backlog (D-075) holding at most one `saved` ack (D-096): a newer ack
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
            for ack in [&mut self.ack, &mut self.applied] {
                if ack.is_some_and(|n| n < self.popped) {
                    *ack = None;
                }
            }
            if slot.is_some() {
                return slot;
            }
        }
    }

    fn push(&mut self, item: Out, queued: &AtomicUsize) {
        let ack = match item {
            Out::Saved(_) => Some(&mut self.ack),
            Out::Applied(_) => Some(&mut self.applied),
            _ => None,
        };
        if let Some(ack) = ack {
            if let Some(n) = *ack {
                let k = (n - self.popped) as usize;
                if let Some(old) = self.items[k].take() {
                    queued.fetch_sub(old.queued_bytes(), Ordering::SeqCst);
                }
                if k + 1 == self.items.len() {
                    self.items.pop_back();
                }
            }
            *ack = Some(self.popped + self.items.len() as u64);
        }
        self.items.push_back(Some(item));
    }
}

/// Drains the socket's `Out`s in order: a text is written, then its bytes leave `queued`; a
/// close is written and ends the writer. While a write is pending, the queue is drained into a
/// local backlog, so a close queued behind a blocked write is seen at once (D-075): the first
/// close sets the deadline `now + close_timeout`, published on `close_at` for the reader, and
/// the writer gives up at that deadline. Nothing after a close is taken from the queue. There
/// is no write timeout without a close: a slow honest download is never cut.
///
/// D-121.4: `M` is what the sink takes: `Outbound` for the real socket, which writes a sync
/// with zero-copy slices of its shared data; a plain `Message` sink (tests) gets the joined text.
pub(super) async fn write_loop<S, M>(
    mut sink: S,
    mut rx: mpsc::UnboundedReceiver<Out>,
    queued: Arc<AtomicUsize>,
    close_timeout: Duration,
    close_at: watch::Sender<Option<Instant>>,
) where
    S: Sink<M> + Unpin,
    M: From<Message> + From<SyncText> + From<SyncBinary>,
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
        let n = item.queued_bytes();
        let is_close = matches!(item, Out::Close(..));
        let msg = match item {
            // D-102: the payload is the shared `Arc<str>` itself, never a copy.
            Out::Text(text) | Out::Saved(text) | Out::Applied(text) => M::from(Message::Text(shared_text(text))),
            Out::Sync { head, shared, tail, .. } => M::from(SyncText::new(head, shared, tail)),
            Out::Binary(b) => M::from(Message::Binary(b)),
            Out::SyncBin { head, shared, tail, .. } => M::from(SyncBinary::new(head, shared, tail)),
            Out::Ping => M::from(Message::Ping(Default::default())),
            Out::Close(code, reason) => M::from(Message::Close(Some(CloseFrame { code, reason: reason.into() }))),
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
        // None: the close deadline passed before this write finished.
        let Some(ok) = sent else { return };
        queued.fetch_sub(n, Ordering::SeqCst);
        if !ok || is_close {
            return;
        }
    }
}

/// tungstenite's read error for a message or frame over the size limit.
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

/// The close the reader sends when the server shuts down, the actor is gone (D-072: one ending
/// normally queued its own close first, and the writer ends at the first close) or the share link
/// is revoked (D-079).
async fn ended(shutdown: &Shutdown, conn: &Conn) -> Refusal {
    tokio::select! {
        biased;
        _ = shutdown.wait() => (CLOSE_GOING_AWAY, SHUTTING_DOWN),
        _ = conn.doc.closed() => (CLOSE_INTERNAL, SERVER_ERROR),
        _ = conn.revoke.cancelled() => (CLOSE_TRY_AGAIN, ACCESS_CHANGED),
    }
}

/// Reads the socket until it ends. A frame is forwarded to the document with its in-flight
/// permits, which are taken before the next read (D-071.1); read-only sockets' frames are dropped.
/// A message over the limit is closed 1009 (here, or by the transport's capacity error). Nothing is
/// forwarded after any close, and the reader returns at the writer's close deadline (D-075) unless
/// the peer ends first.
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
            (code, reason) = ended(&shutdown, conn), if !c.stopped => {
                close(&mut c, code, reason);
                continue;
            }
            changed = close_at.changed(), if c.watching => {
                c.on_watch(changed, &mut close_at);
                continue;
            }
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => return false,
            msg = stream.next() => msg,
        };
        conn.heard.store(true, Ordering::Relaxed);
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
            // v2 reads a binary message as UTF-8 text; v3 keeps the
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
                (code, reason) = ended(&shutdown, conn) => {
                    close(&mut c, code, reason);
                    break None;
                }
                changed = close_at.changed(), if c.watching => {
                    c.on_watch(changed, &mut close_at);
                    if c.stopped {
                        break None;
                    }
                }
                p = take_permits(conn, collab.ledger(), collab.limits(), charge_len) => break Some(p),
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
/// socket is read until it ends, then leaves its document (Detach) and presence.
pub(crate) async fn run_socket<S, M>(socket: S, collab: Collab, decision: Result<Accepted, Refusal>)
where
    S: Stream<Item = Result<Message, axum::Error>> + Sink<M> + Send + 'static,
    <S as Sink<M>>::Error: Send,
    M: From<Message> + From<SyncText> + From<SyncBinary> + Send + 'static,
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
            if conn.wire == Wire::V2 {
                // Counted in production before v2 is removed. No names or ids.
                tracing::info!("Yjs: a protocol v2 socket connected");
            }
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
                // Hold it open a while.
                tokio::time::sleep(CLOSE_LINGER).await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
