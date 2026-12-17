//! D-101's partial-frame budgets. R4-T1a stub: every gate always admits (T2 adds the free
//! bytes, the process and per-IP budgets, the ledger guards and the stall rule).

use std::io;
use std::sync::Arc;
use std::task::{Context, Poll};

use super::io::IoCounters;

/// Asked by `CountingIo` before each read of the socket.
pub(crate) trait ReadGate: Send + Sync {
    /// `Ready(Ok)`: read now. `Pending`: pause reading (TCP backpressure) until the gate wakes
    /// the reader through `counters.wake_read()`. `Ready(Err)`: drop the connection.
    fn poll_read(&self, cx: &mut Context<'_>, counters: &IoCounters) -> Poll<io::Result<()>>;
}

/// The process's partial-frame budget, shared by every socket (one per `transport::Shared`).
#[derive(Debug, Default)]
pub(crate) struct PartialBudget {}

impl PartialBudget {
    pub(crate) fn new() -> PartialBudget {
        PartialBudget {}
    }

    /// The gate of one socket from `ip`.
    pub fn gate(&self, ip: &str) -> Arc<dyn ReadGate> {
        let _ = ip;
        Arc::new(Open)
    }
}

/// A gate that never pauses.
struct Open;

impl ReadGate for Open {
    fn poll_read(&self, _cx: &mut Context<'_>, _counters: &IoCounters) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}
