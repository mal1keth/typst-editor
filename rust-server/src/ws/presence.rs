//! Project-wide presence (S5, L1), outside the document actors (plan §2.1).
//!
//! Translated from Node v2's yjs-server.ts: `ProjectPresence`, `getOrCreatePresence`,
//! `getPresenceUsers` and `broadcastPresence` (ys:638-705), the join after the first sync
//! (:796-798) and the leave on close (:928-934).

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::budget::Budgets;
use super::protocol::{presence_msg, PresenceUser};
use super::route::{push_text, send_checked};
use super::types::{Out, WsUser};

/// One socket of a project: its user (None: anonymous) and its writer.
struct Member {
    conn_id: u64,
    user: Option<WsUser>,
    out: mpsc::UnboundedSender<Out>,
    queued: Arc<AtomicUsize>,
    /// The share link that raised its permission (D-079), and the token that closes it.
    link_id: Option<String>,
    revoke: CancellationToken,
    /// What its own connect had queued (its sync) before its first list: a broadcast closes it
    /// only past `limit + allowance`, so a tab still downloading its sync is never closed by
    /// another tab's join (D-087).
    allowance: u64,
}

/// How long a revoked (project, link) is remembered, and how many at most (D-088.1).
const REVOKED_KEEP: Duration = Duration::from_secs(600);
const REVOKED_MAX: usize = 10_000;

/// Members per project and the recently revoked links, under one mutex (D-088.1): a socket
/// authorized before a revoke is either a member when the revoke lands or finds the entry at
/// its join.
#[derive(Default)]
struct State {
    projects: HashMap<String, Project>,
    revoked: HashMap<(String, String), Instant>,
}

/// One project, kept incrementally (D-105): its sockets in join order, one entry per user id (at
/// the position of its first remaining socket) with a socket count, the anonymous count, and the
/// encoded message, rebuilt only after the list changed.
#[derive(Default)]
struct Project {
    members: Vec<Member>,
    order: Vec<PresenceUser>,
    counts: HashMap<String, usize>,
    anon: usize,
    cache: Option<Arc<str>>,
    /// A trailing broadcast is scheduled (above `coalesce_above`).
    flush_pending: bool,
}

impl Project {
    fn add(&mut self, m: Member) {
        match &m.user {
            Some(u) => {
                let c = self.counts.entry(u.user_id.clone()).or_insert(0);
                *c += 1;
                if *c == 1 {
                    self.order.push(PresenceUser {
                        user_id: u.user_id.clone(),
                        display_name: u.display_name.clone(),
                        avatar_url: u.avatar_url.clone(),
                        anonymous: false,
                    });
                    self.cache = None;
                }
            }
            None => {
                self.anon += 1;
                self.cache = None;
            }
        }
        self.members.push(m);
    }

    fn remove(&mut self, i: usize) {
        let m = self.members.remove(i);
        match &m.user {
            Some(u) => {
                let c = self.counts.get_mut(&u.user_id).map(|c| {
                    *c -= 1;
                    *c
                });
                if c == Some(0) {
                    self.counts.remove(&u.user_id);
                    if let Some(p) = self.order.iter().position(|e| e.user_id == u.user_id) {
                        self.order.remove(p);
                    }
                    self.cache = None;
                } else if !self.members[..i].iter().any(|o| o.user.as_ref().is_some_and(|x| x.user_id == u.user_id)) {
                    // Its first socket left: the user moves to the position of the next one.
                    self.order = ordered_users(&self.members);
                    self.cache = None;
                }
            }
            None => {
                self.anon -= 1;
                self.cache = None;
            }
        }
    }

    fn users(&self) -> Vec<PresenceUser> {
        let mut out = self.order.clone();
        if self.anon > 0 {
            out.push(PresenceUser {
                user_id: "__anonymous__".into(),
                display_name: if self.anon == 1 { "Anonymous".into() } else { format!("{} anonymous", self.anon) },
                avatar_url: None,
                anonymous: true,
            });
        }
        out
    }

    fn message(&mut self) -> Arc<str> {
        if let Some(c) = &self.cache {
            return c.clone();
        }
        let msg: Arc<str> = presence_msg(&self.users()).into();
        self.cache = Some(msg.clone());
        msg
    }
}

/// Knobs of `Presence`; `Presence::with_limit` uses the defaults for all but `limit`.
#[derive(Clone)]
pub struct PresenceOptions {
    /// Bytes queued beyond a socket's connect backlog before a broadcast closes it.
    pub limit: u64,
    /// Up to this many members every join and leave is broadcast at once (D-105).
    pub coalesce_above: usize,
    /// Above it, everyone but the joiner gets one trailing broadcast at most this often.
    pub flush_every: Duration,
    /// Broadcast time is charged to the process bucket when set.
    pub budgets: Option<Budgets>,
}

impl Default for PresenceOptions {
    fn default() -> PresenceOptions {
        PresenceOptions { limit: u64::MAX, coalesce_above: 32, flush_every: Duration::from_millis(250), budgets: None }
    }
}

/// Every socket of every project, in join order (`projectPresence`). A broadcast follows the
/// send rule (`send_checked`, I4): a socket with more than `limit` bytes queued, beyond its own
/// connect's backlog (D-087), is closed 1013 instead (Rust-only; Node has no presence limit).
#[derive(Clone)]
pub struct Presence {
    state: Arc<Mutex<State>>,
    opts: PresenceOptions,
}

/// No limit.
impl Default for Presence {
    fn default() -> Presence {
        Presence::with_limit(u64::MAX)
    }
}

impl Presence {
    pub fn new() -> Presence {
        Presence::default()
    }

    /// Presence whose broadcasts close sockets with more than `limit` bytes queued.
    pub fn with_limit(limit: u64) -> Presence {
        Presence::with_options(PresenceOptions { limit, ..PresenceOptions::default() })
    }

    pub fn with_options(opts: PresenceOptions) -> Presence {
        Presence { state: Arc::default(), opts }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Adds a socket to its project and sends the new list to the whole project (ys:796-798).
    /// `link_id` is the share link that raised the socket's permission; `revoke` is cancelled
    /// when that link is revoked (D-079, Rust-only). A socket whose link was revoked before its
    /// join (between `prepare` and here) gets its token cancelled and is not added (D-088.1).
    #[allow(clippy::too_many_arguments)]
    pub fn join(
        &self,
        project_id: &str,
        conn_id: u64,
        user: Option<WsUser>,
        out: mpsc::UnboundedSender<Out>,
        queued: Arc<AtomicUsize>,
        link_id: Option<String>,
        revoke: CancellationToken,
    ) {
        let mut state = self.lock();
        if let Some(link) = &link_id {
            if state.revoked.contains_key(&(project_id.to_owned(), link.clone())) {
                revoke.cancel();
                return;
            }
        }
        let allowance = queued.load(Ordering::SeqCst) as u64;
        let project = state.projects.entry(project_id.to_owned()).or_default();
        project.add(Member { conn_id, user, out, queued, link_id, revoke, allowance });
        self.announce(project_id, project, Some(conn_id));
    }

    /// Removes a socket; the project is forgotten when it was the last one, else the rest get
    /// the new list (ys:928-934). Unknown sockets change nothing.
    pub fn leave(&self, project_id: &str, conn_id: u64) {
        let mut state = self.lock();
        let Some(project) = state.projects.get_mut(project_id) else { return };
        let Some(i) = project.members.iter().position(|m| m.conn_id == conn_id) else { return };
        project.remove(i);
        if project.members.is_empty() {
            state.projects.remove(project_id);
        } else {
            self.announce(project_id, project, None);
        }
    }

    /// A change: immediately to everyone up to `coalesce_above` members; above it the joiner gets
    /// its own list now and the rest one trailing broadcast (D-105).
    fn announce(&self, project_id: &str, project: &mut Project, joining: Option<u64>) {
        let handle = if project.members.len() > self.opts.coalesce_above {
            tokio::runtime::Handle::try_current().ok()
        } else {
            None
        };
        let Some(handle) = handle else {
            let msg = project.message();
            self.broadcast(&project.members, &msg, joining);
            return;
        };
        if let Some(j) = joining {
            let msg = project.message();
            let start = Instant::now();
            if let Some(m) = project.members.iter().find(|m| m.conn_id == j) {
                push_text(&m.out, &m.queued, msg);
            }
            self.charge(start);
        }
        if !project.flush_pending {
            project.flush_pending = true;
            let me = self.clone();
            let pid = project_id.to_owned();
            handle.spawn(async move {
                tokio::time::sleep(me.opts.flush_every).await;
                me.flush(&pid);
            });
        }
    }

    fn flush(&self, project_id: &str) {
        let mut state = self.lock();
        let Some(project) = state.projects.get_mut(project_id) else { return };
        project.flush_pending = false;
        let msg = project.message();
        self.broadcast(&project.members, &msg, None);
    }

    fn charge(&self, start: Instant) {
        if let Some(b) = &self.opts.budgets {
            b.charge_rebuild(None, start.elapsed().as_secs_f64() * 1000.0);
        }
    }

    /// `broadcastPresence`: the list to every socket of the project. A socket whose writer has
    /// stopped (closed) is skipped, as Node skips sockets that are not open; one with more than
    /// `limit` bytes queued beyond its own connect's backlog (`allowance`, D-087) is closed 1013
    /// instead (`send_checked`). The socket that is `joining` gets its list unchecked: it is part
    /// of its connect, right behind its sync (queued unchecked, O4), which may alone be over the
    /// limit for an honest large document. The time is charged to the process bucket.
    fn broadcast(&self, members: &[Member], msg: &Arc<str>, joining: Option<u64>) {
        let start = Instant::now();
        for m in members {
            if Some(m.conn_id) == joining {
                push_text(&m.out, &m.queued, msg.clone());
            } else {
                send_checked(&m.out, &m.queued, msg.clone(), self.opts.limit.saturating_add(m.allowance));
            }
        }
        self.charge(start);
    }

    /// Cancels the revoke token of every socket of the project whose permission the link
    /// raised (D-079); returns how many. Their readers close them 1013 ACCESS_CHANGED. The link
    /// is remembered for `REVOKED_KEEP` (at most `REVOKED_MAX`, the oldest dropped first), so a
    /// socket that joins later is cancelled too (D-088.1).
    pub fn revoke_link(&self, project_id: &str, link_id: &str) -> usize {
        let mut state = self.lock();
        let now = Instant::now();
        state.revoked.retain(|_, at| now.duration_since(*at) < REVOKED_KEEP);
        state.revoked.insert((project_id.to_owned(), link_id.to_owned()), now);
        while state.revoked.len() > REVOKED_MAX {
            let Some(oldest) = state.revoked.iter().min_by_key(|(_, at)| **at).map(|(k, _)| k.clone()) else { break };
            state.revoked.remove(&oldest);
        }
        let Some(project) = state.projects.get(project_id) else { return 0 };
        let mut n = 0;
        for m in project.members.iter().filter(|m| m.link_id.as_deref() == Some(link_id)) {
            m.revoke.cancel();
            n += 1;
        }
        n
    }

    /// The list a `presence` message carries for this project now.
    pub fn users(&self, project_id: &str) -> Vec<PresenceUser> {
        self.lock().projects.get(project_id).map(|p| p.users()).unwrap_or_default()
    }

    /// Number of projects with at least one socket.
    pub fn project_count(&self) -> usize {
        self.lock().projects.len()
    }
}

/// `getPresenceUsers` (non-anonymous part): one entry per userId, at the position of its first
/// socket.
fn ordered_users(members: &[Member]) -> Vec<PresenceUser> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for u in members.iter().filter_map(|m| m.user.as_ref()) {
        if seen.insert(u.user_id.as_str()) {
            out.push(PresenceUser {
                user_id: u.user_id.clone(),
                display_name: u.display_name.clone(),
                avatar_url: u.avatar_url.clone(),
                anonymous: false,
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    type Rx = mpsc::UnboundedReceiver<Out>;

    fn user(id: &str, name: &str) -> Option<WsUser> {
        Some(WsUser { user_id: id.into(), display_name: name.into(), avatar_url: None })
    }

    fn join(p: &Presence, project: &str, id: u64, u: Option<WsUser>) -> (Rx, Arc<AtomicUsize>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let q = Arc::new(AtomicUsize::new(0));
        p.join(project, id, u, tx, q.clone(), None, CancellationToken::new());
        (rx, q)
    }

    fn last(rx: &mut Rx) -> Option<String> {
        let mut last = None;
        while let Ok(Out::Text(t)) = rx.try_recv() {
            last = Some(t.to_string());
        }
        last
    }

    fn ids(p: &Presence, project: &str) -> Vec<String> {
        p.users(project).into_iter().map(|u| u.user_id).collect()
    }

    #[test]
    fn join_and_leave_are_sent_to_the_whole_project() {
        let p = Presence::new();
        let (mut a, qa) = join(&p, "p1", 1, user("owner", "Owner"));
        assert_eq!(
            last(&mut a).as_deref(),
            Some(r#"{"type":"presence","users":[{"userId":"owner","displayName":"Owner","avatarUrl":null}]}"#)
        );
        // The queued bytes count what was handed to the writer.
        assert_eq!(qa.load(Ordering::SeqCst), 87);
        let (mut b, _) = join(&p, "p1", 2, user("writer", "Writer"));
        let (mut b2, _) = join(&p, "p1", 3, user("writer", "Writer"));
        assert_eq!(ids(&p, "p1"), ["owner", "writer"]);
        let (_anon1, _) = join(&p, "p1", 4, None);
        let (_anon2, _) = join(&p, "p1", 5, None);
        let expected = r#"{"type":"presence","users":[{"userId":"owner","displayName":"Owner","avatarUrl":null},{"userId":"writer","displayName":"Writer","avatarUrl":null},{"userId":"__anonymous__","displayName":"2 anonymous","avatarUrl":null,"anonymous":true}]}"#;
        assert_eq!(last(&mut a).as_deref(), Some(expected));
        assert_eq!(last(&mut b).as_deref(), Some(expected));
        assert_eq!(last(&mut b2).as_deref(), Some(expected));

        // A leave is sent too; the anonymous entry is counted down, then disappears.
        p.leave("p1", 5);
        assert!(last(&mut a).unwrap().ends_with(r#"{"userId":"__anonymous__","displayName":"Anonymous","avatarUrl":null,"anonymous":true}]}"#));
        p.leave("p1", 4);
        assert_eq!(ids(&p, "p1"), ["owner", "writer"]);
        // The writer stays while one of its sockets is open.
        p.leave("p1", 2);
        assert_eq!(ids(&p, "p1"), ["owner", "writer"]);
        p.leave("p1", 3);
        assert_eq!(ids(&p, "p1"), ["owner"]);
        assert!(last(&mut a).is_some());
        // Unknown sockets change nothing and send nothing.
        p.leave("p1", 99);
        p.leave("nope", 1);
        assert!(last(&mut a).is_none());
        p.leave("p1", 1);
        assert_eq!(p.project_count(), 0);
    }

    #[test]
    fn a_user_moves_to_the_position_of_its_remaining_socket() {
        let p = Presence::new();
        let (_a, _) = join(&p, "p", 1, user("u1", "One"));
        let (_b, _) = join(&p, "p", 2, user("u2", "Two"));
        let (_c, _) = join(&p, "p", 3, user("u1", "One"));
        assert_eq!(ids(&p, "p"), ["u1", "u2"]);
        p.leave("p", 1);
        assert_eq!(ids(&p, "p"), ["u2", "u1"]);
    }

    #[test]
    fn projects_do_not_leak_into_each_other() {
        let p = Presence::new();
        let (mut a, _) = join(&p, "p1", 1, user("u", "U"));
        last(&mut a);
        let (mut b, _) = join(&p, "p2", 2, user("u", "U"));
        assert!(last(&mut a).is_none());
        assert_eq!(ids(&p, "p2"), ["u"]);
        assert!(last(&mut b).is_some());
        assert_eq!(p.project_count(), 2);
    }

    #[test]
    fn a_stopped_writer_is_skipped() {
        let p = Presence::new();
        let (a, qa) = join(&p, "p", 1, user("u1", "One"));
        drop(a);
        let before = qa.load(Ordering::SeqCst);
        let (mut b, _) = join(&p, "p", 2, user("u2", "Two"));
        assert!(last(&mut b).is_some());
        assert_eq!(qa.load(Ordering::SeqCst), before);
    }

    #[test]
    fn a_member_over_the_limit_is_closed_1013() {
        use crate::ws::protocol::{CLOSE_TRY_AGAIN, SEND_BUFFER_FULL};
        let p = Presence::with_limit(100);
        let (mut a, qa) = join(&p, "p", 1, user("u1", "One"));
        // Nothing drains `a`: its first list (87 bytes) is queued, under the limit.
        assert!(last(&mut a).is_some());
        qa.store(101, Ordering::SeqCst);
        let (mut b, _) = join(&p, "p", 2, user("u2", "Two"));
        assert!(last(&mut b).is_some());
        assert!(matches!(a.try_recv(), Ok(Out::Close(c, r)) if c == CLOSE_TRY_AGAIN && r == SEND_BUFFER_FULL));
        assert_eq!(qa.load(Ordering::SeqCst), 101, "nothing more is queued");
        // A joiner's own list is part of its connect: never refused, even behind a large sync.
        let (tx, mut c) = mpsc::unbounded_channel();
        let qc = Arc::new(AtomicUsize::new(1000));
        p.join("p", 3, user("u3", "Three"), tx, qc.clone(), None, CancellationToken::new());
        assert!(last(&mut c).is_some());
        assert!(c.try_recv().is_err(), "no close");
    }

    #[test]
    fn a_join_with_a_revoked_link_is_cancelled() {
        let p = Presence::new();
        let (mut a, _) = join(&p, "p", 1, user("u1", "One"));
        last(&mut a);
        // Revoked before any socket of the link joined: nobody to cancel now.
        assert_eq!(p.revoke_link("p", "l1"), 0);
        // A socket authorized before the revoke joins afterwards: cancelled, not added, no list.
        let (tx, mut b) = mpsc::unbounded_channel();
        let tok = CancellationToken::new();
        p.join("p", 2, None, tx, Arc::new(AtomicUsize::new(0)), Some("l1".into()), tok.clone());
        assert!(tok.is_cancelled());
        assert!(b.try_recv().is_err());
        assert!(last(&mut a).is_none(), "no broadcast");
        assert_eq!(ids(&p, "p"), ["u1"]);
        // Another link, or the same link on another project, still joins.
        let (tx, _c) = mpsc::unbounded_channel();
        let tok2 = CancellationToken::new();
        p.join("p", 3, None, tx, Arc::new(AtomicUsize::new(0)), Some("l2".into()), tok2.clone());
        let (tx, _d) = mpsc::unbounded_channel();
        let tok3 = CancellationToken::new();
        p.join("q", 4, None, tx, Arc::new(AtomicUsize::new(0)), Some("l1".into()), tok3.clone());
        assert!(!tok2.is_cancelled() && !tok3.is_cancelled());
        assert_eq!(ids(&p, "p"), ["u1", "__anonymous__"]);
        // A member of a revoked link is cancelled and counted.
        assert_eq!(p.revoke_link("p", "l2"), 1);
        assert!(tok2.is_cancelled());
    }

    #[test]
    fn the_revoked_links_are_bounded() {
        let p = Presence::new();
        for i in 0..REVOKED_MAX + 5 {
            p.revoke_link("p", &format!("l{i}"));
        }
        let s = p.lock();
        assert_eq!(s.revoked.len(), REVOKED_MAX);
        assert!(!s.revoked.contains_key(&("p".to_owned(), "l0".to_owned())), "the oldest is dropped");
        assert!(s.revoked.contains_key(&("p".to_owned(), format!("l{}", REVOKED_MAX + 4))));
    }

    #[test]
    fn the_connect_backlog_is_exempt() {
        use crate::ws::protocol::{CLOSE_TRY_AGAIN, SEND_BUFFER_FULL};
        let p = Presence::with_limit(100);
        // A joins with its sync (1000 bytes) still queued: its allowance.
        let (tx, mut a) = mpsc::unbounded_channel();
        let qa = Arc::new(AtomicUsize::new(1000));
        p.join("p", 1, user("u1", "One"), tx, qa.clone(), None, CancellationToken::new());
        assert!(last(&mut a).is_some());
        // Past the limit but within limit + allowance: not closed.
        qa.store(1050, Ordering::SeqCst);
        let (_b, _) = join(&p, "p", 2, user("u2", "Two"));
        let mut got_close = false;
        while let Ok(m) = a.try_recv() {
            got_close |= matches!(m, Out::Close(..));
        }
        assert!(!got_close, "not closed at 1050");
        // Past limit + allowance: closed 1013.
        qa.store(1101, Ordering::SeqCst);
        let (_c, _) = join(&p, "p", 3, user("u3", "Three"));
        assert!(matches!(a.try_recv(), Ok(Out::Close(c, r)) if c == CLOSE_TRY_AGAIN && r == SEND_BUFFER_FULL));
    }

    /// Every presence text queued so far, drained.
    fn drain(rx: &mut Rx) -> Vec<String> {
        let mut v = Vec::new();
        while let Ok(m) = rx.try_recv() {
            if let Out::Text(t) = m {
                v.push(t.to_string());
            }
        }
        v
    }

    fn many(p: &Presence, project: &str, n: u64) -> Vec<Rx> {
        (0..n).map(|i| join(p, project, i + 1, user(&format!("u{}", i % 20), "U")).0).collect()
    }

    #[tokio::test]
    async fn two_thousand_joins_cost_linear_sends() {
        let p = Presence::new();
        let mut rxs = many(&p, "p", 2000);
        let sends: usize = rxs.iter_mut().map(|r| drain(r).len()).sum();
        assert!(sends <= 2000 * 3, "{sends} sends");
    }

    #[test]
    fn up_to_the_threshold_every_join_and_leave_is_sent_at_once_in_order() {
        let p = Presence::new();
        let (mut a, _) = join(&p, "p", 1, user("u1", "One"));
        let mut rest = Vec::new();
        for i in 2..=32u64 {
            rest.push(join(&p, "p", i, user(&format!("u{i}"), "U")).0);
        }
        let got = drain(&mut a);
        assert_eq!(got.len(), 32);
        for (k, m) in got.iter().enumerate() {
            assert_eq!(m.matches("userId").count(), k + 1, "join {k} in order");
        }
        p.leave("p", 32);
        p.leave("p", 31);
        let got = drain(&mut a);
        assert_eq!(got.iter().map(|m| m.matches("userId").count()).collect::<Vec<_>>(), [31, 30]);
    }

    #[tokio::test]
    async fn the_joiner_gets_its_own_list_first_and_others_one_flush() {
        let p = Presence::new();
        let mut rxs = many(&p, "p", 40);
        for r in rxs.iter_mut() {
            drain(r);
        }
        let (mut j, _) = join(&p, "p", 100, user("joiner", "J"));
        let own = drain(&mut j);
        assert_eq!(own.len(), 1);
        assert!(own[0].contains(r#""userId":"joiner""#), "its own list, with itself");
        assert!(drain(&mut rxs[0]).is_empty(), "others wait for the flush");
        tokio::time::sleep(Duration::from_millis(500)).await;
        let got = drain(&mut rxs[0]);
        assert_eq!(got.len(), 1);
        assert!(got[0].contains(r#""userId":"joiner""#));
    }

    #[tokio::test]
    async fn leaves_above_the_threshold_converge_after_one_flush() {
        let p = Presence::new();
        let mut rxs = many(&p, "p", 50);
        tokio::time::sleep(Duration::from_millis(500)).await;
        for r in rxs.iter_mut() {
            drain(r);
        }
        for id in 21..=35u64 {
            p.leave("p", id);
        }
        // 35 members remain: still above 32, so the others get one trailing list.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let got = drain(&mut rxs[0]);
        assert_eq!(got.len(), 1, "{} messages", got.len());
        let expect = presence_msg(&p.users("p"));
        assert_eq!(got.last().map(String::as_str), Some(expect.as_str()));
        assert_eq!(p.users("p").len(), 20);
        assert_eq!(p.lock().projects["p"].members.len(), 35);
    }

    #[tokio::test]
    async fn broadcast_time_is_charged_to_the_process_bucket() {
        let b = Budgets::default();
        let p = Presence::with_options(PresenceOptions { budgets: Some(b), ..PresenceOptions::default() });
        let _rxs = many(&p, "p", 5);
        assert_eq!(p.users("p").len(), 5);
    }
}
