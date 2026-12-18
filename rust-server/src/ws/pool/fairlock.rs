//! D-218: a lock that hands itself to waiting keys in turn (one waiter per key per round), so a
//! sender with many queued jobs cannot starve another key's one. With `fair` off it is a FIFO.
//! The data lives in a tokio mutex; this layer only decides who may take it next.

use std::collections::{HashMap, VecDeque};
use std::ops::{Deref, DerefMut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as SyncMutex, MutexGuard as SyncGuard};

use tokio::sync::{Mutex, MutexGuard, Notify};

#[derive(Debug, Default)]
struct Waiter {
    granted: AtomicBool,
    cancelled: AtomicBool,
    notify: Notify,
}

#[derive(Debug, Default)]
struct State {
    held: bool,
    queues: HashMap<Arc<str>, VecDeque<Arc<Waiter>>>,
    ring: VecDeque<Arc<str>>,
    fifo: VecDeque<Arc<Waiter>>,
}

#[derive(Debug)]
pub(super) struct FairLock<T> {
    inner: Mutex<T>,
    state: SyncMutex<State>,
    fair: bool,
}

/// The lock's holder; dropping it hands the lock to the next waiter.
#[derive(Debug)]
pub(super) struct FairGuard<'a, T> {
    lock: &'a FairLock<T>,
    inner: Option<MutexGuard<'a, T>>,
}

/// A queued waiter: dropped before its grant it is skipped; dropped after, it passes the lock on.
struct Armed<'a, T> {
    lock: &'a FairLock<T>,
    waiter: Arc<Waiter>,
    done: bool,
}

impl<T> FairLock<T> {
    pub(super) fn new(value: T, fair: bool) -> FairLock<T> {
        FairLock { inner: Mutex::new(value), state: SyncMutex::new(State::default()), fair }
    }

    fn st(&self) -> SyncGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) async fn lock(&self, key: &str) -> FairGuard<'_, T> {
        let waiter = {
            let mut st = self.st();
            if !st.held && st.ring.is_empty() && st.fifo.is_empty() {
                st.held = true;
                None
            } else {
                let w = Arc::new(Waiter::default());
                if self.fair {
                    let q = st.queues.entry(Arc::from(key)).or_default();
                    let first = q.is_empty();
                    q.push_back(w.clone());
                    if first {
                        st.ring.push_back(Arc::from(key));
                    }
                } else {
                    st.fifo.push_back(w.clone());
                }
                Some(w)
            }
        };
        if let Some(waiter) = waiter {
            let mut armed = Armed { lock: self, waiter, done: false };
            while !armed.waiter.granted.load(Ordering::Acquire) {
                armed.waiter.notify.notified().await;
            }
            // Granted and polled: the guard below owns the release.
            armed.done = true;
        }
        // The previous holder dropped its inner guard before granting, so this does not wait.
        let inner = match self.inner.try_lock() {
            Ok(g) => g,
            Err(_) => self.inner.lock().await,
        };
        FairGuard { lock: self, inner: Some(inner) }
    }

    /// Gives the lock to the next live waiter, or marks it free.
    fn release(&self) {
        let mut st = self.st();
        if self.fair {
            while let Some(key) = st.ring.pop_front() {
                let Some(q) = st.queues.get_mut(&key) else { continue };
                let mut found = None;
                while let Some(w) = q.pop_front() {
                    if !w.cancelled.load(Ordering::Acquire) {
                        found = Some(w);
                        break;
                    }
                }
                if q.is_empty() {
                    st.queues.remove(&key);
                } else {
                    st.ring.push_back(key);
                }
                if let Some(w) = found {
                    w.granted.store(true, Ordering::Release);
                    w.notify.notify_one();
                    return;
                }
            }
        } else {
            while let Some(w) = st.fifo.pop_front() {
                if !w.cancelled.load(Ordering::Acquire) {
                    w.granted.store(true, Ordering::Release);
                    w.notify.notify_one();
                    return;
                }
            }
        }
        st.held = false;
    }
}

impl<T> Drop for Armed<'_, T> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        // Decided under the state lock, which also orders grants.
        let granted = {
            let _st = self.lock.st();
            if self.waiter.granted.load(Ordering::Acquire) {
                true
            } else {
                self.waiter.cancelled.store(true, Ordering::Release);
                false
            }
        };
        if granted {
            self.lock.release();
        }
    }
}

impl<T> Deref for FairGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        self.inner.as_deref().expect("guard is live")
    }
}

impl<T> DerefMut for FairGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        self.inner.as_deref_mut().expect("guard is live")
    }
}

impl<T> Drop for FairGuard<'_, T> {
    fn drop(&mut self) {
        self.inner = None;
        self.lock.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// Runs the waiters in the given (key, name) order behind a held lock; returns the grant order.
    async fn grant_order(fair: bool, waiters: &[(&'static str, &'static str)]) -> Vec<&'static str> {
        let lock = Arc::new(FairLock::new((), fair));
        let held = lock.lock("").await;
        let out = Arc::new(SyncMutex::new(Vec::new()));
        let mut tasks = Vec::new();
        for (key, name) in waiters {
            let (l, o) = (lock.clone(), out.clone());
            let (key, name) = (*key, *name);
            tasks.push(tokio::spawn(async move {
                let _g = l.lock(key).await;
                o.lock().unwrap().push(name);
            }));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        drop(held);
        for t in tasks {
            t.await.unwrap();
        }
        let v = out.lock().unwrap().clone();
        assert!(!lock.st().held);
        v
    }

    const W: [(&str, &str); 4] = [("A", "a1"), ("A", "a2"), ("A", "a3"), ("B", "b1")];

    #[tokio::test]
    async fn keys_take_turns() {
        assert_eq!(grant_order(true, &W).await, vec!["a1", "b1", "a2", "a3"]);
    }

    #[tokio::test]
    async fn unfair_is_fifo() {
        assert_eq!(grant_order(false, &W).await, vec!["a1", "a2", "a3", "b1"]);
    }

    #[tokio::test]
    async fn a_waiter_dropped_before_its_grant_is_skipped() {
        let lock = Arc::new(FairLock::new((), true));
        let held = lock.lock("").await;
        let l = lock.clone();
        let doomed = tokio::spawn(async move {
            let _g = l.lock("A").await;
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let l = lock.clone();
        let next = tokio::spawn(async move {
            let _g = l.lock("A").await;
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        doomed.abort();
        let _ = doomed.await;
        drop(held);
        tokio::time::timeout(Duration::from_secs(1), next).await.expect("no hang").unwrap();
        assert!(!lock.st().held);
    }

    #[tokio::test]
    async fn a_waiter_dropped_after_its_grant_passes_the_lock_on() {
        let lock = Arc::new(FairLock::new((), true));
        let held = lock.lock("").await;
        // Polled once (enqueued), then dropped without being polled again after the grant.
        let mut first = Box::pin(lock.lock("A"));
        assert!(!poll_once(&mut first).await);
        let l = lock.clone();
        let next = tokio::spawn(async move {
            let _g = l.lock("B").await;
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(held); // grants `first` (key A)
        drop(first); // granted, never polled again
        tokio::time::timeout(Duration::from_secs(1), next).await.expect("no hang").unwrap();
        assert!(!lock.st().held);
    }

    async fn poll_once<F: std::future::Future + Unpin>(f: &mut F) -> bool {
        std::future::poll_fn(|cx| std::task::Poll::Ready(std::pin::Pin::new(&mut *f).poll(cx).is_ready())).await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn random_lock_and_drop_tasks_end_free() {
        let lock = Arc::new(FairLock::new(0u64, true));
        let mut tasks = Vec::new();
        for i in 0..1000u64 {
            let l = lock.clone();
            tasks.push(tokio::spawn(async move {
                let key = ["a", "b", "c", "d"][(i % 4) as usize];
                let work = async {
                    let mut g = l.lock(key).await;
                    *g += 1;
                    if i % 7 == 0 {
                        tokio::task::yield_now().await;
                    }
                };
                if i % 5 == 0 {
                    let _ = tokio::time::timeout(Duration::from_micros(i % 50), work).await;
                } else {
                    work.await;
                }
            }));
            if i % 3 == 0 {
                if let Some(t) = tasks.get(i as usize / 2) {
                    if i % 9 == 0 {
                        t.abort();
                    }
                }
            }
        }
        for t in tasks {
            let _ = t.await;
        }
        assert!(!lock.st().held);
        let _g = lock.lock("z").await;
    }
}
