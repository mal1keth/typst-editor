//! D-512: the document's state on disk, over kills, stops and outside changes.

use std::fs;
use std::path::PathBuf;

use super::rf_helpers::*;
use super::*;
use crate::ws::doc::frames::LAST_PARTS;
use crate::ws::wire::{encode_frame, Wire};
use crate::ws::{journal, lock, Collab, CollabDeps};

fn live(w: &World, path: &str) -> PathBuf {
    w.st.storage.data_dir().join("live/p").join(path)
}

/// What a server killed now would leave of `p:main.typ`, in a world of its own.
async fn killed(w: &World, tx: &Tx) -> World {
    live_text(tx).await;
    let after = world_at("p", false, &[("main.typ", disk(w).unwrap().as_bytes())]);
    fs::create_dir_all(live(&after, "")).unwrap();
    fs::copy(live(w, "main.typ"), live(&after, "main.typ")).unwrap();
    until(|| tx.send(DocCmd::Shutdown { reply: oneshot::channel().0 }).is_err()).await;
    after
}

/// The tab comes back as the web client does: it merges the sync and sends its state.
async fn back(tab: &mut Tab, tx: &Tx, user: &str, seq: u32) {
    let mut sock = attach(tx, tab.id, Some(user), Permission::Write).await;
    let sync = sock.next_of("sync").await.unwrap();
    assert_eq!(sync["lineage"], tab.sync["lineage"]);
    apply(&tab.d, &sync);
    tab.sock = sock;
    tab.send_state(tx, seq);
}

/// Every update that came for the tab so far.
async fn take(tab: &mut Tab) {
    while let Some(o) = tab.quiet(150).await {
        if let Out::Text(t) = o {
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["type"] == "update" {
                apply(&tab.d, &v);
            }
        }
    }
}

fn collab(w: &World) -> Collab {
    let st = &w.st;
    Collab::new(CollabDeps {
        config: st.config.clone(),
        db: st.db.clone(),
        storage: st.storage.clone(),
        thumbnails: st.thumbnails.clone(),
        locks: st.project_locks.clone(),
        shutdown: st.shutdown.clone(),
        pool: None,
    })
}

async fn unsaved(w: &World, typed: &str) -> (Tx, Tab) {
    let tx = spawn_doc(w, 1, 60_000, 60_000, "");
    let a = open(&tx, 1, "u", 41).await;
    a.edit(&tx, 0, typed, 1);
    live_text(&tx).await;
    (tx, a)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_tabs_go_on_after_a_kill() {
    let w = world();
    let (tx, mut a) = unsaved(&w, "A").await;
    let mut b = open(&tx, 2, "v", 42).await;
    b.edit(&tx, 6, "B", 1);
    take(&mut a).await;
    assert_eq!(a.text(), "AHelloB");
    let w = killed(&w, &tx).await;
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    // Typed while the server is down.
    a.t.insert(&mut a.d.transact_mut(), 0, "1");
    b.t.remove_range(&mut b.d.transact_mut(), 1, 5);
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    back(&mut a, &tx, "u", 2).await;
    back(&mut b, &tx, "v", 2).await;
    take(&mut a).await;
    take(&mut b).await;
    assert_eq!((a.text(), b.text()), ("1AB".to_owned(), "1AB".to_owned()));
    // Both still own what they type with.
    a.edit(&tx, 3, "a", 3);
    saved_seq(&mut a, 3).await;
    b.edit(&tx, 0, "b", 3);
    saved_seq(&mut b, 3).await;
    shutdown(&tx).await;
    assert_eq!(disk(&w).as_deref(), Some("b1ABa"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typing_a_kill_left_unsaved_is_saved_under_its_writers_name() {
    let w = world();
    let (tx, _a) = unsaved(&w, "A").await;
    let w = killed(&w, &tx).await;
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    until(|| disk(&w).as_deref() == Some("AHello")).await;
    shutdown(&tx).await;
    let rows = history_rows(&w).await;
    assert_eq!(rows.iter().map(|r| r.0.as_deref()).collect::<Vec<_>>(), [Some("u")]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_outside_change_while_down_wins_and_the_unsaved_typing_goes_to_history() {
    let w = world();
    let (tx, mut a) = unsaved(&w, "MINE ").await;
    let w = killed(&w, &tx).await;
    w.st.storage.write_file("p", "main.typ", b"Hello outside").unwrap();
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    back(&mut a, &tx, "u", 2).await;
    assert_eq!(a.text(), "Hello outside");
    // The same again: what the start wrote into the document is in its file.
    let w2 = killed(&w, &tx).await;
    let tx = spawn_doc(&w2, 1, 50, 60_000, "");
    back(&mut a, &tx, "u", 3).await;
    assert_eq!(a.text(), "Hello outside");
    a.edit(&tx, 0, "x", 4);
    saved_seq(&mut a, 4).await;
    shutdown(&tx).await;
    assert_eq!(disk(&w2).as_deref(), Some("xHello outside"));
    let rows = history_rows(&w).await;
    assert_eq!(rows.iter().map(|r| r.0.as_deref()).collect::<Vec<_>>(), [Some("u")]);
}

/// The kill comes while the text is being written: before it is on disk, or just after.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_cut_short_is_no_outside_change() {
    for on_disk in ["Hello", "AHello"] {
        let w = world();
        let guard = w.st.project_locks.lock("p").await;
        let tx = spawn_doc(&w, 1, 50, 60_000, "");
        let mut a = open(&tx, 1, "u", 41).await;
        a.edit(&tx, 0, "A", 1);
        tokio::time::sleep(Duration::from_millis(200)).await;
        a.edit(&tx, 0, "B", 2);
        let after = {
            live_text(&tx).await;
            let after = world_at("p", false, &[("main.typ", on_disk.as_bytes())]);
            fs::create_dir_all(live(&after, "")).unwrap();
            fs::copy(live(&w, "main.typ"), live(&after, "main.typ")).unwrap();
            after
        };
        drop(guard);
        shutdown(&tx).await;
        let tx = spawn_doc(&after, 1, 50, 60_000, "");
        back(&mut a, &tx, "u", 3).await;
        assert_eq!(a.text(), "BAHello");
        until(|| disk(&after).as_deref() == Some("BAHello")).await;
        shutdown(&tx).await;
        assert_eq!(history_rows(&after).await.len(), 1);
    }
}

/// `reload` writes into the document itself: a tab that saw it must find it after a kill.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reload_is_kept_too() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = open(&tx, 1, "u", 41).await;
    w.st.storage.write_file("p", "main.typ", b"new text").unwrap();
    reload(&tx).await;
    take(&mut a).await;
    let w = killed(&w, &tx).await;
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    back(&mut a, &tx, "u", 1).await;
    assert_eq!(a.text(), "new text");
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn after_the_machine_restarted_only_a_closed_state_is_used() {
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    let other_boot = |w: &World| {
        let file = live(w, "main.typ");
        let mut bytes = fs::read(&file).unwrap();
        let id = boot.trim().as_bytes();
        let at: Vec<usize> = (0..bytes.len() - id.len()).filter(|&i| bytes[i..].starts_with(id)).collect();
        for i in at {
            bytes[i..i + id.len()].fill(b'0');
        }
        fs::write(file, bytes).unwrap();
    };
    let w = world();
    let (tx, a) = unsaved(&w, "A").await;
    let w2 = killed(&w, &tx).await;
    other_boot(&w2);
    let tx = spawn_doc(&w2, 1, 60_000, 60_000, "");
    let b = open(&tx, 2, "u", 42).await;
    assert_ne!(b.sync["lineage"], a.sync["lineage"]);
    assert_eq!(b.text(), "Hello");
    shutdown(&tx).await;
    // `killed` stopped this one as a deploy does.
    other_boot(&w);
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let b = open(&tx, 2, "u", 42).await;
    assert_eq!((&b.sync["lineage"], b.text().as_str()), (&a.sync["lineage"], "AHello"));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_damaged_file_is_never_more_than_a_new_lineage() {
    let w = world();
    let (tx, a) = unsaved(&w, "A").await;
    let w = killed(&w, &tx).await;
    let whole = fs::read(live(&w, "main.typ")).unwrap();
    // A last record that the kill cut short.
    let cut = [&whole[..], &[0, 0, 1, 0, b'U', 0]].concat();
    let mut bad = whole.clone();
    bad[60..].iter_mut().for_each(|b| *b ^= 0x5a);
    for (bytes, same) in [(cut, true), (bad, false), (Vec::new(), false), (vec![0xff; 100], false)] {
        w.st.storage.write_file("p", "main.typ", b"Hello").unwrap();
        fs::write(live(&w, "main.typ"), bytes).unwrap();
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
        let b = open(&tx, 2, "u", 42).await;
        assert_eq!(b.sync["lineage"] == a.sync["lineage"], same);
        assert_eq!(b.text(), if same { "AHello" } else { "Hello" });
        shutdown(&tx).await;
        until(|| tx.is_closed()).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_folds_a_long_run_of_changes() {
    let w = world();
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    let mut a = open(&tx, 1, "u", 41).await;
    for i in 0..5 {
        a.edit(&tx, 0, &"x".repeat(250_000), 2 * i + 1);
        a.t.remove_range(&mut a.d.transact_mut(), 0, 250_000);
        a.send_state(&tx, 2 * i + 2);
        live_text(&tx).await;
    }
    let size = || fs::metadata(live(&w, "main.typ")).unwrap().len();
    assert!(size() > journal::FOLD_BYTES);
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Flush { held: None, reply }).unwrap();
    r.await.unwrap();
    saved_seq(&mut a, 10).await;
    until(|| size() < 10_000).await;
    let w = killed(&w, &tx).await;
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    back(&mut a, &tx, "u", 11).await;
    assert_eq!(a.text(), "Hello");
    shutdown(&tx).await;
}

/// The idle clean-up keeps what somebody wrote or deleted, and nothing of a document that was only read.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_idle_document_goes_on_later_if_it_was_edited() {
    for (text, after) in [("", "new"), ("Hello", "ello"), ("Hello", "Hello")] {
        let w = world_at("p", false, &[("main.typ", text.as_bytes())]);
        let tx = spawn_doc(&w, 1, 60_000, 50, "");
        let a = open(&tx, 1, "u", 41).await;
        match after {
            "new" => a.edit(&tx, 0, "new", 1),
            "ello" => {
                a.t.remove_range(&mut a.d.transact_mut(), 0, 1);
                a.send_state(&tx, 1);
            }
            _ => {}
        }
        live_text(&tx).await;
        tx.send(DocCmd::Detach { conn_id: 1 }).unwrap();
        until(|| tx.is_closed()).await;
        assert_eq!(disk(&w).as_deref(), Some(after));
        let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
        let b = open(&tx, 2, "u", 42).await;
        assert_eq!(b.text(), after);
        assert_eq!(b.sync["lineage"] == a.sync["lineage"], text != after);
        shutdown(&tx).await;
    }
}

/// A restore is in the history at once, before the text is saved.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_restore_before_a_kill_is_not_recorded_again() {
    let w = world();
    let (tx, a) = unsaved(&w, "A").await;
    let base = sv(&a.d);
    a.t.insert(&mut a.d.transact_mut(), 0, "B");
    send(&tx, &a, frame(&whole(&a.d), Some(2), Some(&base), None));
    let w = killed(&w, &tx).await;
    let tx = spawn_doc(&w, 1, 50, 60_000, "");
    until(|| disk(&w).as_deref() == Some("BAHello")).await;
    shutdown(&tx).await;
    assert!(history_rows(&w).await.is_empty(), "the first server recorded it");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_discarded_document_leaves_nothing() {
    let w = world();
    let (tx, _a) = unsaved(&w, "A").await;
    live_text(&tx).await;
    assert!(live(&w, "main.typ").exists());
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Discard { reply }).unwrap();
    r.await.unwrap();
    assert!(!live(&w, "main.typ").exists());
}

/// What is left of a file `a` or a folder `a/` that is gone does not keep the other from being kept.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_leftover_state_makes_way() {
    let w = world();
    for (leftover, path) in [("a", "a/b.typ"), ("c.typ/d.typ", "c.typ")] {
        fs::create_dir_all(live(&w, leftover).parent().unwrap()).unwrap();
        fs::write(live(&w, leftover), "old").unwrap();
        w.st.storage.write_file("p", path, b"x").unwrap();
        let tx = spawn_at(&w, "p", path, 60_000, "");
        let a = open(&tx, 1, "u", 41).await;
        a.edit(&tx, 0, "y", 1);
        assert_eq!(live_text(&tx).await.as_deref(), Some("yx"));
        assert!(live(&w, path).is_file());
        assert!(!live(&w, leftover).is_file());
        shutdown(&tx).await;
    }
}

#[tokio::test]
async fn a_moved_file_or_folder_takes_its_state_along() {
    let w = world();
    let put = |path: &str, s: &str| {
        fs::create_dir_all(live(&w, path).parent().unwrap()).unwrap();
        fs::write(live(&w, path), s).unwrap();
    };
    let read = |path: &str| fs::read_to_string(live(&w, path)).ok();
    put("a.typ", "a");
    put("d/x.typ", "x");
    put("new.typ", "left over");
    put("e", "left over");
    journal::rename(&w.st.storage, "p", "a.typ", "new.typ");
    journal::rename(&w.st.storage, "p", "d", "e/f");
    journal::rename(&w.st.storage, "p", "none.typ", "new2.typ");
    assert_eq!((read("a.typ"), read("new.typ").as_deref()), (None, Some("a")));
    assert_eq!((read("d/x.typ"), read("e/f/x.typ").as_deref()), (None, Some("x")));
    assert!(journal::usage(&w.st.storage, "p").unwrap() > 0);
    // A kill between moving or deleting a text and its state: the next start drops the state.
    assert!(journal::sweep(&w.st.storage).is_empty());
    assert!(!w.st.storage.data_dir().join("live/p").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_start_settles_what_a_kill_left() {
    let w = world();
    let (tx, a) = unsaved(&w, "A").await;
    let w = killed(&w, &tx).await;
    let c = collab(&w);
    c.settle().await;
    assert_eq!(disk(&w).as_deref(), Some("AHello"));
    assert!(journal::sweep(&w.st.storage).is_empty(), "closed");
    c.settled("p").await;
    let tx = spawn_doc(&w, 1, 60_000, 60_000, "");
    assert_eq!(open(&tx, 2, "u", 42).await.sync["lineage"], a.sync["lineage"]);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_killed_a_start_is_set_aside() {
    let w = world();
    let (tx, _a) = unsaved(&w, "A").await;
    let w = killed(&w, &tx).await;
    journal::mark_tried(&w.st.storage, "p", "main.typ").unwrap();
    // A normal stop while it was being settled does not count against it.
    journal::unmark_tried(&w.st.storage, "p", "main.typ");
    assert_eq!(journal::sweep(&w.st.storage).len(), 1);
    journal::mark_tried(&w.st.storage, "p", "main.typ").unwrap();
    let c = collab(&w);
    c.settle().await;
    assert_eq!(disk(&w).as_deref(), Some("Hello"));
    assert!(!live(&w, "main.typ").exists());
    assert!(w.st.storage.data_dir().join("live-aside/p/main.typ").exists());
}

/// A start that is stopped while it settles a document does not hold that against the document.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_while_settling_is_not_the_files_fault() {
    let w = world();
    let (tx, _a) = unsaved(&w, "A").await;
    let w = killed(&w, &tx).await;
    // The document's opening waits for the database.
    let (db, (held, release)) = (w.st.db.clone(), std::sync::mpsc::channel::<()>());
    let busy = std::thread::spawn(move || db.call_blocking(move |_| Ok(release.recv().is_ok())));
    tokio::time::sleep(Duration::from_millis(100)).await;
    let c = collab(&w);
    let settling = tokio::spawn(async move { c.settle().await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!settling.is_finished());
    w.st.shutdown.trigger();
    settling.await.unwrap();
    let left = fs::read(live(&w, "main.typ")).unwrap();
    held.send(()).unwrap();
    busy.join().unwrap().unwrap();
    let next = world();
    fs::create_dir_all(live(&next, "")).unwrap();
    fs::write(live(&next, "main.typ"), left).unwrap();
    collab(&next).settle().await;
    assert_eq!(disk(&next).as_deref(), Some("AHello"));
}

/// A project whose documents are not settled yet is not read; the others are.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requests_wait_for_their_projects_documents() {
    let w = world();
    let c = collab(&w);
    let guard = w.st.project_locks.lock("p").await;
    lock(&c.inner.settling).insert("p".into());
    c.settled("other").await;
    let c2 = c.clone();
    let waiting = tokio::spawn(async move { c2.settled("p").await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!waiting.is_finished());
    lock(&c.inner.settling).remove("p");
    drop(guard);
    waiting.await.unwrap();
}

/// Whoever types on a slow disk is not told to slow down, in v2 or v3: the writes to the document's
/// file are on nobody's account.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_disk_is_charged_to_nobody() {
    const SLOW: Duration = Duration::from_millis(100);
    const FRAMES: u32 = 3;
    for (gen, wire, restore) in [(95_101, Wire::V2, false), (95_102, Wire::V3, false), (95_103, Wire::V2, true)] {
        let w = world();
        let tx = spawn_doc(&w, gen, 60_000, 60_000, "");
        let mut sock = attach_wire(&tx, 1, Some("u"), Permission::Write, wire, None).await;
        // Always the v2 sync: the text is the same.
        let sync = attach(&tx, 2, Some("v"), Permission::Write).await.next_of("sync").await.unwrap();
        let (d, t) = client(&sync, 41);
        journal::tests_hook::slow_down(w.st.storage.data_dir(), SLOW);
        let started = Instant::now();
        for seq in 1..=FRAMES {
            let base = sv(&d);
            t.insert(&mut d.transact_mut(), 0, "x");
            if wire == Wire::V3 {
                let bytes = encode_frame(2, &[format!(r#"{{"seq":{seq}}}"#).as_bytes(), &whole(&d)]);
                tx.send(DocCmd::BinaryFrame { conn_id: 1, bytes, permit: Default::default() }).unwrap();
            } else {
                send(&tx, &sock, frame(&whole(&d), Some(seq), restore.then_some(&base), None));
            }
        }
        assert_eq!(live_text(&tx).await.as_deref(), Some("xxxHello"));
        assert!(started.elapsed() >= SLOW * FRAMES, "the disk was not slow");
        let charged: Vec<f64> = {
            let parts = LAST_PARTS.lock().unwrap_or_else(|e| e.into_inner());
            parts.iter().filter(|p| p.0 == gen).map(|p| p.1.full_ms()).collect()
        };
        assert_eq!(charged.len(), FRAMES as usize);
        // The cheapest: any one of them may have waited for a processor.
        let least = charged.iter().copied().fold(f64::MAX, f64::min);
        assert!(least < SLOW.as_millis() as f64, "{wire:?}, restore {restore}: charged {charged:?} ms");
        assert!(sock.quiet(1).await.is_some(), "it was answered");
        shutdown(&tx).await;
    }
}
