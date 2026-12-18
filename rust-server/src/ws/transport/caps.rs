//! D-104's socket caps (per IP, per identity, per project), checked after `prepare` and held for
//! the socket's life: a refusal is 1013 with the reason of the cap that was hit. Every admitted
//! socket also holds D-102's 48 KiB ledger charge. The counts live behind one mutex, so they
//! are exact under concurrency, and `SocketSlot`'s `Drop` frees them (a panicked or cancelled
//! socket task drops its slot too).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

pub(crate) use crate::ws::route::Refusal;
use crate::ws::ceilings::{MemoryLedger, WaitingBytes};

/// The close code of a cap refusal (try again later).
const CLOSE_TRY_AGAIN: u16 = 1013;

/// D-104 `YJS_MAX_SOCKETS_PER_IP` (the default; `Limits::max_sockets_per_ip` is what applies).
pub(crate) const MAX_SOCKETS_PER_IP: usize = 256;
/// D-104 `YJS_MAX_SOCKETS_PER_IDENTITY`.
pub(crate) const MAX_SOCKETS_PER_IDENTITY: usize = 64;
/// D-104 `YJS_MAX_SOCKETS_PER_PROJECT`; H6 (D-121.6): counts link sockets only.
pub(crate) const MAX_SOCKETS_PER_PROJECT: usize = 1_000;
/// D-102 `YJS_SOCKET_OVERHEAD_BYTES`: each socket's ledger charge.
pub(crate) const SOCKET_OVERHEAD_BYTES: u64 = 48 * 1024;

const IP_REASON: &str = "Too many connections from your network; try again later";
const IDENTITY_REASON: &str = "Too many connections for this account; close some tabs";
const PROJECT_REASON: &str = "Too many people in this project; try again later";

#[derive(Debug, Default)]
struct Counts {
    ips: HashMap<String, usize>,
    identities: HashMap<String, usize>,
    projects: HashMap<String, usize>,
}

fn release(map: &mut HashMap<String, usize>, key: &str) {
    if let Some(n) = map.get_mut(key) {
        *n -= 1;
        if *n == 0 {
            map.remove(key);
        }
    }
}

/// The numbers a `SocketCaps` enforces (`Limits`' `max_sockets_*` and `socket_overhead_bytes`).
#[derive(Debug, Clone, Copy)]
pub(crate) struct CapLimits {
    pub per_ip: usize,
    pub per_identity: usize,
    pub per_project: usize,
    pub overhead_bytes: u64,
}

impl Default for CapLimits {
    fn default() -> CapLimits {
        CapLimits {
            per_ip: MAX_SOCKETS_PER_IP,
            per_identity: MAX_SOCKETS_PER_IDENTITY,
            per_project: MAX_SOCKETS_PER_PROJECT,
            overhead_bytes: SOCKET_OVERHEAD_BYTES,
        }
    }
}

#[derive(Debug, Default)]
struct Inner {
    limits: CapLimits,
    counts: Mutex<Counts>,
    /// Where each socket's charge goes (`attach_ledger`; none in unit tests that leave it out).
    ledger: OnceLock<MemoryLedger>,
}

impl Inner {
    fn counts(&self) -> MutexGuard<'_, Counts> {
        self.counts.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The process's socket counts (one per `transport::Shared`).
#[derive(Debug, Default)]
pub(crate) struct SocketCaps {
    inner: Arc<Inner>,
}

/// A socket's place in the counts, held for the socket's life; dropping it frees the place and
/// the ledger charge.
#[derive(Debug)]
pub(crate) struct SocketSlot {
    inner: Arc<Inner>,
    ip: String,
    /// None for a shared identity (exempt from the per-identity cap).
    identity: Option<String>,
    /// None for an owner or collaborator (H6: only link sockets count toward the project cap).
    project: Option<String>,
    _charge: Option<WaitingBytes>,
}

impl Drop for SocketSlot {
    fn drop(&mut self) {
        let mut c = self.inner.counts();
        release(&mut c.ips, &self.ip);
        if let Some(identity) = &self.identity {
            release(&mut c.identities, identity);
        }
        if let Some(project) = &self.project {
            release(&mut c.projects, project);
        }
    }
}

impl SocketCaps {
    #[cfg(test)]
    pub(crate) fn new() -> SocketCaps {
        SocketCaps::default()
    }

    pub(crate) fn with_limits(limits: CapLimits) -> SocketCaps {
        SocketCaps { inner: Arc::new(Inner { limits, ..Inner::default() }) }
    }

    /// Charges every socket to `ledger` from now on (the process's ledger; the first one stays).
    pub(crate) fn attach_ledger(&self, ledger: &MemoryLedger) {
        let _ = self.inner.ledger.get_or_init(|| ledger.clone());
    }

    /// Admits one socket from `ip` for `identity` on `project`; `shared` is a shared link
    /// identity (`links:…`, `read:link:…`), exempt from the per-identity cap.
    pub fn admit(&self, ip: &str, identity: &str, shared: bool, project: &str) -> Result<SocketSlot, Refusal> {
        let mut c = self.inner.counts();
        if c.ips.get(ip).copied().unwrap_or(0) >= self.inner.limits.per_ip {
            return Err((CLOSE_TRY_AGAIN, IP_REASON));
        }
        if !shared && c.identities.get(identity).copied().unwrap_or(0) >= self.inner.limits.per_identity {
            return Err((CLOSE_TRY_AGAIN, IDENTITY_REASON));
        }
        if shared && c.projects.get(project).copied().unwrap_or(0) >= self.inner.limits.per_project {
            return Err((CLOSE_TRY_AGAIN, PROJECT_REASON));
        }
        *c.ips.entry(ip.to_string()).or_insert(0) += 1;
        if !shared {
            *c.identities.entry(identity.to_string()).or_insert(0) += 1;
        }
        if shared {
            *c.projects.entry(project.to_string()).or_insert(0) += 1;
        }
        drop(c);
        Ok(SocketSlot {
            inner: self.inner.clone(),
            ip: ip.to_string(),
            identity: (!shared).then(|| identity.to_string()),
            project: shared.then(|| project.to_string()),
            _charge: self.inner.ledger.get().map(|l| l.note_doc_overhead(self.inner.limits.overhead_bytes)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caps() -> SocketCaps {
        SocketCaps::new()
    }

    #[test]
    fn the_257th_socket_of_one_ip_is_refused_and_another_ip_is_not() {
        let c = caps();
        let slots: Vec<_> = (0..256).map(|i| c.admit("1.1.1.1", &format!("u{i}"), false, "p").unwrap()).collect();
        assert_eq!(c.admit("1.1.1.1", "x", false, "p").unwrap_err(), (1013, IP_REASON));
        assert!(c.admit("2.2.2.2", "x", false, "p").is_ok());
        drop(slots);
    }

    #[test]
    fn the_65th_socket_of_one_identity_is_refused() {
        let c = caps();
        let slots: Vec<_> = (0..64).map(|i| c.admit(&format!("10.0.0.{i}"), "user:a", false, "p").unwrap()).collect();
        assert_eq!(c.admit("10.0.1.1", "user:a", false, "p").unwrap_err(), (1013, IDENTITY_REASON));
        assert!(c.admit("10.0.1.1", "user:b", false, "p").is_ok());
        drop(slots);
    }

    #[test]
    fn shared_identities_are_exempt_from_the_identity_cap() {
        let c = caps();
        let slots: Vec<_> =
            (0..70).map(|i| c.admit(&format!("10.0.0.{i}"), "read:link:l1", true, "p").unwrap()).collect();
        assert_eq!(slots.len(), 70);
        // They still count against their IP.
        let ip_slots: Vec<_> = (0..256).map(|_| c.admit("9.9.9.9", "links:u:l", true, "q").unwrap()).collect();
        assert_eq!(c.admit("9.9.9.9", "links:u:l", true, "q").unwrap_err(), (1013, IP_REASON));
        drop(ip_slots);
    }

    #[test]
    fn the_1001st_link_socket_of_one_project_is_refused() {
        let c = caps();
        let slots: Vec<_> = (0..1000).map(|i| c.admit(&format!("ip{i}"), "links:u:l", true, "p").unwrap()).collect();
        assert_eq!(c.admit("fresh", "read:link:l2", true, "p").unwrap_err(), (1013, PROJECT_REASON));
        assert!(c.admit("fresh", "links:u:l", true, "other").is_ok());
        drop(slots);
    }

    #[test]
    fn a_project_full_of_link_sockets_still_admits_its_owner_and_collaborators() {
        let c = caps();
        let slots: Vec<_> = (0..1000).map(|i| c.admit(&format!("ip{i}"), "links:u:l", true, "p").unwrap()).collect();
        let owner = c.admit("o", "user:owner", false, "p").unwrap();
        let collab = c.admit("c", "read:user:friend", false, "p").unwrap();
        // Owners do not count toward the cap either: dropping them frees nothing a link needs.
        drop((owner, collab));
        drop(slots);
        assert!(c.inner.counts().projects.is_empty());
    }

    #[test]
    fn user_sockets_do_not_fill_the_project_cap() {
        let c = caps();
        let slots: Vec<_> = (0..1100).map(|i| c.admit(&format!("ip{i}"), &format!("user:{i}"), false, "p").unwrap()).collect();
        assert!(c.admit("fresh", "links:u:l", true, "p").is_ok());
        drop(slots);
    }

    #[test]
    fn dropping_a_slot_frees_its_place_in_every_count() {
        let c = caps();
        let mut slots: Vec<_> = (0..64).map(|i| c.admit("1.1.1.1", "user:a", false, &format!("p{i}")).unwrap()).collect();
        assert!(c.admit("1.1.1.1", "user:a", false, "p").is_err());
        slots.pop();
        let again = c.admit("1.1.1.1", "user:a", false, "p").unwrap();
        drop(again);
        drop(slots);
        let counts = c.inner.counts();
        assert!(counts.ips.is_empty() && counts.identities.is_empty() && counts.projects.is_empty());
    }

    #[test]
    fn a_panicking_task_still_releases_its_slot() {
        let c = Arc::new(caps());
        for _ in 0..3 {
            let c2 = c.clone();
            let r = std::thread::spawn(move || {
                let _slot = c2.admit("1.1.1.1", "user:a", false, "p").unwrap();
                panic!("socket task");
            })
            .join();
            assert!(r.is_err());
        }
        assert!(c.inner.counts().ips.is_empty());
    }

    #[test]
    fn each_socket_holds_48_kib_in_the_ledger_until_it_drops() {
        let ledger = MemoryLedger::default();
        let c = caps();
        c.attach_ledger(&ledger);
        let a = c.admit("1.1.1.1", "user:a", false, "p").unwrap();
        let b = c.admit("1.1.1.2", "user:b", false, "p").unwrap();
        assert_eq!(ledger.total(), 2 * 48 * 1024);
        drop(a);
        assert_eq!(ledger.total(), 48 * 1024);
        drop(b);
        assert_eq!(ledger.total(), 0);
        // A refused socket is not charged.
        let slots: Vec<_> = (0..64).map(|_| c.admit("1.1.1.1", "user:a", false, "p").unwrap()).collect();
        let before = ledger.total();
        assert!(c.admit("1.1.1.9", "user:a", false, "p").is_err());
        assert_eq!(ledger.total(), before);
        drop(slots);
    }
}
