//! The `/ws/yjs/{project_id}/{*rest}` upgrade and the socket task (H1-H6, O4, L1; plan §2.1).
//!
//! Translated from Node v2's yjs-route.ts (`registerYjsRoute` yr:26-79, the 8 MiB cap yr:85-94)
//! and the connect and close parts of yjs-server.ts's `handleYjsConnection` (ys:720-736,
//! :796-798, :800-807, :918-934), with Phase C's connect budget (PY:607-612): a writer whose
//! identity fails `admit_connect` is refused after auth and before `Collab::open`.
//!
//! Every refusal before attach is an upgrade followed by a close, never an HTTP error (D-034).
//! The socket task forwards frames to the document actor as `DocCmd::Frame` and writes the
//! actor's `Out`s; the writer keeps `queued` (bytes handed to it and not yet written).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocketUpgrade};
use axum::extract::{OriginalUri, State};
use axum::http::HeaderMap;
use axum::response::Response;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use tokio::sync::mpsc;

use super::authorize::{authorize_ws, WsAuth};
use super::budget::BudgetRefusal;
use super::protocol::{
    CLOSE_GOING_AWAY, CLOSE_POLICY, CLOSE_TOO_BIG, CLOSE_TRY_AGAIN, MESSAGE_TOO_BIG, OUT_OF_DATE, SEND_BUFFER_FULL,
    SHUTTING_DOWN, SLOW_DOWN, UNAUTHORIZED,
};
use super::sessions::session_keys;
use super::types::{ConnInit, DocCmd, FramePermit, Out, Permission};
use super::Collab;
use crate::http::cookies::get_cookie;
use crate::security::paths::decode_path_tail;
use crate::state::AppState;

/// `YJS_PROTOCOL_VERSION`: what `?v=` must be (H2).
const PROTOCOL_VERSION: &str = "2";

/// How long a refused socket waits for the client's answer to its close.
const CLOSE_LINGER: Duration = Duration::from_secs(2);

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
/// `authorize_ws` (H4); an error there denies, as Node's catch does.
pub(crate) async fn prepare(state: &AppState, path: &str, query: Option<&str>, headers: &HeaderMap) -> Result<Accepted, Refusal> {
    let query = query.unwrap_or("");
    if query_param(query, "v").as_deref() != Some(PROTOCOL_VERSION) {
        return Err((CLOSE_POLICY, OUT_OF_DATE));
    }
    let unauthorized = (CLOSE_POLICY, UNAUTHORIZED);
    let (project_raw, tail_raw) = split_target(path).ok_or(unauthorized)?;
    let project_id = decode_path_tail(project_raw).map_err(|_| unauthorized)?;
    let file_path = decode_path_tail(tail_raw).map_err(|_| unauthorized)?;
    let token = get_cookie(headers, "token").filter(|t| !t.is_empty()).or_else(|| query_param(query, "token"));
    let share_token = query_param(query, "shareToken");
    let projects_dir = state.storage.projects_dir();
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
        Ok(Some(auth)) => Ok(Accepted { project_id, file_path, auth, session: query_param(query, "session") }),
        Ok(None) => Err(unauthorized),
        Err(e) => {
            tracing::error!("WebSocket authorization failed: {e}");
            Err(unauthorized)
        }
    }
}

/// `GET /ws/yjs/{project_id}/{*rest}` (H1). Messages and frames over 8 MiB fail the read (H5).
pub(crate) async fn upgrade(
    State(state): State<AppState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let max = state.collab.limits().max_message_bytes;
    let decision = prepare(&state, uri.path(), uri.query(), &headers).await;
    let collab = state.collab.clone();
    ws.max_message_size(max).max_frame_size(max).on_upgrade(move |socket| run_socket(socket, collab, decision))
}

/// A socket attached to its document.
struct Conn {
    id: u64,
    project_id: String,
    permission: Permission,
    doc: mpsc::UnboundedSender<DocCmd>,
}

/// After the route's checks: the shutdown close (§2.7), the connect budget for writers
/// (PY:607-612), session keys (H6), `Collab::open` (O1-O4), then presence (ys:796-798).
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
    if a.auth.permission != Permission::Read {
        match collab.budgets().admit_connect(&a.auth.identity) {
            Ok(()) => {}
            Err(BudgetRefusal::SlowDown) => return Err((CLOSE_TRY_AGAIN, SLOW_DOWN)),
            Err(BudgetRefusal::Stop) => return Err((CLOSE_POLICY, SLOW_DOWN)),
        }
    }
    let user_id = a.auth.user.as_ref().map(|u| u.user_id.as_str());
    let (seq_key, owner_sid) = session_keys(user_id, a.session.as_deref());
    let id = collab.next_conn_id();
    let init = ConnInit {
        id,
        out: out.clone(),
        queued: queued.clone(),
        permission: a.auth.permission,
        user: a.auth.user.clone(),
        identity: a.auth.identity.clone(),
        seq_key,
        owner_sid,
    };
    let doc = collab.open(&a.project_id, &a.file_path, init).await?;
    collab.presence().join(&a.project_id, id, a.auth.user, out.clone(), queued.clone());
    Ok(Conn { id, project_id: a.project_id, permission: a.auth.permission, doc })
}

/// Drains the socket's `Out`s: a text is written, then its bytes leave `queued`; a close is
/// written and ends the writer.
async fn write_loop<S>(mut sink: S, mut rx: mpsc::UnboundedReceiver<Out>, queued: Arc<AtomicUsize>)
where
    S: Sink<Message> + Unpin,
{
    while let Some(item) = rx.recv().await {
        match item {
            Out::Text(text) => {
                let n = text.len();
                let sent = sink.send(Message::Text(text.as_ref().into())).await;
                queued.fetch_sub(n, Ordering::SeqCst);
                if sent.is_err() {
                    break;
                }
            }
            Out::Close(code, reason) => {
                let _ = sink.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await;
                break;
            }
        }
    }
}

/// tungstenite's read error for a message or frame over the size limit (H5, D-034).
fn is_capacity_error(e: &axum::Error) -> bool {
    e.to_string().starts_with("Space limit exceeded")
}

/// Reads the socket until it ends. A frame is forwarded to the document as text (binary
/// frames are read as UTF-8, as `String(event.data)` does); read-only sockets' frames are
/// dropped (C1: not observable). A message over the limit is closed 1009 (ys:800-807, and the
/// transport's capacity error); shutdown closes 1001. Nothing is forwarded after a close.
/// True when the transport failed the read for size: the stream cannot be read any more.
async fn read_loop<S>(stream: &mut S, collab: &Collab, conn: &Conn, out: &mpsc::UnboundedSender<Out>) -> bool
where
    S: Stream<Item = Result<Message, axum::Error>> + Unpin,
{
    let max = collab.limits().max_message_bytes;
    let shutdown = collab.deps().shutdown.clone();
    let mut closing = false;
    loop {
        let msg = tokio::select! {
            msg = stream.next() => msg,
            _ = shutdown.wait(), if !closing => {
                let _ = out.send(Out::Close(CLOSE_GOING_AWAY, SHUTTING_DOWN.into()));
                closing = true;
                continue;
            }
        };
        let text = match msg {
            None => return false,
            Some(Err(e)) => {
                let too_big = is_capacity_error(&e);
                if too_big && !closing {
                    let _ = out.send(Out::Close(CLOSE_TOO_BIG, MESSAGE_TOO_BIG.into()));
                }
                return too_big;
            }
            Some(Ok(Message::Text(t))) => t.as_str().to_owned(),
            Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
            Some(Ok(_)) => continue,
        };
        if closing {
            continue;
        }
        if text.len() > max {
            let _ = out.send(Out::Close(CLOSE_TOO_BIG, MESSAGE_TOO_BIG.into()));
            closing = true;
            continue;
        }
        if conn.permission == Permission::Read {
            continue;
        }
        let _ = conn.doc.send(DocCmd::Frame { conn_id: conn.id, text, permit: FramePermit::default() });
    }
}

/// One socket, from open to close. A refusal is a close with nothing before it; an attached
/// socket is read until it ends, then leaves its document (Detach) and presence (L1).
pub(crate) async fn run_socket<S>(socket: S, collab: Collab, decision: Result<Accepted, Refusal>)
where
    S: Stream<Item = Result<Message, axum::Error>> + Sink<Message> + Send + 'static,
    <S as Sink<Message>>::Error: Send,
{
    let (sink, mut stream) = socket.split();
    let (out, rx) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    let writer = tokio::spawn(write_loop(sink, rx, queued.clone()));
    match connect(&collab, decision, &out, &queued).await {
        Err((code, reason)) => {
            let _ = out.send(Out::Close(code, reason.into()));
            drop(out);
            let _ = writer.await;
            // Let the client answer the close, so it sees a clean one.
            let _ = tokio::time::timeout(CLOSE_LINGER, async { while stream.next().await.is_some() {} }).await;
        }
        Ok(conn) => {
            let too_big = read_loop(&mut stream, &collab, &conn, &out).await;
            let _ = conn.doc.send(DocCmd::Detach { conn_id: conn.id });
            collab.presence().leave(&conn.project_id, conn.id);
            drop(out);
            drop(conn);
            let _ = writer.await;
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
