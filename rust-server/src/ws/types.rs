//! Messages between sockets, the registry and document actors.

use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::Arc;

use tokio::sync::{mpsc, oneshot};

use super::persist::PersistResult;

/// One item for a socket's writer task.
#[derive(Debug, Clone)]
pub enum Out {
    Text(Arc<str>),
    Close(u16, String),
    /// Asks the client for a sign of life (D-551).
    Ping,
    /// The `saved` ack, written as a text. D-096: at most one waits in a socket's writer; a
    /// newer one replaces it (the latest seq wins), so a writer that never reads cannot pile them up.
    Saved(Arc<str>),
    /// D-203: the `applied` ack, coalesced like `Saved` in its own slot.
    Applied(Arc<str>),
    /// The connect sync as a shared payload (D-121.4): one text on the wire, `head` (this
    /// socket's fields, then `"data":`), the document's cached `data` shared by every socket
    /// attached to the same state (never copied), then `tail`. `fragment`: the most of `shared` that
    /// counts as queued, one fragment in flight (its document counts the whole of it once).
    Sync { head: String, shared: Arc<str>, tail: &'static str, fragment: usize },
    /// One whole binary message (protocol v3).
    Binary(bytes::Bytes),
    /// D-121.4 for protocol v3: the connect sync as one binary message of three parts, `head` (this
    /// socket's bytes), the document's cached `shared` update (never copied) and `tail`.
    SyncBin { head: bytes::Bytes, shared: bytes::Bytes, tail: bytes::Bytes, fragment: usize },
}

impl Out {
    /// The bytes this item counts in its socket's `queued`.
    pub fn queued_bytes(&self) -> usize {
        match self {
            Out::Text(t) | Out::Saved(t) | Out::Applied(t) => t.len(),
            Out::Binary(b) => b.len(),
            Out::Sync { head, shared, tail, fragment } => head.len() + tail.len() + shared.len().min(*fragment),
            Out::SyncBin { head, shared, tail, fragment } => head.len() + tail.len() + shared.len().min(*fragment),
            Out::Close(..) | Out::Ping => 0,
        }
    }
}

/// Access level on a project; a higher one wins.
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
    /// Bytes handed to the writer and not yet written.
    pub queued: Arc<AtomicUsize>,
    /// Set by the reader at every message, a pong too; cleared at every ping (D-551).
    pub heard: Arc<AtomicBool>,
    pub permission: Permission,
    pub user: Option<WsUser>,
    /// Budget identity (D-086, `authorize::WsAuth::identity`).
    pub identity: String,
    /// The session's key in `SavedSeqs`.
    pub seq_key: String,
    /// Client-id ownership key (D-050).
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
    /// The actor is unloading: spawn a new one and retry once.
    Gone,
    /// The file could not be read; refuse 1008 CANNOT_OPEN, no presence.
    Refused,
}

/// A document actor's mailbox item.
#[derive(Debug)]
pub enum DocCmd {
    Attach { conn: ConnInit, missing: bool, reply: oneshot::Sender<AttachReply> },
    Frame { conn_id: u64, text: String, permit: FramePermit },
    /// A v3 socket's binary message.
    BinaryFrame { conn_id: u64, bytes: Vec<u8>, permit: FramePermit },
    Detach { conn_id: u64 },
    SaveTimer,
    GcTimer,
    PingTimer,
    QuietTimer,
    PersistDone { job: u64, result: PersistResult },
    /// D-202: a recovery get/discard finished off the actor thread; `text` is the reply.
    RecoveryDone { conn_id: u64, text: String },
    /// Save now. `held` (D-095): the caller's project guard, as a weak reference to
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
