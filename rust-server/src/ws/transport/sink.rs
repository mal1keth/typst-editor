//! `WsSocket` as the `Sink` of axum `Message`s that `run_socket`'s writer feeds. Plain
//! conversions, as axum's own `WebSocket` makes them (axum 0.8.9 extract/ws.rs
//! `into_tungstenite`, MIT). T3 adds D-102's fragmented writes here.

use std::pin::Pin;
use std::task::{Context, Poll};

use axum::extract::ws::{Message, Utf8Bytes};
use bytes::Bytes;
use futures_util::Sink;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Message as TsMessage, Utf8Bytes as TsUtf8Bytes};

use super::stream::WsSocket;

/// axum's text as tungstenite's (validated again: the two types share no public constructor).
fn text(t: Utf8Bytes) -> TsUtf8Bytes {
    TsUtf8Bytes::try_from(Bytes::from(t)).unwrap_or_else(|_| TsUtf8Bytes::from_static(""))
}

/// axum's `Message::into_tungstenite`.
fn into_tungstenite(m: Message) -> TsMessage {
    match m {
        Message::Text(t) => TsMessage::Text(text(t)),
        Message::Binary(b) => TsMessage::Binary(b),
        Message::Ping(b) => TsMessage::Ping(b),
        Message::Pong(b) => TsMessage::Pong(b),
        Message::Close(Some(c)) => {
            TsMessage::Close(Some(CloseFrame { code: CloseCode::from(c.code), reason: text(c.reason) }))
        }
        Message::Close(None) => TsMessage::Close(None),
    }
}

impl<T: AsyncRead + AsyncWrite + Unpin> Sink<Message> for WsSocket<T> {
    type Error = axum::Error;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_ready(cx).map_err(axum::Error::new)
    }

    fn start_send(mut self: Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
        Pin::new(&mut self.inner).start_send(into_tungstenite(item)).map_err(axum::Error::new)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_flush(cx).map_err(axum::Error::new)
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Pin::new(&mut self.inner).poll_close(cx).map_err(axum::Error::new)
    }
}
