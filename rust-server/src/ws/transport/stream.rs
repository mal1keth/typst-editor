//! `WsSocket`: a tokio-tungstenite socket seen as the `Stream` of axum `Message`s that
//! `run_socket` reads (the `Sink` half is sink.rs). Plain conversions, as axum's own
//! `WebSocket` makes them (axum 0.8.9 extract/ws.rs `from_tungstenite`, MIT); each delivered
//! message marks the connection's partial bytes as consumed (D-101).

use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes};
use bytes::Bytes;
use futures_util::Stream;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::Message as TsMessage;
use tokio_tungstenite::WebSocketStream;

use super::io::IoCounters;

/// One upgraded socket and its byte counters.
pub(crate) struct WsSocket<T> {
    pub(super) inner: WebSocketStream<T>,
    // SWARM-PATCH(R4-T3): sink.rs (D-102) reads the counters and keeps its write state here.
    pub(super) counters: Arc<IoCounters>,
    pub(super) out: super::sink::Outgoing,
}

impl<T> WsSocket<T> {
    pub(crate) fn new(inner: WebSocketStream<T>, counters: Arc<IoCounters>) -> WsSocket<T> {
        WsSocket { inner, counters, out: Default::default() }
    }
}

/// tungstenite's text as axum's (validated again: the two types share no public constructor).
fn text(t: tokio_tungstenite::tungstenite::Utf8Bytes) -> Message {
    let b = Bytes::from(t);
    match Utf8Bytes::try_from(b.clone()) {
        Ok(t) => Message::Text(t),
        Err(_) => Message::Binary(b),
    }
}

/// axum's `Message::from_tungstenite`; raw `Frame`s are skipped, as axum does.
fn from_tungstenite(m: TsMessage) -> Option<Message> {
    Some(match m {
        TsMessage::Text(t) => text(t),
        TsMessage::Binary(b) => Message::Binary(b),
        TsMessage::Ping(b) => Message::Ping(b),
        TsMessage::Pong(b) => Message::Pong(b),
        TsMessage::Close(Some(c)) => {
            let reason = match text(c.reason) {
                Message::Text(t) => t,
                _ => Utf8Bytes::from_static(""),
            };
            Message::Close(Some(CloseFrame { code: c.code.into(), reason }))
        }
        TsMessage::Close(None) => Message::Close(None),
        TsMessage::Frame(_) => return None,
    })
}

impl<T: AsyncRead + AsyncWrite + Unpin> Stream for WsSocket<T> {
    type Item = Result<Message, axum::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        // SWARM-PATCH(R4-T3): a stalled write (D-102) drops the connection: the reader ends too.
        if self.out.failed() {
            return Poll::Ready(Some(Err(super::sink::stalled())));
        }
        loop {
            match Pin::new(&mut self.inner).poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => return Poll::Ready(None),
                Poll::Ready(Some(Err(e))) => return Poll::Ready(Some(Err(axum::Error::new(e)))),
                Poll::Ready(Some(Ok(m))) => {
                    self.counters.mark_delivered();
                    if let Some(m) = from_tungstenite(m) {
                        return Poll::Ready(Some(Ok(m)));
                    }
                }
            }
        }
    }
}
