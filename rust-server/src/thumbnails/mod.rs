//! Template thumbnails: registry, per-slug debounce and one render worker (D-014, D-026).

pub mod render;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::mpsc;

use crate::config::Config;
use crate::db::Db;
use crate::error::AppError;
use crate::state::Shutdown;
use crate::templates::is_valid_template_slug;

/// When a render that ran out of time is tried again: twice, as a template may simply be too slow.
const RETRY_AFTER: [Duration; 2] = [Duration::from_secs(60), Duration::from_secs(600)];

struct Inner {
    config: Arc<Config>,
    db: Db,
    shutdown: Shutdown,
    /// project id -> template slug.
    registry: Mutex<HashMap<String, String>>,
    /// slug -> generation of its latest schedule call; a timer fires only if still current.
    generations: Mutex<HashMap<String, u64>>,
    /// The last generation given out: never used twice, as an old retry's timer may still sleep.
    last_generation: AtomicU64,
    /// Slugs queued or rendering right now, so start-up does not render a slug twice.
    active: Mutex<HashSet<String>>,
    /// Slugs to render, each with how often its render was tried again already.
    queue: OnceLock<mpsc::UnboundedSender<(String, usize)>>,
    retry_after: [Duration; 2],
}

#[derive(Clone)]
pub struct Thumbnails {
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl Thumbnails {
    pub fn new(config: Arc<Config>, db: Db, shutdown: Shutdown) -> Thumbnails {
        Thumbnails::with_retries(config, db, shutdown, RETRY_AFTER)
    }

    fn with_retries(config: Arc<Config>, db: Db, shutdown: Shutdown, retry_after: [Duration; 2]) -> Thumbnails {
        Thumbnails {
            inner: Arc::new(Inner {
                config,
                db,
                shutdown,
                registry: Mutex::new(HashMap::new()),
                generations: Mutex::new(HashMap::new()),
                last_generation: AtomicU64::new(0),
                active: Mutex::new(HashSet::new()),
                queue: OnceLock::new(),
                retry_after,
            }),
        }
    }

    /// The render queue sender; the single worker task is spawned on first use.
    fn queue(&self) -> &mpsc::UnboundedSender<(String, usize)> {
        self.inner.queue.get_or_init(|| {
            let (tx, mut rx) = mpsc::unbounded_channel::<(String, usize)>();
            let this = self.clone();
            tokio::spawn(async move {
                let inner = &this.inner;
                loop {
                    let (slug, retries) = tokio::select! {
                        _ = inner.shutdown.wait() => break,
                        s = rx.recv() => match s { Some(s) => s, None => break },
                    };
                    // Dropping the render future on shutdown kills the child (kill_on_drop).
                    tokio::select! {
                        _ = inner.shutdown.wait() => break,
                        timed_out = render::render_thumbnail(&inner.config, &inner.db, &slug) => {
                            if let (true, Some(delay)) = (timed_out, inner.retry_after.get(retries)) {
                                this.schedule_try(&slug, *delay, retries + 1);
                            }
                        }
                    }
                    lock(&inner.active).remove(&slug);
                }
            });
            tx
        })
    }

    /// Removes leftover temp files, registers every template project and schedules a
    /// render for each whose PNG is missing.
    pub async fn start(&self) {
        let dir = render::thumbnails_dir(&self.inner.config);
        let cleanup_dir = dir.clone();
        let cleaned = tokio::task::spawn_blocking(move || remove_stale_temp_files(&cleanup_dir)).await;
        match cleaned {
            Ok(Err(e)) => tracing::warn!("Thumbnails: could not remove leftover temp files: {e}"),
            Err(e) => tracing::warn!("Thumbnails: could not remove leftover temp files: {e}"),
            Ok(Ok(())) => {}
        }
        let rows = self
            .inner
            .db
            .call(|conn| {
                Ok(conn
                    .prepare("SELECT id, template_slug FROM projects WHERE is_template = 1 AND template_slug IS NOT NULL")?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .await;
        let rows = match rows {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!("Thumbnails: could not list template projects: {e:?}");
                return;
            }
        };
        for (id, slug) in rows {
            if !is_valid_template_slug(&slug) {
                continue;
            }
            self.register_template_project(&id, &slug);
            // Checked in this order: a render that finishes in between has its PNG in place.
            // A pending schedule (the seed's own, D-436) counts as busy, so a new template renders once.
            let busy = self.is_pending_or_active(&slug);
            if !busy && !dir.join(format!("{slug}.png")).exists() {
                self.schedule(&slug, Duration::ZERO);
            }
        }
    }

    /// True while a render of `slug` is scheduled (timer pending) or queued/rendering.
    /// Lock order is `active` then `generations`, as in the timer task, so a timer that
    /// is firing never shows as neither.
    fn is_pending_or_active(&self, slug: &str) -> bool {
        let active = lock(&self.inner.active);
        let gens = lock(&self.inner.generations);
        active.contains(slug) || gens.contains_key(slug)
    }

    /// Call after a project's files change: schedules a re-render if it is a template.
    pub fn notify_project_changed(&self, project_id: &str) {
        let slug = lock(&self.inner.registry).get(project_id).cloned();
        if let Some(slug) = slug {
            self.schedule(&slug, self.inner.config.thumbnail_debounce);
        }
    }

    pub fn register_template_project(&self, project_id: &str, slug: &str) {
        lock(&self.inner.registry).insert(project_id.to_string(), slug.to_string());
    }

    pub fn unregister_template_project(&self, project_id: &str) {
        lock(&self.inner.registry).remove(project_id);
    }

    /// Renders `slug` once `delay` has passed without another call for the same slug.
    pub fn schedule(&self, slug: &str, delay: Duration) {
        self.schedule_try(slug, delay, 0);
    }

    fn schedule_try(&self, slug: &str, delay: Duration, retries: usize) {
        let generation = {
            let mut gens = lock(&self.inner.generations);
            if retries > 0 && gens.contains_key(slug) {
                return; // a waiting change is rendered anyway
            }
            let g = self.inner.last_generation.fetch_add(1, Ordering::Relaxed) + 1;
            gens.insert(slug.to_string(), g);
            g
        };
        let this = self.clone();
        let slug = slug.to_string();
        tokio::spawn(async move {
            tokio::select! {
                _ = this.inner.shutdown.wait() => return,
                _ = tokio::time::sleep(delay) => {}
            }
            {
                let mut active = lock(&this.inner.active);
                let mut gens = lock(&this.inner.generations);
                if gens.get(&slug) != Some(&generation) {
                    return; // replaced by a newer schedule call
                }
                gens.remove(&slug);
                active.insert(slug.clone());
            }
            let _ = this.queue().send((slug, retries));
        });
    }

    pub fn thumbnail_file(&self, slug: &str) -> Result<PathBuf, AppError> {
        if !is_valid_template_slug(slug) {
            return Err(AppError::invalid_path());
        }
        Ok(render::thumbnails_dir(&self.inner.config).join(format!("{slug}.png")))
    }
}

/// Deletes temp outputs (`^\..*\.tmp\.png$`) left by renders a previous process did not finish.
fn remove_stale_temp_files(dir: &std::path::Path) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && name.ends_with(".tmp.png") && name.len() > ".tmp.png".len() {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::render::{failure_reason, first_time, imports_typst_package, RenderError};
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn test_thumbnails(dir: &std::path::Path) -> Thumbnails {
        let data = dir.to_string_lossy().into_owned();
        let config = Config::from_lookup(move |k| (k == "DATA_DIR").then(|| data.clone())).unwrap();
        let state = crate::state::AppState::new(config).unwrap();
        state.thumbnails
    }

    #[test]
    fn failure_reason_is_short() {
        let stderr = format!("\n  error: unknown variable: oops  \n\n second\nthird\nfourth\n{}", "x".repeat(5000));
        let r = failure_reason(&RenderError::Typst { stderr, status: "1".into() });
        assert_eq!(r, "error: unknown variable: oops / second / third");
        let long = "y".repeat(5000);
        let r = failure_reason(&RenderError::Typst { stderr: long, status: "1".into() });
        assert_eq!(r.chars().count(), 301);
        assert!(r.ends_with('…'));
        let r = failure_reason(&RenderError::Typst { stderr: "  \n".into(), status: "exit status: 1".into() });
        assert_eq!(r, "typst exited with exit status: 1");
        assert_eq!(failure_reason(&RenderError::TimedOut(Duration::from_secs(20))), "timed out after 20 s");
        assert_eq!(failure_reason(&RenderError::TimedOut(Duration::from_millis(150))), "timed out after 0.15 s");
        assert_eq!(failure_reason(&RenderError::OutOfMemory), "needed more than 1024 MB of memory");
    }

    #[test]
    fn missing_binary_warns_once() {
        let flag = AtomicBool::new(false);
        assert!(first_time(&flag));
        assert!(!first_time(&flag));
        assert!(!first_time(&flag));
    }

    #[test]
    fn imports_typst_package_scan() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::write(p.join("main.typ"), "#import \"lib.typ\": x").unwrap();
        std::fs::write(p.join("notes.txt"), "#import \"@preview/x:0.1.0\"").unwrap();
        assert!(!imports_typst_package(p).unwrap());
        std::fs::create_dir_all(p.join("a/b")).unwrap();
        std::fs::write(p.join("a/b/deep.typ"), "#import \"@local/pkg:1.0.0\": y").unwrap();
        assert!(imports_typst_package(p).unwrap());
        std::fs::remove_file(p.join("a/b/deep.typ")).unwrap();
        // Over 1 MiB: skipped.
        let mut big = "#import \"@preview/x:0.1.0\"\n".to_string();
        big.push_str(&" ".repeat(1024 * 1024));
        std::fs::write(p.join("big.typ"), big).unwrap();
        assert!(!imports_typst_package(p).unwrap());
        // Symlinks are not followed.
        #[cfg(unix)]
        {
            let other = tempfile::tempdir().unwrap();
            std::fs::write(other.path().join("pkg.typ"), "#import \"@preview/x:0.1.0\"").unwrap();
            std::os::unix::fs::symlink(other.path().join("pkg.typ"), p.join("link.typ")).unwrap();
            std::os::unix::fs::symlink(other.path(), p.join("linkdir")).unwrap();
            assert!(!imports_typst_package(p).unwrap());
        }
    }

    #[tokio::test]
    async fn thumbnail_file_rejects_invalid_slugs() {
        let dir = tempfile::tempdir().unwrap();
        let t = test_thumbnails(dir.path());
        for bad in ["../x", "a/b", "", "Bad", "legal"] {
            assert!(t.thumbnail_file(bad).is_err(), "{bad}");
        }
        assert_eq!(
            t.thumbnail_file("gst-invoice").unwrap(),
            t.inner.config.data_dir.join("thumbnails").join("gst-invoice.png")
        );
    }

    #[tokio::test]
    async fn schedule_coalesces_per_slug() {
        let dir = tempfile::tempdir().unwrap();
        let t = test_thumbnails(dir.path());
        // Nothing is registered in the DB, so renders are no-ops; observe the generation map.
        for _ in 0..5 {
            t.schedule("a", Duration::from_millis(80));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(lock(&t.inner.generations).get("a"), Some(&5));
        tokio::time::sleep(Duration::from_millis(250)).await;
        // Only the last timer fired and cleared the entry.
        assert!(lock(&t.inner.generations).get("a").is_none());
    }

    /// The stand-in for Typst is `sh`, which runs the project's file "compile".
    #[tokio::test]
    async fn only_a_render_that_ran_out_of_time_is_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let env = move |k: &str| match k {
            "DATA_DIR" => Some(data.clone()),
            "TYPST_BIN" => Some("/bin/sh".into()),
            "THUMBNAIL_TIMEOUT_MS" => Some("1000".into()),
            _ => None,
        };
        let st = crate::state::AppState::new(Config::from_lookup(env).unwrap()).unwrap();
        let t = Thumbnails::with_retries(st.config.clone(), st.db.clone(), st.shutdown.clone(), [Duration::from_millis(20); 2]);
        st.db
            .call_blocking(|c| {
                c.execute_batch(
                    "INSERT INTO users (id, auth_provider_id, display_name) VALUES ('u', 'u', 'U');
                     INSERT INTO projects (id, name, owner_id, is_template, template_slug) VALUES ('fails', 'F', 'u', 1, 'fails'), ('hangs', 'H', 'u', 1, 'hangs'), ('grows', 'G', 'u', 1, 'grows');",
                )?;
                Ok(())
            })
            .unwrap();
        // Ends as Typst does at the limit, once it has one. Without a limit it would hang, and run three times.
        let grows = r#"until [ "$(ulimit -v) $(ulimit -c)" = "1048576 0" ]; do sleep 0.01; done; echo "memory allocation of 8 bytes failed" >&2; kill -ABRT $$"#;
        let grows = if cfg!(target_os = "linux") { grows } else { "exit 1" };
        for (slug, end) in [("fails", "exit 1"), ("grows", grows), ("hangs", "exec sleep 60")] {
            let project = dir.path().join("projects").join(slug);
            std::fs::create_dir_all(&project).unwrap();
            std::fs::write(project.join("compile"), format!("echo run >> runs; {end}")).unwrap();
            t.schedule(slug, Duration::ZERO);
        }
        let runs = |slug: &str| std::fs::read_to_string(dir.path().join("projects").join(slug).join("runs")).map_or(0, |s| s.lines().count());
        for _ in 0..300 {
            if runs("hangs") >= 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!((runs("fails"), runs("grows"), runs("hangs")), (1, 1, 3));
        if cfg!(target_os = "linux") {
            let project = dir.path().join("projects/grows");
            let end = render::run_typst(&st.config, &["compile".into()], &project, &dir.path().join("packages")).await;
            assert!(matches!(end, Err(RenderError::OutOfMemory)), "{end:?}");
        }
        // A change that waits for its own render is not put off.
        t.schedule("hangs", Duration::from_secs(60));
        let waiting = lock(&t.inner.generations)["hangs"];
        t.schedule_try("hangs", Duration::from_secs(60), 1);
        assert_eq!(lock(&t.inner.generations)["hangs"], waiting);
        // The timer of a replaced retry doesn't fire for a later change.
        t.schedule("other", Duration::from_millis(300));
        t.schedule("other", Duration::ZERO);
        tokio::time::sleep(Duration::from_millis(100)).await;
        t.schedule("other", Duration::from_secs(60));
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(lock(&t.inner.generations).contains_key("other"));
    }

    #[tokio::test]
    async fn pending_schedule_counts_as_busy_for_startup() {
        let dir = tempfile::tempdir().unwrap();
        let t = test_thumbnails(dir.path());
        assert!(!t.is_pending_or_active("a"));
        t.schedule("a", Duration::from_millis(200));
        assert!(t.is_pending_or_active("a"));
        assert!(!t.is_pending_or_active("b"));
        lock(&t.inner.generations).clear();
        lock(&t.inner.active).insert("a".into());
        assert!(t.is_pending_or_active("a"));
    }

    #[tokio::test]
    async fn notify_schedules_only_registered_projects() {
        let dir = tempfile::tempdir().unwrap();
        let t = test_thumbnails(dir.path());
        t.notify_project_changed("p1");
        assert!(lock(&t.inner.generations).is_empty());
        t.register_template_project("p1", "slug-a");
        t.notify_project_changed("p1");
        assert_eq!(lock(&t.inner.generations).get("slug-a"), Some(&1));
        t.unregister_template_project("p1");
        t.notify_project_changed("p1");
        assert_eq!(lock(&t.inner.generations).get("slug-a"), Some(&1));
    }

    #[test]
    fn stale_temp_files_removed() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        for n in [".a.12345678.tmp.png", "a.png", "keep.tmp.png"] {
            std::fs::write(p.join(n), b"x").unwrap();
        }
        remove_stale_temp_files(p).unwrap();
        assert!(!p.join(".a.12345678.tmp.png").exists());
        assert!(p.join("a.png").exists());
        assert!(p.join("keep.tmp.png").exists());
    }
}
