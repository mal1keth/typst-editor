//! D-217: the actor's fair frame queue. Frames wait in one FIFO per key (the budget's shed key);
//! `pop` serves the keys round robin, one frame per turn, so a key with a deep backlog does not
//! hold up another key's next frame. One socket has one key, so its frames never reorder.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

pub(super) struct FairQueue<T> {
    /// Keys with queued items, in first-arrival order; the front is served next.
    ring: VecDeque<Arc<str>>,
    queues: HashMap<Arc<str>, VecDeque<(u64, T)>>,
    len: usize,
}

impl<T> FairQueue<T> {
    pub(super) fn new() -> Self {
        FairQueue { ring: VecDeque::new(), queues: HashMap::new(), len: 0 }
    }

    pub(super) fn push(&mut self, key: Arc<str>, conn: u64, item: T) {
        match self.queues.get_mut(&key) {
            Some(q) => q.push_back((conn, item)),
            None => {
                self.ring.push_back(key.clone());
                self.queues.insert(key, VecDeque::from([(conn, item)]));
            }
        }
        self.len += 1;
    }

    /// The next item: the front key's oldest, then that key moves to the back of the ring.
    pub(super) fn pop(&mut self) -> Option<(u64, T)> {
        let key = self.ring.pop_front()?;
        let q = self.queues.get_mut(&key)?;
        let out = q.pop_front();
        if q.is_empty() {
            self.queues.remove(&key);
        } else {
            self.ring.push_back(key);
        }
        if out.is_some() {
            self.len -= 1;
        }
        out
    }

    /// Every queued item of `conn`, in order; they leave the queue.
    pub(super) fn take_conn(&mut self, conn: u64) -> Vec<T> {
        let mut out = Vec::new();
        for q in self.queues.values_mut() {
            let mut keep = VecDeque::with_capacity(q.len());
            for (c, item) in q.drain(..) {
                if c == conn {
                    out.push(item);
                } else {
                    keep.push_back((c, item));
                }
            }
            *q = keep;
        }
        self.len -= out.len();
        let queues = &mut self.queues;
        queues.retain(|_, q| !q.is_empty());
        self.ring.retain(|k| queues.contains_key(k));
        out
    }

    pub(super) fn len(&self) -> usize {
        self.len
    }

    pub(super) fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub(super) fn clear(&mut self) {
        self.ring.clear();
        self.queues.clear();
        self.len = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn k(s: &str) -> Arc<str> {
        Arc::from(s)
    }

    #[test]
    fn round_robin_over_keys_fifo_within_a_key() {
        let mut q = FairQueue::new();
        for i in 0..3 {
            q.push(k("a"), 1, format!("a{i}"));
        }
        q.push(k("b"), 2, "b0".to_string());
        q.push(k("c"), 3, "c0".to_string());
        q.push(k("b"), 2, "b1".to_string());
        assert_eq!(q.len(), 6);
        let order: Vec<String> = std::iter::from_fn(|| q.pop()).map(|(_, s)| s).collect();
        assert_eq!(order, ["a0", "b0", "c0", "a1", "b1", "a2"]);
        assert!(q.is_empty());
        assert!(q.pop().is_none());
    }

    #[test]
    fn take_conn_returns_one_sockets_items_in_order() {
        let mut q = FairQueue::new();
        q.push(k("a"), 1, 10);
        q.push(k("a"), 2, 20);
        q.push(k("a"), 1, 11);
        q.push(k("b"), 3, 30);
        assert_eq!(q.take_conn(1), vec![10, 11]);
        assert_eq!(q.len(), 2);
        assert_eq!(q.take_conn(9), Vec::<i32>::new());
        assert_eq!(q.pop(), Some((2, 20)));
        assert_eq!(q.pop(), Some((3, 30)));
    }

    #[test]
    fn emptied_keys_leave_the_ring_and_rejoin_at_the_back() {
        let mut q = FairQueue::new();
        q.push(k("a"), 1, 1);
        q.push(k("b"), 2, 2);
        assert_eq!(q.take_conn(1), vec![1]);
        assert_eq!(q.ring.len(), 1);
        q.push(k("a"), 1, 3);
        assert_eq!(q.pop(), Some((2, 2)));
        assert_eq!(q.pop(), Some((1, 3)));
        assert!(q.ring.is_empty() && q.queues.is_empty());
        q.push(k("z"), 5, 9);
        q.clear();
        assert!(q.is_empty() && q.ring.is_empty() && q.queues.is_empty());
    }
}
