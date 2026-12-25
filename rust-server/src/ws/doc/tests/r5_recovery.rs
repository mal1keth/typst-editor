//! D-202: the sync's `recovery` field and the `recovery` get/discard frames.

use super::*;
use crate::ws::recovery::{RecoveryEntry, RecoveryIndex};

struct RecReg {
    inner: Arc<Reg>,
    index: Arc<RecoveryIndex>,
}

impl DocRegistry for RecReg {
    fn release(&self, key: &str, gen: u64) {
        self.inner.release(key, gen)
    }
    fn claim_reset(&self, key: &str) -> bool {
        self.inner.claim_reset(key)
    }
    fn recovery(&self) -> Option<Arc<RecoveryIndex>> {
        Some(self.index.clone())
    }
}

/// An actor for `p:main.typ` whose registry carries `index`.
fn spawn_with_index(w: &World, gen: u64, index: Arc<RecoveryIndex>) -> mpsc::UnboundedSender<DocCmd> {
    let l = Limits::from_config(&w.st.config);
    let (tx, rx) = mpsc::unbounded_channel();
    let deps = DocDeps {
        save_debounce: Duration::from_secs(60),
        gc_delay: Duration::from_secs(60),
        budgets: Budgets::new(&l),
        limits: l,
        persist: PersistDeps {
            db: w.st.db.clone(),
            storage: w.st.storage.clone(),
            locks: w.st.project_locks.clone(),
            thumbnails: w.st.thumbnails.clone(),
            shutdown: w.st.shutdown.clone(),
        },
        saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(100))),
        ledger: MemoryLedger::new(1 << 30),
        pool: None,
        handle: Handle::current(),
    };
    let reg = Arc::new(RecReg { inner: w.reg.clone(), index });
    start("p:main.typ".into(), "p".into(), "main.typ".into(), gen, rx, deps, reg).unwrap();
    tx
}

async fn attach_as(tx: &mpsc::UnboundedSender<DocCmd>, id: u64, identity: &str, perm: Permission) -> Sock {
    let (out, rx) = mpsc::unbounded_channel();
    let conn = ConnInit {
        id,
        out,
        queued: Arc::new(AtomicUsize::new(0)),
        permission: perm,
        user: None,
        identity: identity.into(),
        seq_key: format!("k:session{id:04}"),
        owner_sid: format!("sid:session{id:04}"),
        revoke: Default::default(),
        wire: crate::ws::wire::Wire::V2,
        resume: None,
    };
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Attach { conn, missing: false, reply }).unwrap();
    assert_eq!(r.await.unwrap(), AttachReply::Attached);
    Sock { id, rx, seen: Vec::new() }
}

/// Two recovery files (one hashed-style with a sidecar) for `main.typ`; returns the index.
fn index_for(w: &World) -> (Arc<RecoveryIndex>, Vec<std::path::PathBuf>) {
    let dir = w.st.storage.data_dir().join("recovery-test");
    std::fs::create_dir_all(&dir).unwrap();
    let (f1, f2, side) = (dir.join("a.100.typ"), dir.join("a.200.typ"), dir.join("a.200.path"));
    std::fs::write(&f1, "old \"text\"\n").unwrap();
    std::fs::write(&f2, "unsaved edits é").unwrap();
    std::fs::write(&side, "main.typ").unwrap();
    let e = |at: u64, file: &std::path::Path, sidecar: Option<&std::path::Path>| RecoveryEntry {
        project_id: "p".into(),
        path: "main.typ".into(),
        at_ms: at,
        file: file.to_path_buf(),
        sidecar: sidecar.map(|s| s.to_path_buf()),
    };
    (Arc::new(RecoveryIndex::new(vec![e(100, &f1, None), e(200, &f2, Some(&side))])), vec![f1, f2, side])
}

fn rframe(op: &str, at: u64) -> String {
    format!(r#"{{"type":"recovery","op":"{op}","at":{at}}}"#)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_an_account_writer_is_told() {
    let w = world();
    let (index, _) = index_for(&w);
    let tx = spawn_with_index(&w, 97_001, index);
    let mut owner = attach_as(&tx, 1, "user:u", Permission::Owner).await;
    let mut link = attach_as(&tx, 2, "links:u:abc", Permission::Write).await;
    let mut reader = attach_as(&tx, 3, "read:user:v", Permission::Read).await;
    let mut reader_acct = attach_as(&tx, 4, "user:v", Permission::Read).await;
    assert_eq!(owner.next_of("sync").await.unwrap()["recovery"], serde_json::json!([200, 100]));
    assert!(link.next_of("sync").await.unwrap().get("recovery").is_none());
    assert!(reader.next_of("sync").await.unwrap().get("recovery").is_none());
    assert!(reader_acct.next_of("sync").await.unwrap().get("recovery").is_none());
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn get_answers_the_text_and_a_missing_entry_is_gone() {
    let w = world();
    let (index, _) = index_for(&w);
    let tx = spawn_with_index(&w, 97_002, index);
    let mut s = attach_as(&tx, 1, "user:u", Permission::Owner).await;
    s.next_of("sync").await.unwrap();
    send(&tx, &s, rframe("get", 200));
    let v = s.next_of("recovery").await.unwrap();
    assert_eq!(v, serde_json::json!({"type":"recovery","at":200,"text":"unsaved edits é"}));
    send(&tx, &s, rframe("get", 999));
    let v = s.next_of("recovery").await.unwrap();
    assert_eq!(v, serde_json::json!({"type":"recovery","at":999,"gone":true}));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_over_four_mib_is_too_large() {
    let w = world();
    let (index, files) = index_for(&w);
    std::fs::write(&files[1], vec![b'x'; 4 * 1024 * 1024 + 1]).unwrap();
    let tx = spawn_with_index(&w, 97_003, index);
    let mut s = attach_as(&tx, 1, "user:u", Permission::Owner).await;
    s.next_of("sync").await.unwrap();
    send(&tx, &s, rframe("get", 200));
    let v = s.next_of("recovery").await.unwrap();
    assert_eq!(v, serde_json::json!({"type":"recovery","at":200,"error":"tooLarge"}));
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn discard_deletes_file_and_sidecar_and_the_next_sync_has_no_entry() {
    let w = world();
    let (index, files) = index_for(&w);
    let tx = spawn_with_index(&w, 97_004, index);
    let mut s = attach_as(&tx, 1, "user:u", Permission::Owner).await;
    s.next_of("sync").await.unwrap();
    send(&tx, &s, rframe("discard", 200));
    let v = s.next_of("recovery").await.unwrap();
    assert_eq!(v, serde_json::json!({"type":"recovery","at":200,"gone":true}));
    assert!(!files[1].exists() && !files[2].exists());
    assert!(files[0].exists());
    let mut s2 = attach_as(&tx, 2, "user:u", Permission::Owner).await;
    assert_eq!(s2.next_of("sync").await.unwrap()["recovery"], serde_json::json!([100]));
    send(&tx, &s2, rframe("discard", 100));
    s2.next_of("recovery").await.unwrap();
    let mut s3 = attach_as(&tx, 3, "user:u", Permission::Owner).await;
    assert!(s3.next_of("sync").await.unwrap().get("recovery").is_none());
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_frame_in_flight_is_dropped() {
    let w = world();
    let (index, files) = index_for(&w);
    // A pipe: reading entry 200 waits until it is written to, so its reply is still due.
    std::fs::remove_file(&files[1]).unwrap();
    assert!(std::process::Command::new("mkfifo").arg(&files[1]).status().unwrap().success());
    let tx = spawn_with_index(&w, 97_005, index);
    let mut s = attach_as(&tx, 1, "user:u", Permission::Owner).await;
    s.next_of("sync").await.unwrap();
    send(&tx, &s, rframe("get", 200));
    send(&tx, &s, rframe("get", 100));
    live_text(&tx).await; // answered after both frames
    // Its own thread: the write waits for the reader, and forever if there is none.
    std::thread::spawn(move || std::fs::write(&files[1], "unsaved"));
    let v = s.next_of("recovery").await.unwrap();
    assert_eq!(v["at"], 200);
    assert!(s.quiet(300).await.is_none(), "the second frame was answered");
    // Busy cleared: a later frame is answered.
    send(&tx, &s, rframe("get", 100));
    assert_eq!(s.next_of("recovery").await.unwrap()["at"], 100);
    shutdown(&tx).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn readers_and_share_links_get_no_reply() {
    let w = world();
    let (index, files) = index_for(&w);
    let tx = spawn_with_index(&w, 97_006, index);
    let mut reader = attach_as(&tx, 1, "user:v", Permission::Read).await;
    let mut link = attach_as(&tx, 2, "links:u:abc", Permission::Write).await;
    reader.next_of("sync").await.unwrap();
    link.next_of("sync").await.unwrap();
    send(&tx, &reader, rframe("get", 200));
    send(&tx, &link, rframe("discard", 200));
    assert!(reader.quiet(300).await.is_none());
    assert!(link.quiet(300).await.is_none());
    assert!(files[1].exists());
    shutdown(&tx).await;
}
