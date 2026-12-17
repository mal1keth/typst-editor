//! Project-wide presence (S5, L1), outside the document actors (plan §2.1).
//!
//! Translated from Node v2's yjs-server.ts: `ProjectPresence`, `getOrCreatePresence`,
//! `getPresenceUsers` and `broadcastPresence` (ys:638-705), the join after the first sync
//! (:796-798) and the leave on close (:928-934).

use std::collections::HashMap;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;

use super::protocol::{presence_msg, PresenceUser};
use super::route::push_text;
use super::types::{Out, WsUser};

/// One socket of a project: its user (None: anonymous) and its writer.
struct Member {
    conn_id: u64,
    user: Option<WsUser>,
    out: mpsc::UnboundedSender<Out>,
    queued: Arc<AtomicUsize>,
}

/// Every socket of every project, in join order (`projectPresence`).
#[derive(Clone, Default)]
pub struct Presence {
    projects: Arc<Mutex<HashMap<String, Vec<Member>>>>,
}

impl Presence {
    pub fn new() -> Presence {
        Presence::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Vec<Member>>> {
        self.projects.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Adds a socket to its project and sends the new list to the whole project (ys:796-798).
    pub fn join(
        &self,
        project_id: &str,
        conn_id: u64,
        user: Option<WsUser>,
        out: mpsc::UnboundedSender<Out>,
        queued: Arc<AtomicUsize>,
    ) {
        let mut projects = self.lock();
        let members = projects.entry(project_id.to_owned()).or_default();
        members.push(Member { conn_id, user, out, queued });
        broadcast(members);
    }

    /// Removes a socket; the project is forgotten when it was the last one, else the rest get
    /// the new list (ys:928-934). Unknown sockets change nothing.
    pub fn leave(&self, project_id: &str, conn_id: u64) {
        let mut projects = self.lock();
        let Some(members) = projects.get_mut(project_id) else { return };
        let Some(i) = members.iter().position(|m| m.conn_id == conn_id) else { return };
        members.remove(i);
        if members.is_empty() {
            projects.remove(project_id);
        } else {
            broadcast(members);
        }
    }

    /// The list a `presence` message carries for this project now.
    pub fn users(&self, project_id: &str) -> Vec<PresenceUser> {
        self.lock().get(project_id).map(|m| presence_users(m)).unwrap_or_default()
    }

    /// Number of projects with at least one socket.
    pub fn project_count(&self) -> usize {
        self.lock().len()
    }
}

/// `getPresenceUsers`: one entry per userId, at the position of its first socket; anonymous
/// sockets become one trailing entry, counted.
fn presence_users(members: &[Member]) -> Vec<PresenceUser> {
    let mut out: Vec<PresenceUser> = Vec::new();
    let mut anon = 0usize;
    for m in members {
        match &m.user {
            Some(u) => {
                if !out.iter().any(|e| e.user_id == u.user_id) {
                    out.push(PresenceUser {
                        user_id: u.user_id.clone(),
                        display_name: u.display_name.clone(),
                        avatar_url: u.avatar_url.clone(),
                        anonymous: false,
                    });
                }
            }
            None => anon += 1,
        }
    }
    if anon > 0 {
        out.push(PresenceUser {
            user_id: "__anonymous__".into(),
            display_name: if anon == 1 { "Anonymous".into() } else { format!("{anon} anonymous") },
            avatar_url: None,
            anonymous: true,
        });
    }
    out
}

/// `broadcastPresence`: the list to every socket of the project. A socket whose writer has
/// stopped (closed) is skipped, as Node skips sockets that are not open.
fn broadcast(members: &[Member]) {
    let msg: Arc<str> = presence_msg(&presence_users(members)).into();
    for m in members {
        push_text(&m.out, &m.queued, msg.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    type Rx = mpsc::UnboundedReceiver<Out>;

    fn user(id: &str, name: &str) -> Option<WsUser> {
        Some(WsUser { user_id: id.into(), display_name: name.into(), avatar_url: None })
    }

    fn join(p: &Presence, project: &str, id: u64, u: Option<WsUser>) -> (Rx, Arc<AtomicUsize>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let q = Arc::new(AtomicUsize::new(0));
        p.join(project, id, u, tx, q.clone());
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
}
