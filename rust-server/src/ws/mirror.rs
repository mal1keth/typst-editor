//! The actor side of the killable apply: a lockstep mirror in an apply process (plan §2.5).
//! Implemented by WS-11.

use std::sync::Arc;

use tokio::runtime::Handle;

use super::pool::ApplyPool;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Proof {
    /// The mirror applied the update in time: main may apply it.
    Applied,
    /// The update failed to apply: 1008 MALFORMED, reload the mirror.
    Error,
    /// The apply ran past its deadline and the process was killed (§3.5).
    Killed,
    /// The job did not start in time: 1013 "Server busy; reconnect".
    Busy,
    /// The mirror is gone (its process was killed or dropped): the actor rebuilds it with
    /// `ensure_loaded`, calls `Budgets::charge_rebuild` with `charge_to` and proves once more.
    Missing { charge_to: Option<Arc<str>> },
}

/// A document's mirror. With no pool (unit tests) every update is `Applied` and nothing spawns.
pub struct Mirror {
    #[allow(dead_code)] // read once WS-11 implements the mirror
    pool: Option<ApplyPool>,
    #[allow(dead_code)]
    handle: Handle,
    #[allow(dead_code)]
    doc_id: u64,
}

impl Mirror {
    pub fn new(pool: Option<ApplyPool>, handle: Handle, doc_id: u64) -> Mirror {
        Mirror { pool, handle, doc_id }
    }

    /// Load the mirror if it is missing. `Some(bytes)`: rebuild main from those bytes.
    pub fn ensure_loaded(&mut self, _encode: &dyn Fn() -> Vec<u8>) -> Option<Vec<u8>> {
        None
    }

    /// Apply `update` to the mirror within the deadline.
    pub fn prove(&mut self, _update: &[u8], _identity: Option<Arc<str>>) -> Proof {
        Proof::Applied
    }

    pub fn drop_mirror(&mut self) {}
}
