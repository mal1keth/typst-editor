//! `WsSocket` as the `Sink` of `Outbound`s (axum `Message`s, and D-121.4's sync) that `run_socket`'s writer feeds. Plain
//! conversions, as axum's own `WebSocket` makes them (axum 0.8.9 extract/ws.rs
//! `into_tungstenite`, MIT), plus D-102's write side:
//! - a text over `FRAGMENT_BYTES` goes out as one Text frame and Continue frames, split on
//!   UTF-8 char boundaries, each payload a `Bytes` slice of the shared message (never a copy);
//!   one frame is handed to tungstenite at a time, so a socket holds at most one fragment
//!   beyond the shared message;
//! - D-121.4 (H4): the connect sync (`Outbound::Sync`) is one Text message of three parts: the
//!   socket's head, the document's shared data and a static tail. Its frames never span two
//!   parts, so every frame of the shared data is a zero-copy slice of the document's `Arc<str>`;
//! - the write-stall rule: while output is pending, at least `STALL_MIN_BYTES` must be written
//!   per `STALL_WINDOW`, else the sink fails (and so does the stream: the connection is
//!   dropped without a close frame).

use std::collections::VecDeque;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::extract::ws::{Message, Utf8Bytes};
use bytes::Bytes;
use futures_util::Sink;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::{Instant, Sleep};
use tokio_tungstenite::tungstenite::protocol::frame::coding::{CloseCode, Data, OpCode};
use tokio_tungstenite::tungstenite::protocol::frame::Frame;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Message as TsMessage, Utf8Bytes as TsUtf8Bytes};

use super::stream::WsSocket;

/// D-102 `YJS_WS_FRAGMENT_BYTES`: texts over this go out fragmented; no fragment is larger.
pub(crate) const FRAGMENT_BYTES: usize = 32 * 1024;

/// D-102's write-stall window.
pub(crate) const STALL_WINDOW: Duration = Duration::from_secs(30);

/// D-102: what must be written per `STALL_WINDOW` while output is pending.
pub(crate) const STALL_MIN_BYTES: u64 = 16 * 1024;

/// The error of a stalled socket (its sink, and then its stream).
pub(crate) fn stalled() -> axum::Error {
    axum::Error::new(io::Error::new(io::ErrorKind::TimedOut, "write stalled (D-102)"))
}

/// An `Arc<str>` as the owner of a `Bytes`.
struct SharedText(Arc<str>);

impl AsRef<[u8]> for SharedText {
    fn as_ref(&self) -> &[u8] {
        self.0.as_bytes()
    }
}

/// `text` as axum's text without copying it: the bytes stay in the shared allocation.
pub(crate) fn shared_text(text: Arc<str>) -> Utf8Bytes {
    // A `str` is valid UTF-8, so this never falls back (the check reads, it doesn't copy).
    Utf8Bytes::try_from(Bytes::from_owner(SharedText(text))).unwrap_or_else(|_| Utf8Bytes::from_static(""))
}

/// The frames of one fragmented text: Text (FIN=0), then Continue frames, the last with FIN=1.
/// Each payload is a slice of one of the message's parts (`Bytes::slice`), at most `max` bytes,
/// cut on a char boundary; no frame spans two parts.
pub(crate) struct Fragments {
    /// What is left of each part, in order; never empty.
    parts: VecDeque<Bytes>,
    max: usize,
    first: bool,
    /// A Binary message: cut at any byte, first opcode Binary.
    binary: bool,
}

impl Fragments {
    /// `text` must be valid UTF-8; `max` at least 4 (one char).
    pub(crate) fn new(text: Bytes, max: usize) -> Fragments {
        Fragments::parts(vec![text], max)
    }

    /// One text made of `parts` (each valid UTF-8), in order.
    pub(crate) fn parts(parts: Vec<Bytes>, max: usize) -> Fragments {
        let mut parts: VecDeque<Bytes> = parts.into_iter().filter(|p| !p.is_empty()).collect();
        if parts.is_empty() {
            parts.push_back(Bytes::new());
        }
        Fragments { parts, max: max.max(4), first: true, binary: false }
    }

    /// One binary message made of `parts`, in order; cut at any byte.
    pub(crate) fn binary(parts: Vec<Bytes>, max: usize) -> Fragments {
        let mut f = Fragments::parts(parts, max.max(1));
        f.max = max.max(1);
        f.binary = true;
        f
    }

    /// The bytes not handed out yet.
    #[cfg(test)]
    pub(crate) fn remaining(&self) -> usize {
        self.parts.iter().map(Bytes::len).sum()
    }
}

impl Iterator for Fragments {
    type Item = Frame;

    fn next(&mut self) -> Option<Frame> {
        while self.parts.len() > 1 && self.parts[0].is_empty() {
            self.parts.pop_front();
        }
        let rest = self.parts.front_mut()?;
        if rest.is_empty() && !self.first {
            return None;
        }
        let mut cut = self.max.min(rest.len());
        // Back off continuation bytes (10xxxxxx) so the cut is a char boundary.
        while !self.binary && cut < rest.len() && cut > 0 && rest[cut] & 0xC0 == 0x80 {
            cut -= 1;
        }
        let payload = rest.split_to(cut);
        let opcode = match (self.first, self.binary) {
            (false, _) => Data::Continue,
            (true, false) => Data::Text,
            (true, true) => Data::Binary,
        };
        self.first = false;
        let fin = self.parts.iter().all(Bytes::is_empty);
        Some(Frame::message(payload, OpCode::Data(opcode), fin))
    }
}

/// D-121.4 (H4): S1's connect sync as one text of three parts: the socket's head, the
/// document's shared data (never copied) and a static tail.
#[derive(Debug, Clone)]
pub(crate) struct SyncText {
    head: String,
    shared: Arc<str>,
    tail: &'static str,
}

impl SyncText {
    pub(crate) fn new(head: String, shared: Arc<str>, tail: &'static str) -> SyncText {
        SyncText { head, shared, tail }
    }

    /// The length of the whole text.
    pub(crate) fn len(&self) -> usize {
        self.head.len() + self.shared.len() + self.tail.len()
    }

    /// The whole text, copied (texts of at most one fragment, and sinks other than `WsSocket`).
    pub(crate) fn joined(&self) -> String {
        let mut s = String::with_capacity(self.len());
        s.push_str(&self.head);
        s.push_str(&self.shared);
        s.push_str(self.tail);
        s
    }

    /// The frames of the text: the head's, zero-copy slices of the shared data, the tail's.
    pub(crate) fn fragments(self, max: usize) -> Fragments {
        let shared = Bytes::from_owner(SharedText(self.shared));
        Fragments::parts(vec![Bytes::from(self.head), shared, Bytes::from_static(self.tail.as_bytes())], max)
    }
}

/// Protocol v3's connect sync as one binary message of three parts: the socket's head, the
/// document's shared update (never copied) and a tail.
#[derive(Debug, Clone)]
pub(crate) struct SyncBinary {
    head: Bytes,
    shared: Bytes,
    tail: Bytes,
}

impl SyncBinary {
    pub(crate) fn new(head: Bytes, shared: Bytes, tail: Bytes) -> SyncBinary {
        SyncBinary { head, shared, tail }
    }

    /// The length of the whole message.
    pub(crate) fn len(&self) -> usize {
        self.head.len() + self.shared.len() + self.tail.len()
    }

    /// The whole message, copied (messages of at most one fragment, and sinks other than `WsSocket`).
    pub(crate) fn joined(&self) -> Bytes {
        let mut v = Vec::with_capacity(self.len());
        v.extend_from_slice(&self.head);
        v.extend_from_slice(&self.shared);
        v.extend_from_slice(&self.tail);
        Bytes::from(v)
    }

    /// The frames of the message: the head's, zero-copy slices of the shared update, the tail's.
    pub(crate) fn fragments(self, max: usize) -> Fragments {
        Fragments::binary(vec![self.head, self.shared, self.tail], max)
    }
}

/// What `run_socket`'s writer hands a socket: a message, or the connect sync in parts.
#[derive(Debug)]
pub(crate) enum Outbound {
    Msg(Message),
    Sync(SyncText),
    SyncBin(SyncBinary),
}

impl From<SyncBinary> for Outbound {
    fn from(s: SyncBinary) -> Outbound {
        Outbound::SyncBin(s)
    }
}

/// A binary sync for a sink of plain messages (the socket layer's test sinks): the joined bytes.
impl From<SyncBinary> for Message {
    fn from(s: SyncBinary) -> Message {
        Message::Binary(s.joined())
    }
}

impl From<Message> for Outbound {
    fn from(m: Message) -> Outbound {
        Outbound::Msg(m)
    }
}

impl From<SyncText> for Outbound {
    fn from(s: SyncText) -> Outbound {
        Outbound::Sync(s)
    }
}

/// A sync for a sink of plain messages (the socket layer's test sinks): the joined text.
impl From<SyncText> for Message {
    fn from(s: SyncText) -> Message {
        Message::Text(s.joined().into())
    }
}

/// The write side's state of one socket (a field of `WsSocket`).
pub(crate) struct Outgoing {
    /// The rest of a fragmented text, not handed to tungstenite yet.
    frames: Option<Fragments>,
    /// While output is pending: the window's end, and `written()` at its start.
    stall: Option<(Pin<Box<Sleep>>, u64)>,
    /// The write stalled: the sink and the stream fail from now on.
    failed: bool,
    window: Duration,
    min_bytes: u64,
    /// Texts over this go out fragmented (`YJS_WS_FRAGMENT_BYTES`).
    fragment_bytes: usize,
}

impl Default for Outgoing {
    fn default() -> Outgoing {
        Outgoing::with_limits(STALL_WINDOW, STALL_MIN_BYTES)
    }
}

impl Outgoing {
    /// `Limits`' stall window, minimum and fragment size.
    pub(crate) fn from_limits(l: &crate::ws::limits::Limits) -> Outgoing {
        Outgoing { fragment_bytes: l.ws_fragment_bytes.max(1), ..Outgoing::with_limits(l.stall_window, l.stall_min_bytes) }
    }

    /// The write-stall rule with another window and minimum (tests).
    pub(crate) fn with_limits(window: Duration, min_bytes: u64) -> Outgoing {
        Outgoing { frames: None, stall: None, failed: false, window, min_bytes, fragment_bytes: FRAGMENT_BYTES }
    }

    /// The write stalled; the connection is to be dropped.
    pub(crate) fn failed(&self) -> bool {
        self.failed
    }
}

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

impl<T: AsyncRead + AsyncWrite + Unpin> WsSocket<T> {
    /// The write stalled: fail the sink, release the message, and wake the reader so the
    /// stream fails too (the connection is dropped, no close frame).
    fn fail(&mut self) -> axum::Error {
        self.out.failed = true;
        self.out.frames = None;
        self.out.stall = None;
        self.counters.wake_read();
        stalled()
    }

    /// Nothing is pending any more: the window restarts with the next pending write.
    fn drained(&mut self) {
        self.out.stall = None;
    }

    /// A write is pending: `Ready(Err)` once less than `min_bytes` was written in a window.
    fn pending(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        let written = self.counters.written();
        let (window, min) = (self.out.window, self.out.min_bytes);
        let (sleep, mark) = self.out.stall.get_or_insert_with(|| (Box::pin(tokio::time::sleep(window)), written));
        if written.saturating_sub(*mark) >= min {
            // Enough went out in this window: a new one starts now.
            sleep.as_mut().reset(Instant::now() + window);
            *mark = written;
        }
        if sleep.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(self.fail()));
        }
        Poll::Pending
    }

    /// Hands the rest of a fragmented text to tungstenite, one frame each time it is ready.
    /// `Ready(Ok)`: tungstenite is ready and no fragment is left.
    fn poll_fragments(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), axum::Error>> {
        if self.out.failed {
            return Poll::Ready(Err(stalled()));
        }
        loop {
            match Pin::new(&mut self.inner).poll_ready(cx) {
                Poll::Pending => return self.pending(cx),
                Poll::Ready(Err(e)) => return Poll::Ready(Err(axum::Error::new(e))),
                Poll::Ready(Ok(())) => {}
            }
            let Some(frame) = self.out.frames.as_mut().and_then(Iterator::next) else {
                self.out.frames = None;
                return Poll::Ready(Ok(()));
            };
            Pin::new(&mut self.inner).start_send(TsMessage::Frame(frame)).map_err(axum::Error::new)?;
        }
    }
}

impl<T: AsyncRead + AsyncWrite + Unpin> Sink<Outbound> for WsSocket<T> {
    type Error = axum::Error;

    fn poll_ready(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        let this = self.get_mut();
        let r = this.poll_fragments(cx);
        if let Poll::Ready(Ok(())) = r {
            this.drained();
        }
        r
    }

    fn start_send(self: Pin<&mut Self>, item: Outbound) -> Result<(), Self::Error> {
        let this = self.get_mut();
        if this.out.failed {
            return Err(stalled());
        }
        let mut frames = match item {
            Outbound::Msg(Message::Text(t)) if t.len() > this.out.fragment_bytes => {
                Fragments::new(Bytes::from(t), this.out.fragment_bytes)
            }
            Outbound::Msg(Message::Binary(b)) if b.len() > this.out.fragment_bytes => {
                Fragments::binary(vec![b], this.out.fragment_bytes)
            }
            Outbound::SyncBin(s) if s.len() > this.out.fragment_bytes => s.fragments(this.out.fragment_bytes),
            Outbound::SyncBin(s) => {
                return Pin::new(&mut this.inner).start_send(TsMessage::Binary(s.joined())).map_err(axum::Error::new);
            }
            Outbound::Sync(s) if s.len() > this.out.fragment_bytes => s.fragments(this.out.fragment_bytes),
            Outbound::Sync(s) => {
                let m = TsMessage::Text(TsUtf8Bytes::from(s.joined()));
                return Pin::new(&mut this.inner).start_send(m).map_err(axum::Error::new);
            }
            Outbound::Msg(m) => {
                return Pin::new(&mut this.inner).start_send(into_tungstenite(m)).map_err(axum::Error::new);
            }
        };
        let first = frames.next().map(TsMessage::Frame);
        this.out.frames = Some(frames);
        let item = match first {
            Some(f) => f,
            None => return Ok(()),
        };
        Pin::new(&mut this.inner).start_send(item).map_err(axum::Error::new)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        let this = self.get_mut();
        match this.poll_fragments(cx) {
            Poll::Ready(Ok(())) => {}
            other => return other,
        }
        match Pin::new(&mut this.inner).poll_flush(cx) {
            Poll::Pending => this.pending(cx),
            Poll::Ready(Err(e)) => Poll::Ready(Err(axum::Error::new(e))),
            Poll::Ready(Ok(())) => {
                this.drained();
                Poll::Ready(Ok(()))
            }
        }
    }

    fn poll_close(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        let this = self.get_mut();
        match this.poll_fragments(cx) {
            Poll::Ready(Ok(())) => {}
            other => return other,
        }
        match Pin::new(&mut this.inner).poll_close(cx) {
            Poll::Pending => this.pending(cx),
            Poll::Ready(Err(e)) => Poll::Ready(Err(axum::Error::new(e))),
            Poll::Ready(Ok(())) => {
                this.drained();
                Poll::Ready(Ok(()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws::transport::io::{CountingIo, IoCounters};
    use crate::ws::transport::partial::PartialBudget;
    use crate::ws::transport::ws_config;
    use crate::ws::types::Permission;
    use futures_util::{SinkExt, StreamExt};
    use tokio::io::{AsyncReadExt, DuplexStream};
    use tokio_tungstenite::tungstenite::protocol::Role;
    use tokio_tungstenite::WebSocketStream;

    /// ASCII with 2-, 3- and 4-byte chars sprinkled so that plain 32 KiB cuts land inside chars.
    fn mixed(len: usize) -> String {
        let mut s = String::with_capacity(len + 4);
        let mut i = 0usize;
        while s.len() < len {
            s.push(match i % 7 {
                0 => 'é',
                3 => '€',
                5 => '😀',
                _ => 'a',
            });
            i += 1;
        }
        s
    }

    #[test]
    fn a_long_text_is_cut_on_char_boundaries_into_slices_of_the_shared_message() {
        let text: Arc<str> = Arc::from(mixed(100 * 1024 + 3));
        let base = text.as_ptr() as usize;
        let bytes = Bytes::from(shared_text(text.clone()));
        assert_eq!(bytes.as_ptr() as usize, base, "the payload is the Arc's allocation, not a copy");
        let frames: Vec<Frame> = Fragments::new(bytes, FRAGMENT_BYTES).collect();
        assert!(frames.len() >= 4, "{}", frames.len());
        let mut offset = 0;
        let mut joined = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            let want = if i == 0 { Data::Text } else { Data::Continue };
            assert_eq!(f.header().opcode, OpCode::Data(want), "frame {i}");
            assert_eq!(f.header().is_final, i == frames.len() - 1, "frame {i}");
            let p = f.payload();
            assert!(!p.is_empty() && p.len() <= FRAGMENT_BYTES, "frame {i}: {}", p.len());
            assert!(std::str::from_utf8(p).is_ok(), "frame {i} is cut inside a char");
            assert_eq!(p.as_ptr() as usize, base + offset, "frame {i} points into the shared message");
            offset += p.len();
            joined.extend_from_slice(p);
        }
        assert_eq!(joined, text.as_bytes());
        // Some cut had to back off (the mix puts a multi-byte char across a 32 KiB mark).
        assert!(frames.iter().any(|f| f.payload().len() < FRAGMENT_BYTES && !f.header().is_final));
    }

    /// R6-S (D-121.4): a sync's frames: the head, then zero-copy slices of the shared data, then
    /// the tail; one Text message (Text FIN=0, Continue frames, the last FIN=1), char-boundary cuts.
    #[test]
    fn a_sync_is_one_fragmented_text_whose_shared_part_is_sliced_zero_copy() {
        let shared: Arc<str> = Arc::from(mixed(200 * 1024 + 1));
        let base = shared.as_ptr() as usize;
        let head = r#"{"type":"sync","lineage":"L","data":"#.to_owned();
        let sync = SyncText::new(head.clone(), shared.clone(), "}");
        assert_eq!(sync.len(), head.len() + shared.len() + 1);
        let frames: Vec<Frame> = sync.fragments(FRAGMENT_BYTES).collect();
        assert!(frames.len() >= 8, "{}", frames.len());
        let mut joined = Vec::new();
        let mut offset = 0;
        for (i, f) in frames.iter().enumerate() {
            let want = if i == 0 { Data::Text } else { Data::Continue };
            assert_eq!(f.header().opcode, OpCode::Data(want), "frame {i}");
            assert_eq!(f.header().is_final, i == frames.len() - 1, "frame {i}");
            let p = f.payload();
            assert!(!p.is_empty() && p.len() <= FRAGMENT_BYTES, "frame {i}: {}", p.len());
            assert!(std::str::from_utf8(p).is_ok(), "frame {i} is cut inside a char");
            if i > 0 && i < frames.len() - 1 {
                assert_eq!(p.as_ptr() as usize, base + offset, "frame {i} points into the shared data");
                offset += p.len();
            }
            joined.extend_from_slice(p);
        }
        assert_eq!(offset, shared.len(), "every byte of the shared data went out as a slice of it");
        assert_eq!(joined, format!("{head}{shared}}}").as_bytes());
    }

    #[test]
    fn a_long_binary_is_cut_at_any_byte_into_slices_of_the_one_allocation() {
        let data = Bytes::from(vec![0x80u8; 100 * 1024 + 3]);
        let base = data.as_ptr() as usize;
        let frames: Vec<Frame> = Fragments::binary(vec![data.clone()], FRAGMENT_BYTES).collect();
        assert_eq!(frames.len(), data.len().div_ceil(FRAGMENT_BYTES));
        let mut offset = 0;
        let mut joined = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            let want = if i == 0 { Data::Binary } else { Data::Continue };
            assert_eq!(f.header().opcode, OpCode::Data(want), "frame {i}");
            assert_eq!(f.header().is_final, i == frames.len() - 1, "frame {i}");
            let p = f.payload();
            assert!(!p.is_empty() && p.len() <= FRAGMENT_BYTES, "frame {i}: {}", p.len());
            assert_eq!(p.as_ptr() as usize, base + offset, "frame {i} is a slice of the message");
            offset += p.len();
            joined.extend_from_slice(p);
        }
        assert_eq!(joined, data.as_ref());
    }

    #[test]
    fn a_binary_sync_never_spans_parts_and_slices_the_shared_update() {
        let shared = Bytes::from(vec![0x9Au8; 200 * 1024]);
        let base = shared.as_ptr() as usize;
        let (head, tail) = (Bytes::from_static(&[1, 0, 0, 0, 2, b'{', b'}', 0, 0]), Bytes::from_static(&[0, 0, 0, 1, 0, 7]));
        assert_eq!(head.len(), 9);
        let sync = SyncBinary::new(head.clone(), shared.clone(), tail.clone());
        assert_eq!(sync.len(), 9 + shared.len() + 6);
        let frames: Vec<Frame> = sync.fragments(FRAGMENT_BYTES).collect();
        assert_eq!(frames.len(), 1 + shared.len().div_ceil(FRAGMENT_BYTES) + 1);
        assert_eq!(frames[0].payload(), &head);
        assert_eq!(frames.last().unwrap().payload(), &tail);
        assert!(frames.last().unwrap().header().is_final);
        let mut offset = 0;
        for f in &frames[1..frames.len() - 1] {
            let p = f.payload();
            assert_eq!(p.as_ptr() as usize, base + offset);
            offset += p.len();
        }
        assert_eq!(offset, shared.len());
        assert_eq!(frames[0].header().opcode, OpCode::Data(Data::Binary));
    }

    /// A server socket over `CountingIo` (writer config) on a `capacity`-byte duplex, its client.
    async fn pair(
        capacity: usize,
    ) -> (WsSocket<CountingIo<DuplexStream>>, WebSocketStream<DuplexStream>, Arc<IoCounters>) {
        let (a, b) = tokio::io::duplex(capacity);
        let counters = IoCounters::new();
        let io = CountingIo::new(a, counters.clone(), PartialBudget::new().gate("1.2.3.4"));
        let cfg = ws_config(Some(Permission::Owner), 8 * 1024 * 1024);
        let server = WebSocketStream::from_raw_socket(io, Role::Server, Some(cfg)).await;
        let client = WebSocketStream::from_raw_socket(b, Role::Client, None).await;
        (WsSocket::new(server, counters.clone()), client, counters)
    }

    #[tokio::test]
    async fn texts_over_32_kib_go_out_fragmented_and_arrive_byte_identical() {
        let (mut server, mut client, counters) = pair(1024 * 1024).await;
        let big = mixed(100 * 1024 + 3);
        let at_limit = "z".repeat(FRAGMENT_BYTES);
        server.send(Outbound::Msg(Message::Text(shared_text(Arc::from(big.as_str()))))).await.unwrap();
        let after_big = counters.written();
        server.send(Outbound::Msg(Message::Text(shared_text(Arc::from(at_limit.as_str()))))).await.unwrap();
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text(big.clone()));
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text(at_limit.clone()));
        // Fragments of at most 32 KiB carry a 4-byte header each (one 100 KiB frame would carry 10).
        let frames = Fragments::new(Bytes::from(big.clone()), FRAGMENT_BYTES).count() as u64;
        assert_eq!(after_big, big.len() as u64 + 4 * frames);
        // Exactly 32 KiB is one frame, as before.
        assert_eq!(counters.written() - after_big, FRAGMENT_BYTES as u64 + 4);
    }

    #[tokio::test]
    async fn binary_messages_and_binary_syncs_arrive_as_single_binaries_in_order() {
        let (mut server, mut client, _) = pair(1024 * 1024).await;
        let big = Bytes::from((0..100 * 1024).map(|i| (i % 251) as u8).collect::<Vec<u8>>());
        let (head, tail) = (Bytes::from_static(b"head"), Bytes::from_static(b"tail"));
        let shared = Bytes::from((0..300 * 1024).map(|i| (i % 241) as u8).collect::<Vec<u8>>());
        server.send(Outbound::Msg(Message::Binary(big.clone()))).await.unwrap();
        server.send(Outbound::SyncBin(SyncBinary::new(head.clone(), Bytes::from_static(&[9, 8]), tail.clone()))).await.unwrap();
        server.send(Outbound::SyncBin(SyncBinary::new(head.clone(), shared.clone(), tail.clone()))).await.unwrap();
        server.send(Outbound::Msg(Message::Text("after".into()))).await.unwrap();
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::Binary(big));
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::Binary(Bytes::from_static(b"head\x09\x08tail")));
        let want = [head.as_ref(), shared.as_ref(), tail.as_ref()].concat();
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::Binary(Bytes::from(want)));
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text("after"));
    }

    #[tokio::test]
    async fn a_peer_that_never_reads_is_dropped_after_the_stall_window() {
        let (mut server, client, _) = pair(64 * 1024).await;
        server.out = Outgoing::with_limits(Duration::from_millis(300), STALL_MIN_BYTES);
        let (mut sink, mut stream) = server.split();
        let reader = tokio::spawn(async move { stream.next().await.map(|r| r.is_err()) });
        let started = std::time::Instant::now();
        let sent = tokio::time::timeout(
            Duration::from_secs(10),
            sink.send(Outbound::Msg(Message::Text(shared_text(Arc::from("q".repeat(1024 * 1024)))))),
        )
        .await;
        let err = sent.expect("the write is still pending after 10 s").unwrap_err();
        assert_eq!(err.to_string(), stalled().to_string());
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        // The stream fails too, so the reader ends and the connection is dropped.
        let read = tokio::time::timeout(Duration::from_secs(5), reader).await.expect("the reader still waits");
        assert_eq!(read.unwrap(), Some(true));
        // Nothing more is accepted (no close frame either).
        assert!(sink.send(Outbound::Msg(Message::Close(None))).await.is_err());
        drop(client);
    }

    #[tokio::test]
    async fn a_large_and_a_small_sync_arrive_as_single_texts() {
        let (mut server, mut client, _) = pair(1024 * 1024).await;
        let big: Arc<str> = Arc::from(mixed(300 * 1024));
        let head = r#"{"type":"sync","savedSeq":3,"data":"#;
        server.send(Outbound::Sync(SyncText::new(head.into(), big.clone(), "}"))).await.unwrap();
        server.send(Outbound::Sync(SyncText::new(head.into(), Arc::from("[1,2]"), "}"))).await.unwrap();
        server.send(Outbound::Msg(Message::Text("after".into()))).await.unwrap();
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text(format!("{head}{big}}}")));
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text(format!("{head}[1,2]}}")));
        assert_eq!(client.next().await.unwrap().unwrap(), TsMessage::text("after"));
    }

    /// R6-S (D-121.4, H4): a peer that never reads a 2 MiB sync holds at most one fragment of the
    /// shared data in the socket (beyond what the transport took), never a copy of the whole; once
    /// the write stalls, the socket lets go of the shared data.
    #[tokio::test]
    async fn a_never_reading_peer_holds_at_most_one_fragment_of_the_shared_sync() {
        let (mut server, client, counters) = pair(64 * 1024).await;
        server.out = Outgoing::with_limits(Duration::from_millis(600), STALL_MIN_BYTES);
        let shared: Arc<str> = Arc::from("7".repeat(2 * 1024 * 1024));
        let head = r#"{"type":"sync","data":"#;
        let total = head.len() + shared.len() + 1;
        let pending = tokio::time::timeout(
            Duration::from_millis(200),
            server.send(Outbound::Sync(SyncText::new(head.into(), shared.clone(), "}"))),
        )
        .await;
        assert!(pending.is_err(), "the peer never reads: the sync cannot be written");
        let left = server.out.frames.as_ref().map_or(0, Fragments::remaining);
        let handed = (total - left) as u64;
        let written = counters.written();
        assert!(written > 0 && written < 2 * 64 * 1024, "{written}");
        assert!(
            handed <= written + FRAGMENT_BYTES as u64,
            "{handed} bytes handed to the transport, {written} written: more than one fragment held"
        );
        // One owner over the shared data, however many slices were cut: no copy of it.
        assert_eq!(Arc::strong_count(&shared), 2);
        let err = tokio::time::timeout(Duration::from_secs(5), futures_util::future::poll_fn(|cx| {
            Pin::new(&mut server).poll_flush(cx)
        }))
        .await
        .expect("the stall rule did not fire");
        assert!(err.is_err());
        assert_eq!(Arc::strong_count(&shared), 1, "the stalled socket still holds the shared data");
        drop(client);
    }

    #[tokio::test]
    async fn a_slow_reader_that_keeps_up_with_the_minimum_is_not_dropped() {
        let (mut server, client, _) = pair(8 * 1024).await;
        server.out = Outgoing::with_limits(Duration::from_millis(400), STALL_MIN_BYTES);
        // The raw client side reads 32 KiB every 100 ms: well above 16 KiB per 400 ms.
        let mut client = client;
        let len = 512 * 1024;
        let drain = tokio::spawn(async move {
            let raw = client.get_mut();
            let mut got = 0usize;
            let mut buf = vec![0u8; 32 * 1024];
            while got < len {
                let mut chunk = 0;
                while chunk < buf.len() {
                    match raw.read(&mut buf[chunk..]).await.unwrap() {
                        0 => return got,
                        n => chunk += n,
                    }
                }
                got += chunk;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            got
        });
        tokio::time::timeout(Duration::from_secs(10), server.send(Outbound::Msg(Message::Text(shared_text(Arc::from("s".repeat(len)))))))
            .await
            .expect("the slow write did not finish")
            .unwrap();
        assert!(!server.out.failed());
        assert!(drain.await.unwrap() >= len);
    }
}
