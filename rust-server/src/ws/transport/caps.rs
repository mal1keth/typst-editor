//! D-104's socket caps (per IP, per identity, per project). R4-T1a stub: every socket is
//! admitted (T1b adds the counts, the 1013 refusals and the ledger charge in `SocketSlot`).

pub(crate) use crate::ws::route::Refusal;

/// The process's socket counts (one per `transport::Shared`).
#[derive(Debug, Default)]
pub(crate) struct SocketCaps {}

/// A socket's place in the counts, held for the socket's life; dropping it frees the place.
#[derive(Debug)]
pub(crate) struct SocketSlot {}

impl SocketCaps {
    pub(crate) fn new() -> SocketCaps {
        SocketCaps {}
    }

    /// Admits one socket from `ip` for `identity` on `project`; `shared` is a shared link
    /// identity (`links:…`, `read:link:…`), exempt from the per-identity cap.
    pub fn admit(&self, ip: &str, identity: &str, shared: bool, project: &str) -> Result<SocketSlot, Refusal> {
        let _ = (ip, identity, shared, project);
        Ok(SocketSlot {})
    }
}
