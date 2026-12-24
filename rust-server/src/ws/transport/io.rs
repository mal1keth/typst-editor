//! `CountingIo`: the upgraded connection under tungstenite, counting the bytes it reads and
//! writes (D-101 partial bytes, D-102 write-stall rule). Each read first asks the socket's
//! `ReadGate` (partial.rs), which may pause or drop it.

use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::task::{ready, Context, Poll};

use futures_util::task::AtomicWaker;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

use super::partial::ReadGate;

/// One connection's byte counts, shared between its `CountingIo`, its stream adapter and
/// whatever budget it draws from.
#[derive(Default)]
pub(crate) struct IoCounters {
    /// Bytes read from the peer.
    read: AtomicU64,
    /// Bytes written to the peer.
    written: AtomicU64,
    /// `read` when the last data message was handed to the reader, plus the bytes of the
    /// control frames read since (never more than `read`).
    delivered: AtomicU64,
    /// The task last polling a read (woken by `wake_read`).
    read_waker: AtomicWaker,
    /// The gate this connection reads through, told of each delivered message (D-101).
    gate: OnceLock<Arc<dyn ReadGate>>,
}

impl IoCounters {
    pub(crate) fn new() -> Arc<IoCounters> {
        Arc::new(IoCounters::default())
    }

    /// Bytes read from the peer so far.
    pub(crate) fn read(&self) -> u64 {
        self.read.load(Ordering::SeqCst)
    }

    /// Bytes written to the peer so far.
    pub(crate) fn written(&self) -> u64 {
        self.written.load(Ordering::SeqCst)
    }

    /// D-101's partial bytes: read since the last message was delivered (read-ahead may
    /// undercount by one read buffer).
    pub(crate) fn partial(&self) -> u64 {
        self.read().saturating_sub(self.delivered.load(Ordering::SeqCst))
    }

    /// A whole message was handed to the reader: nothing read so far is partial any more, and
    /// the gate releases what the message drew (D-101).
    pub(crate) fn mark_delivered(&self) {
        self.delivered.store(self.read(), Ordering::SeqCst);
        if let Some(gate) = self.gate.get() {
            gate.delivered();
        }
    }

    /// D-121.1: a control frame of `bytes` was read. Only its own bytes stop being partial: a
    /// data message's fragments around it stay counted, its draws stay drawn and its stall
    /// window keeps running (the gate isn't told).
    pub(crate) fn skip_control(&self, bytes: u64) {
        let read = self.read();
        let mut d = self.delivered.load(Ordering::SeqCst);
        loop {
            let to = d.saturating_add(bytes).min(read).max(d);
            match self.delivered.compare_exchange(d, to, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => return,
                Err(now) => d = now,
            }
        }
    }

    /// The gate to tell of delivered messages (the first one set stays).
    pub(super) fn attach_gate(&self, gate: Arc<dyn ReadGate>) {
        let _ = self.gate.set(gate);
    }

    /// Wakes the task paused in a read.
    pub(crate) fn wake_read(&self) {
        self.read_waker.wake();
    }

    pub(super) fn add_read(&self, n: usize) {
        self.read.fetch_add(n as u64, Ordering::SeqCst);
    }

    fn add_written(&self, n: usize) {
        self.written.fetch_add(n as u64, Ordering::SeqCst);
    }
}

/// `T` with every byte read and written counted in `counters`; each read first asks `gate`.
pub(crate) struct CountingIo<T> {
    inner: T,
    counters: Arc<IoCounters>,
    gate: Arc<dyn ReadGate>,
}

impl<T> CountingIo<T> {
    pub(crate) fn new(inner: T, counters: Arc<IoCounters>, gate: Arc<dyn ReadGate>) -> CountingIo<T> {
        counters.attach_gate(gate.clone());
        CountingIo { inner, counters, gate }
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for CountingIo<T> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = &mut *self;
        this.counters.read_waker.register(cx.waker());
        ready!(this.gate.poll_read(cx, &this.counters))?;
        let before = buf.filled().len();
        let r = Pin::new(&mut this.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = r {
            this.counters.add_read(buf.filled().len() - before);
        }
        r
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for CountingIo<T> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        let r = Pin::new(&mut this.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = r {
            this.counters.add_written(n);
        }
        r
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let this = &mut *self;
        let r = Pin::new(&mut this.inner).poll_write_vectored(cx, bufs);
        if let Poll::Ready(Ok(n)) = r {
            this.counters.add_written(n);
        }
        r
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ws::transport::partial::PartialBudget;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn counting_io_counts_reads_writes_and_partial_bytes() {
        let (a, mut b) = tokio::io::duplex(1024);
        let counters = IoCounters::new();
        let mut io = CountingIo::new(a, counters.clone(), PartialBudget::new().gate("1.2.3.4"));
        io.write_all(b"hello").await.unwrap();
        io.flush().await.unwrap();
        let mut got = [0u8; 5];
        b.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"hello");
        assert_eq!(counters.written(), 5);
        assert_eq!(counters.read(), 0);

        b.write_all(b"0123456789").await.unwrap();
        let mut buf = [0u8; 10];
        io.read_exact(&mut buf).await.unwrap();
        assert_eq!(counters.read(), 10);
        assert_eq!(counters.partial(), 10);
        counters.mark_delivered();
        assert_eq!(counters.partial(), 0);
        b.write_all(b"abc").await.unwrap();
        let mut buf = [0u8; 3];
        io.read_exact(&mut buf).await.unwrap();
        assert_eq!((counters.read(), counters.partial()), (13, 3));
        assert_eq!(counters.written(), 5);
    }
}
