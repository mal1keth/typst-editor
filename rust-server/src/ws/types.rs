//! Messages between sockets, the registry and document actors (plan §2.1). Implemented by WS-08.

use std::sync::atomic::AtomicUsize;
use std::sync::Arc;

use tokio::sync::{mpsc, oneshot};

use super::persist::PersistResult;

/// One item for a socket's writer task.
#[derive(Debug, Clone)]
pub enum Out {
    Text(Arc<str>),
    Close(u16, String),
    /// C7's `saved` ack, written as a text. D-096 (X1): at most one waits in a socket's writer; a
    /// newer one replaces it (the latest seq wins), so a writer that never reads cannot pile them up.
    Saved(Arc<str>),
    /// D-203: the `applied` ack, coalesced like `Saved` in its own slot.
    Applied(Arc<str>),
    /// S1's connect sync as a shared payload (D-121.4, H4): one text on the wire, `head` (this
    /// socket's fields, then `"data":`), the document's cached `data` shared by every socket
    /// attached to the same state (never copied), then `tail`.
    Sync { head: String, shared: Arc<str>, tail: &'static str },
    /// One whole binary message (protocol v3: relays, diff syncs). `queued` counts its full length.
    Binary(bytes::Bytes),
    /// D-121.4 for protocol v3: the connect sync as one binary message of three parts, `head` (this
    /// socket's bytes), the document's cached `shared` update (never copied) and `tail`. `queued` counts
    /// head + tail + one fragment of `shared` (`Out::sync_bin_queued_bytes`).
    SyncBin { head: bytes::Bytes, shared: bytes::Bytes, tail: bytes::Bytes },
}

impl Out {
    /// D-121.4: the bytes a sync counts in its socket's `queued`: its head and tail and one
    /// in-flight fragment of the shared data (the shared data is counted once, by its document).
    pub fn sync_queued_bytes(head: &str, shared: &str, tail: &str) -> usize {
        head.len() + tail.len() + shared.len().min(super::transport::sink::FRAGMENT_BYTES)
    }

    /// The bytes a `SyncBin` counts in its socket's `queued`: head + tail + min(shared, one fragment).
    pub fn sync_bin_queued_bytes(head: &[u8], shared: &[u8], tail: &[u8]) -> usize {
        head.len() + tail.len() + shared.len().min(super::transport::sink::FRAGMENT_BYTES)
    }
}

/// Access level on a project; a higher one wins (H4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Permission {
    Read,
    Write,
    Admin,
    Owner,
}

/// The signed-in user behind a socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsUser {
    pub user_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
}

/// What the actor needs to serve a new socket.
#[derive(Debug, Clone)]
pub struct ConnInit {
    pub id: u64,
    pub out: mpsc::UnboundedSender<Out>,
    /// Bytes handed to the writer and not yet written (S1, S2).
    pub queued: Arc<AtomicUsize>,
    pub permission: Permission,
    pub user: Option<WsUser>,
    /// Budget identity (D-086): `user:<userId>`, `link:<token>` (anonymous editor link), `read:<token>` (read-only link).
    pub identity: String,
    /// savedSeqs session key (H6).
    pub seq_key: String,
    /// Client-id ownership key (PROPOSED D-050).
    pub owner_sid: String,
    /// Cancelled when the link that raised the permission is revoked (D-079/D-088).
    pub revoke: tokio_util::sync::CancellationToken,
    /// D-211: the protocol the socket speaks.
    pub wire: super::wire::Wire,
    /// A v3 resume request (read by the connect sync).
    pub resume: Option<super::wire::Resume>,
}

/// Memory permits held while a frame is queued or being processed; released on drop.
#[derive(Debug, Default)]
pub struct FramePermit(pub Vec<tokio::sync::OwnedSemaphorePermit>);

/// The actor's answer to `Attach`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachReply {
    Attached,
    /// The actor is unloading: spawn a new one and retry once (§2.2).
    Gone,
    /// The file could not be read; refuse 1008 CANNOT_OPEN, no presence.
    Refused,
}

/// A document actor's mailbox item (§2.1).
#[derive(Debug)]
pub enum DocCmd {
    Attach { conn: ConnInit, missing: bool, reply: oneshot::Sender<AttachReply> },
    Frame { conn_id: u64, text: String, permit: FramePermit },
    /// A v3 socket's binary message (v3 binary messages only).
    BinaryFrame { conn_id: u64, bytes: Vec<u8>, permit: FramePermit },
    Detach { conn_id: u64 },
    SaveTimer,
    GcTimer,
    QuietTimer,
    PersistDone { job: u64, result: PersistResult },
    /// D-202: a recovery get/discard finished off the actor thread; `text` is the reply.
    RecoveryDone { conn_id: u64, text: String },
    /// Save now (§2.6). `held` (D-095, X6): the caller's project guard, as a weak reference to
    /// it, when the caller holds it (`Collab::flush_locked`); `None` when it does not. The save
    /// runs under the caller's guard only while that guard is alive (the task keeps it alive while
    /// it writes); once the caller is gone, the save takes the guard itself.
    Flush { held: Option<std::sync::Weak<tokio::sync::OwnedMutexGuard<()>>>, reply: oneshot::Sender<()> },
    LiveText { reply: oneshot::Sender<Option<String>> },
    Discard { reply: oneshot::Sender<()> },
    Shutdown { reply: oneshot::Sender<()> },
    /// D-121.3: a cap needs room. Unload now if no socket is attached and nothing is unsaved (no
    /// changes, no save in flight; so nothing is saved); answers whether the document is gone.
    Evict { reply: oneshot::Sender<bool> },
    /// Test only: the number of kept `applied_seqs` entries.
    #[cfg(test)]
    AppliedSeqs { reply: oneshot::Sender<usize> },
    /// D-300: an outside write (HTTP route or GitHub pull) changed the file on disk under the
    /// caller's project guard; the document takes the disk's text now (an incremental update to
    /// every socket, then clean against the disk), or is discarded if the file is gone.
    Reload { reply: oneshot::Sender<()> },
    /// D-319: a disk change under the caller's project guard failed half-way; the document writes
    /// its live text to the disk now, under that guard (`held`, as `Flush` carries it), and answers
    /// once the text is on disk. A document opened on a missing path and never edited writes nothing.
    Rewrite { held: std::sync::Weak<tokio::sync::OwnedMutexGuard<()>>, reply: oneshot::Sender<()> },
}
