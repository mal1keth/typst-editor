//! Per-project write lock (D-043): restores Node's check-then-write atomicity.

use std::collections::HashMap;
use std::sync::{Arc, Weak};

#[derive(Clone, Default)]
pub struct ProjectLocks(Arc<std::sync::Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>>);

impl ProjectLocks {
    /// Exclusive per-project guard; entries are dropped once no guard is alive.
    pub async fn lock(&self, project_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let mutex = {
            let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
            map.retain(|_, w| w.strong_count() > 0);
            match map.get(project_id).and_then(Weak::upgrade) {
                Some(m) => m,
                None => {
                    let m = Arc::new(tokio::sync::Mutex::new(()));
                    map.insert(project_id.to_owned(), Arc::downgrade(&m));
                    m
                }
            }
        };
        mutex.lock_owned().await
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.0.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn same_project_is_exclusive_and_entries_are_pruned() {
        let locks = ProjectLocks::default();
        let g = locks.lock("a").await;
        let l2 = locks.clone();
        let waiter = tokio::spawn(async move {
            let _g = l2.lock("a").await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiter.is_finished());
        // A different project is independent.
        drop(locks.lock("b").await);
        drop(g);
        tokio::time::timeout(Duration::from_secs(2), waiter).await.unwrap().unwrap();
        drop(locks.lock("c").await);
        assert_eq!(locks.len(), 1, "dead entries are pruned when a lock is taken");
    }
}
