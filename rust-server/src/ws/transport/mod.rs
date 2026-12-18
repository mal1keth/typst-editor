//! Our own WebSocket transport for `/ws/yjs` (D-101, D-102), in place of axum's
//! `WebSocketUpgrade`, which has no hook into the connection's IO.
//!
//! The handler makes axum's handshake checks, runs `prepare` (authorization) before it answers,
//! answers 101 itself and, on upgrade, runs `run_socket` over a tokio-tungstenite socket on a
//! `CountingIo` with a per-permission `WebSocketConfig` (readers 256 KiB, writers 8 MiB; a 16
//! KiB read buffer; no write buffering). R4-T1a counts bytes and enforces nothing new beyond
//! the reader's size limits: caps.rs (T1b), partial.rs (T2) and sink.rs (T3) build on it.

pub mod caps;
pub mod io;
pub mod partial;
pub mod sink;
pub mod stream;

use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::{ConnectInfo, OriginalUri, Request, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Version};
use axum::response::{IntoResponse, Response};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::WebSocketStream;

use self::caps::SocketCaps;
use self::io::{CountingIo, IoCounters};
use self::partial::PartialBudget;
use self::stream::WsSocket;
use super::route;
use super::types::Permission;
use crate::security::rate_limit::client_ip;
use crate::state::AppState;

/// D-101 `YJS_READER_MAX_MESSAGE_BYTES` (the default of `Limits::reader_max_message_bytes`): a read-only socket's max message and frame (above
/// shared row protocol.test.ts's 70 KiB reader frame).
#[cfg(test)]
pub(crate) const READER_MAX_MESSAGE_BYTES: usize = 256 * 1024;

/// D-102 `YJS_WS_READ_BUFFER_BYTES`: tungstenite's read buffer (its default is 128 KiB).
#[cfg(test)]
pub(crate) const WS_READ_BUFFER_BYTES: usize = 16 * 1024;

/// D-102: tungstenite's write buffer; 0 writes each message out at once.
pub(crate) const WS_WRITE_BUFFER_BYTES: usize = 0;

/// The transport state shared by every socket, built once in `Collab`.
#[derive(Debug, Default)]
pub(crate) struct Shared {
    pub caps: SocketCaps,
    pub partial: PartialBudget,
}

impl Shared {
    /// The caps and the partial budget with `Limits`' numbers.
    pub(crate) fn with_limits(l: &super::limits::Limits) -> Shared {
        Shared {
            caps: SocketCaps::with_limits(caps::CapLimits {
                per_ip: l.max_sockets_per_ip,
                per_identity: l.max_sockets_per_identity,
                per_project: l.max_sockets_per_project,
                overhead_bytes: l.socket_overhead_bytes,
            }),
            partial: PartialBudget::with_limits(partial::PartialLimits::from_limits(l)),
        }
    }
}

/// The socket's `WebSocketConfig`, known before the upgrade: writers (Write, Admin, Owner) get
/// `writer_max` (8 MiB, H5); readers and refused sockets get `READER_MAX_MESSAGE_BYTES`.
#[cfg(test)]
pub(crate) fn ws_config(permission: Option<Permission>, writer_max: usize) -> WebSocketConfig {
    ws_config_with(permission, READER_MAX_MESSAGE_BYTES, WS_READ_BUFFER_BYTES, writer_max)
}

/// `ws_config` with the process's `Limits` (`YJS_READER_MAX_MESSAGE_BYTES`, `YJS_WS_READ_BUFFER_BYTES`).
fn ws_config_with(permission: Option<Permission>, reader_max: usize, read_buffer: usize, writer_max: usize) -> WebSocketConfig {
    let max = match permission {
        Some(Permission::Write | Permission::Admin | Permission::Owner) => writer_max,
        Some(Permission::Read) | None => reader_max,
    };
    WebSocketConfig::default()
        .read_buffer_size(read_buffer)
        .write_buffer_size(WS_WRITE_BUFFER_BYTES)
        .max_message_size(Some(max))
        .max_frame_size(Some(max))
}

/// D-104: shared link identities (`links:…` writers, `read:link:…` readers).
fn is_shared_identity(identity: &str) -> bool {
    identity.starts_with("links:") || identity.starts_with("read:link:")
}

// ── Handshake checks, copied from axum 0.8.9 extract/ws.rs:449-496 (MIT, the axum authors):
// the same checks in the same order, with the same statuses and bodies. HTTP/2's `:protocol`
// check is left out, as in axum without its `http2` feature (ours).

fn reject(status: StatusCode, body: &'static str) -> Response {
    (status, body).into_response()
}

fn header_eq(headers: &HeaderMap, key: HeaderName, value: &'static str) -> bool {
    if let Some(header) = headers.get(&key) {
        header.as_bytes().eq_ignore_ascii_case(value.as_bytes())
    } else {
        false
    }
}

fn header_contains(headers: &HeaderMap, key: HeaderName, value: &'static str) -> bool {
    let header = if let Some(header) = headers.get(&key) {
        header
    } else {
        return false;
    };

    if let Ok(header) = std::str::from_utf8(header.as_bytes()) {
        header.to_ascii_lowercase().contains(value)
    } else {
        false
    }
}

/// axum's `WebSocketUpgrade::from_request_parts`: the client's `Sec-WebSocket-Key` (None over
/// HTTP/2) and the connection's upgrade, or axum's rejection.
#[allow(clippy::result_large_err)]
fn handshake(parts: &mut Parts) -> Result<(Option<HeaderValue>, OnUpgrade), Response> {
    let sec_websocket_key = if parts.version <= Version::HTTP_11 {
        if parts.method != Method::GET {
            return Err(reject(StatusCode::METHOD_NOT_ALLOWED, "Request method must be `GET`"));
        }

        if !header_contains(&parts.headers, header::CONNECTION, "upgrade") {
            return Err(reject(StatusCode::BAD_REQUEST, "Connection header did not include 'upgrade'"));
        }

        if !header_eq(&parts.headers, header::UPGRADE, "websocket") {
            return Err(reject(StatusCode::BAD_REQUEST, "`Upgrade` header did not include 'websocket'"));
        }

        Some(
            parts
                .headers
                .get(header::SEC_WEBSOCKET_KEY)
                .ok_or_else(|| reject(StatusCode::BAD_REQUEST, "`Sec-WebSocket-Key` header missing"))?
                .clone(),
        )
    } else {
        if parts.method != Method::CONNECT {
            return Err(reject(StatusCode::METHOD_NOT_ALLOWED, "Request method must be `CONNECT`"));
        }

        None
    };

    if !header_eq(&parts.headers, header::SEC_WEBSOCKET_VERSION, "13") {
        return Err(reject(StatusCode::BAD_REQUEST, "`Sec-WebSocket-Version` header did not include '13'"));
    }

    let on_upgrade = parts.extensions.remove::<OnUpgrade>().ok_or_else(|| {
        reject(
            StatusCode::UPGRADE_REQUIRED,
            "WebSocket request couldn't be upgraded since no upgrade state was present",
        )
    })?;

    Ok((sec_websocket_key, on_upgrade))
}

/// axum's `on_upgrade` answer: 101 with the accept key over HTTP/1.1, an empty 200 over HTTP/2.
fn switching(sec_websocket_key: Option<&HeaderValue>) -> Response {
    match sec_websocket_key {
        Some(key) => {
            let accept = derive_accept_key(key.as_bytes());
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
            let h = response.headers_mut();
            h.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
            h.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
            if let Ok(v) = HeaderValue::from_str(&accept) {
                h.insert(header::SEC_WEBSOCKET_ACCEPT, v);
            }
            response
        }
        None => Response::new(Body::empty()),
    }
}

/// `GET /ws/yjs/{project_id}/{*rest}` (H1): axum's handshake checks, then `prepare` and the
/// socket caps, then 101; the socket's limits follow its permission (D-101; H5's 8 MiB for
/// writers). The client IP is `client_ip` over ConnectInfo (D-022).
pub(crate) async fn upgrade(State(state): State<AppState>, OriginalUri(uri): OriginalUri, req: Request) -> Response {
    let (mut parts, _body) = req.into_parts();
    let (key, on_upgrade) = match handshake(&mut parts) {
        Ok(ok) => ok,
        Err(rejection) => return rejection,
    };
    let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    let ip = client_ip(&parts.headers, peer, &state.config.trusted_proxies);
    let collab = state.collab.clone();
    let shared = collab.inner.transport.clone();
    let decision = route::prepare(&state, uri.path(), uri.query(), &parts.headers, peer).await;
    let mut slot = None;
    let decision = decision.and_then(|a| {
        let identity = &a.auth.identity;
        slot = Some(shared.caps.admit(&ip, identity, is_shared_identity(identity), &a.project_id)?);
        Ok(a)
    });
    let l = collab.limits();
    let config = ws_config_with(
        decision.as_ref().ok().map(|a| a.auth.permission),
        l.reader_max_message_bytes,
        l.ws_read_buffer_bytes,
        collab.limits().max_message_bytes);
    // SWARM-PATCH(R4-T2): Shared::new() has no ledger; D-101's steps are charged to the process's.
    shared.partial.attach_ledger(collab.ledger());
    shared.caps.attach_ledger(collab.ledger());
    // D-134.2: the partial budget keys IPv6 by its /56 (everything else keeps the /64).
    let gate = shared.partial.gate(&partial::partial_ip_key(&ip));
    tokio::spawn(async move {
        let Ok(upgraded) = on_upgrade.await else { return };
        let counters = IoCounters::new();
        let io = CountingIo::new(TokioIo::new(upgraded), counters.clone(), gate);
        let socket = WebSocketStream::from_raw_socket(io, Role::Server, Some(config)).await;
        // The socket's place in the caps is held until it ends.
        let _slot = slot;
        let mut socket = WsSocket::new(socket, counters);
        socket.out = sink::Outgoing::from_limits(collab.limits());
        route::run_socket(socket, collab, decision).await;
    });
    switching(key.as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use std::sync::Arc;
    use tokio_tungstenite::tungstenite::Message as TsMessage;

    async fn body_text(r: Response) -> String {
        let b = http_body_util::BodyExt::collect(r.into_body()).await.unwrap().to_bytes();
        String::from_utf8(b.to_vec()).unwrap()
    }

    fn parts(method: Method, headers: &[(&str, &str)]) -> Parts {
        let mut b = axum::http::Request::builder().method(method).uri("/ws/yjs/p/main.typ?v=2");
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        b.body(()).unwrap().into_parts().0
    }

    const UPGRADE: [(&str, &str); 4] = [
        ("connection", "keep-alive, Upgrade"),
        ("upgrade", "WebSocket"),
        ("sec-websocket-version", "13"),
        ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
    ];

    #[tokio::test]
    async fn handshake_rejections_are_axums() {
        let without = |name: &str| UPGRADE.iter().copied().filter(|(k, _)| *k != name).collect::<Vec<_>>();
        type Case<'a> = (Method, Vec<(&'a str, &'a str)>, StatusCode, &'a str);
        let cases: Vec<Case> = vec![
            (Method::GET, vec![], StatusCode::BAD_REQUEST, "Connection header did not include 'upgrade'"),
            (Method::POST, UPGRADE.to_vec(), StatusCode::METHOD_NOT_ALLOWED, "Request method must be `GET`"),
            (Method::GET, without("upgrade"), StatusCode::BAD_REQUEST, "`Upgrade` header did not include 'websocket'"),
            (Method::GET, without("sec-websocket-key"), StatusCode::BAD_REQUEST, "`Sec-WebSocket-Key` header missing"),
            (
                Method::GET,
                without("sec-websocket-version"),
                StatusCode::BAD_REQUEST,
                "`Sec-WebSocket-Version` header did not include '13'",
            ),
            // Every header right, but no connection to upgrade (as in a oneshot request).
            (
                Method::GET,
                UPGRADE.to_vec(),
                StatusCode::UPGRADE_REQUIRED,
                "WebSocket request couldn't be upgraded since no upgrade state was present",
            ),
        ];
        for (method, headers, status, body) in cases {
            let mut p = parts(method.clone(), &headers);
            let r = handshake(&mut p).err().unwrap_or_else(|| panic!("{method} {headers:?} passed"));
            assert_eq!(r.status(), status, "{method} {headers:?}");
            assert_eq!(body_text(r).await, body, "{method} {headers:?}");
        }
    }

    #[test]
    fn the_answer_is_101_with_the_rfc_accept_key() {
        let r = switching(Some(&HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ==")));
        assert_eq!(r.status(), StatusCode::SWITCHING_PROTOCOLS);
        assert_eq!(r.headers()[header::SEC_WEBSOCKET_ACCEPT], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
        assert_eq!(r.headers()[header::CONNECTION], "upgrade");
        assert_eq!(r.headers()[header::UPGRADE], "websocket");
        assert!(r.headers().get(header::SEC_WEBSOCKET_PROTOCOL).is_none());
    }

    #[test]
    fn the_config_follows_the_permission() {
        const MIB8: usize = 8 * 1024 * 1024;
        for (p, max) in [
            (None, READER_MAX_MESSAGE_BYTES),
            (Some(Permission::Read), READER_MAX_MESSAGE_BYTES),
            (Some(Permission::Write), MIB8),
            (Some(Permission::Admin), MIB8),
            (Some(Permission::Owner), MIB8),
        ] {
            let c = ws_config(p, MIB8);
            assert_eq!((c.max_message_size, c.max_frame_size), (Some(max), Some(max)), "{p:?}");
            assert_eq!((c.read_buffer_size, c.write_buffer_size), (16 * 1024, 0), "{p:?}");
        }
        assert_eq!(READER_MAX_MESSAGE_BYTES, 256 * 1024);
        assert!(is_shared_identity("links:u1:l1") && is_shared_identity("read:link:l1"));
        assert!(!is_shared_identity("user:u1") && !is_shared_identity("read:user:u1"));
    }

    /// A server `WsSocket` over `CountingIo` with `permission`'s config, and its client.
    async fn pair(
        permission: Permission,
    ) -> (WsSocket<CountingIo<tokio::io::DuplexStream>>, WebSocketStream<tokio::io::DuplexStream>, Arc<IoCounters>) {
        let (a, b) = tokio::io::duplex(64 * 1024);
        let counters = IoCounters::new();
        let io = CountingIo::new(a, counters.clone(), PartialBudget::new().gate("1.2.3.4"));
        let cfg = ws_config(Some(permission), 8 * 1024 * 1024);
        let server = WebSocketStream::from_raw_socket(io, Role::Server, Some(cfg)).await;
        let client = WebSocketStream::from_raw_socket(b, Role::Client, None).await;
        (WsSocket::new(server, counters.clone()), client, counters)
    }

    #[tokio::test]
    async fn a_readers_300_kib_frame_fails_the_read_for_size() {
        let (mut server, mut client, _) = pair(Permission::Read).await;
        let send = tokio::spawn(async move {
            let _ = client.send(TsMessage::text("y".repeat(300 * 1024))).await;
            client
        });
        let err = server.next().await.unwrap().unwrap_err();
        // route.rs's `is_capacity_error` (H5's 1009) reads this text.
        assert!(err.to_string().starts_with("Space limit exceeded"), "{err}");
        drop(server);
        let _ = send.await;
    }

    #[tokio::test]
    async fn a_reader_gets_70_kib_and_a_writer_exactly_8_mib_and_the_counters_count() {
        let (mut server, mut client, counters) = pair(Permission::Read).await;
        let send = tokio::spawn(async move {
            client.send(TsMessage::text("y".repeat(70 * 1024))).await.unwrap();
            client
        });
        match server.next().await.unwrap().unwrap() {
            axum::extract::ws::Message::Text(t) => assert_eq!(t.len(), 70 * 1024),
            m => panic!("{m:?}"),
        }
        let mut client = send.await.unwrap();
        // A masked 70 KiB frame: 70 KiB of payload, 8 bytes of length and 4 of mask, 2 of header.
        assert_eq!(counters.read(), 70 * 1024 + 14);
        assert_eq!(counters.partial(), 0);
        // SWARM-PATCH(R6-S): `WsSocket` sinks `Outbound` now (D-121.4's shared sync).
        server.send(sink::Outbound::Msg(axum::extract::ws::Message::Text("hi".into()))).await.unwrap();
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text("hi"));
        assert_eq!(counters.written(), 4);

        let (mut server, mut client, counters) = pair(Permission::Owner).await;
        let max = 8 * 1024 * 1024;
        let send = tokio::spawn(async move {
            client.send(TsMessage::binary(vec![b'x'; max])).await.unwrap();
            client
        });
        match server.next().await.unwrap().unwrap() {
            axum::extract::ws::Message::Binary(b) => assert_eq!(b.len(), max),
            m => panic!("{m:?}"),
        }
        assert_eq!(counters.read(), max as u64 + 14);
        drop(send.await.unwrap());
    }
}
