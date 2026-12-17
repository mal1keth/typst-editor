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
#[derive(Debug)]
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
    Detach { conn_id: u64 },
    SaveTimer,
    GcTimer,
    QuietTimer,
    PersistDone { job: u64, result: PersistResult },
    /// Save now (§2.6). `held` (D-095, X6): the caller's project guard, as a weak reference to
    /// it, when the caller holds it (`Collab::flush_locked`); `None` when it does not. The save
    /// runs under the caller's guard only while that guard is alive (the task keeps it alive while
    /// it writes); once the caller is gone, the save takes the guard itself.
    Flush { held: Option<std::sync::Weak<tokio::sync::OwnedMutexGuard<()>>>, reply: oneshot::Sender<()> },
    LiveText { reply: oneshot::Sender<Option<String>> },
    Discard { reply: oneshot::Sender<()> },
    Shutdown { reply: oneshot::Sender<()> },
}
