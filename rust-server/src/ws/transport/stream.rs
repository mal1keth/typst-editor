//! `WsSocket`: a tokio-tungstenite socket seen as the `Stream` of axum `Message`s that
//! `run_socket` reads (the `Sink` half is sink.rs). Plain conversions, as axum's own
//! `WebSocket` makes them (axum 0.8.9 extract/ws.rs `from_tungstenite`, MIT); each delivered
//! data message marks the connection's partial bytes as consumed (D-101). Control frames may
//! come between a message's fragments, so they never do (D-121.1): they only take their own
//! bytes off the partial count.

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

/// A control frame's bytes on the wire (a client's: 2 header bytes, as control payloads are
/// under 126 bytes, and a 4-byte mask); `None` for a data message.
fn control_frame_bytes(m: &TsMessage) -> Option<u64> {
    let payload = match m {
        TsMessage::Text(_) | TsMessage::Binary(_) | TsMessage::Frame(_) => return None,
        TsMessage::Ping(b) | TsMessage::Pong(b) => b.len(),
        TsMessage::Close(Some(c)) => 2 + c.reason.len(),
        TsMessage::Close(None) => 0,
    };
    Some(6 + payload as u64)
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
                    match control_frame_bytes(&m) {
                        None => self.counters.mark_delivered(),
                        Some(n) => self.counters.skip_control(n),
                    }
                    if let Some(m) = from_tungstenite(m) {
                        return Poll::Ready(Some(Ok(m)));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws::transport::io::CountingIo;
    use crate::ws::transport::partial::{Clock, PartialBudget, PartialLimits};
    use futures_util::StreamExt;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use tokio::io::AsyncWriteExt;
    use tokio_tungstenite::tungstenite::protocol::Role;

    const KIB: usize = 1024;

    /// A masked client frame (a zero mask: the payload goes as is).
    fn frame(first: u8, payload: &[u8]) -> Vec<u8> {
        let mut f = vec![first];
        match payload.len() {
            n if n < 126 => f.push(0x80 | n as u8),
            n if n < 65536 => {
                f.push(0x80 | 126);
                f.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                f.push(0x80 | 127);
                f.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        f.extend_from_slice(&[0, 0, 0, 0]);
        f.extend_from_slice(payload);
        f
    }

    /// D-121.1 (H1): a control frame between a message's fragments leaves its partial bytes,
    /// its draws and its stall window as they were.
    #[tokio::test]
    async fn h1_control_frames_between_fragments_never_count_as_delivery() {
        for control in [0x89u8, 0x8A] {
            let offset = Arc::new(Mutex::new(Duration::ZERO));
            let base = Instant::now();
            let o = offset.clone();
            let clock: Clock = Arc::new(move || base + *o.lock().unwrap());
            let budget = PartialBudget::with_clock(PartialLimits::DEFAULT, clock);
            let (a, mut b) = tokio::io::duplex(1024 * KIB);
            let counters = IoCounters::new();
            let io = CountingIo::new(a, counters.clone(), budget.gate("1.2.3.4"));
            let ws = WebSocketStream::from_raw_socket(io, Role::Server, None).await;
            let mut sock = WsSocket::new(ws, counters.clone());

            // A non-final binary fragment of 200 KiB, then a ping (or pong).
            b.write_all(&frame(0x02, &vec![7u8; 200 * KIB])).await.unwrap();
            b.write_all(&frame(control, b"hi")).await.unwrap();
            let m = tokio::time::timeout(Duration::from_secs(5), sock.next()).await.unwrap();
            assert!(matches!(m, Some(Ok(Message::Ping(_) | Message::Pong(_)))), "{m:?}");
            assert!(counters.partial() >= 200 * KIB as u64, "partial {} after a control frame", counters.partial());
            let (process, _) = budget.used("1.2.3.4");
            assert!(process >= 2 * 64 * KIB as u64, "the fragment's draws are kept ({process})");

            // The stall window still runs: 31 s with nothing more drops the socket.
            let idle = tokio::time::timeout(Duration::from_millis(50), sock.next()).await;
            assert!(idle.is_err(), "nothing more arrives: {idle:?}");
            *offset.lock().unwrap() += Duration::from_secs(31);
            let m = tokio::time::timeout(Duration::from_secs(5), sock.next()).await;
            assert!(matches!(m, Ok(Some(Err(_)))), "the stalled fragment is dropped: {m:?}");
        }
    }

    /// Control frames between messages are not partial bytes (an idle socket that pings lives).
    #[tokio::test]
    async fn h1_control_frames_between_messages_leave_nothing_partial() {
        let budget = PartialBudget::new();
        let (a, mut b) = tokio::io::duplex(64 * KIB);
        let counters = IoCounters::new();
        let io = CountingIo::new(a, counters.clone(), budget.gate("1.2.3.4"));
        let ws = WebSocketStream::from_raw_socket(io, Role::Server, None).await;
        let mut sock = WsSocket::new(ws, counters.clone());
        b.write_all(&frame(0x82, b"one")).await.unwrap();
        let m = sock.next().await;
        assert!(matches!(m, Some(Ok(Message::Binary(_)))));
        for _ in 0..3 {
            b.write_all(&frame(0x89, b"ping")).await.unwrap();
            let m = sock.next().await;
            assert!(matches!(m, Some(Ok(Message::Ping(_)))));
            assert_eq!(counters.partial(), 0);
        }
    }
}
