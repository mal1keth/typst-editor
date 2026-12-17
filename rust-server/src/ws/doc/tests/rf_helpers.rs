#![allow(dead_code)]
//! Shared helpers of the review-fix tests (copied from the review's repro patch).

use super::*;

/// As `world()`, with the reset window of the registry set to `window`.
pub(super) fn world_with_reset_window(window: Duration) -> World {
    let mut w = world();
    w.reg = Arc::new(Reg { released: Mutex::default(), resets: Mutex::default(), window });
    w
}

/// As `spawn_doc` (file `p:main.typ`), with the budgets and memory ledger optionally supplied.
/// Returns the mailbox and the budgets the actor uses.
pub(super) fn spawn_doc_with(
    w: &World,
    gen: u64,
    save_ms: u64,
    gc_ms: u64,
    limits: &str,
    budgets: Option<Budgets>,
    ledger: Option<MemoryLedger>,
) -> (mpsc::UnboundedSender<DocCmd>, Budgets) {
    let mut l = Limits::from_config(&w.st.config);
    l.apply_overrides(limits);
    let (tx, rx) = mpsc::unbounded_channel();
    let budgets = budgets.unwrap_or_else(|| Budgets::new(&l));
    let deps = DocDeps {
        save_debounce: Duration::from_millis(save_ms),
        gc_delay: Duration::from_millis(gc_ms),
        budgets: budgets.clone(),
        limits: l,
        persist: PersistDeps {
            db: w.st.db.clone(),
            storage: w.st.storage.clone(),
            locks: w.st.project_locks.clone(),
            thumbnails: w.st.thumbnails.clone(),
            shutdown: w.st.shutdown.clone(),
        },
        saved_seqs: Arc::new(Mutex::new(SavedSeqs::new(100))),
        ledger: ledger.unwrap_or_else(|| MemoryLedger::new(1 << 30)),
        pool: None,
        handle: Handle::current(),
    };
    start("p:main.typ".into(), "p".into(), "main.typ".into(), gen, rx, deps, w.reg.clone()).unwrap();
    (tx, budgets)
}

pub(super) fn awareness_frame(bytes: usize) -> String {
    // {"type":"awareness","state":[0,0,0,...]} of about `bytes` bytes.
    let n = (bytes - 40) / 2;
    let mut s = String::with_capacity(bytes);
    s.push_str(r#"{"type":"awareness","state":["#);
    for i in 0..n {
        if i > 0 {
            s.push(',');
        }
        s.push('0');
    }
    s.push_str("]}");
    s
}

pub(super) fn vu(out: &mut Vec<u8>, mut n: u64) {
    loop {
        let b = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            out.push(b);
            break;
        }
        out.push(b | 0x80);
    }
}

/// k one-char string structs of client `c`, each with origin (s, 0): YATA siblings.
pub(super) fn siblings(s: u64, c: u64, k: u64) -> Vec<u8> {
    let mut u = Vec::new();
    vu(&mut u, 1);
    vu(&mut u, k);
    vu(&mut u, c);
    vu(&mut u, 0);
    for _ in 0..k {
        u.push(0x84);
        vu(&mut u, s);
        vu(&mut u, 0);
        vu(&mut u, 1);
        u.push(b'x');
    }
    vu(&mut u, 0);
    u
}

pub(super) async fn history_rows(w: &World) -> Vec<(Option<String>, Option<String>)> {
    w.st.db
        .call(|c| {
            let mut st = c.prepare("SELECT user_id, summary FROM edit_history WHERE project_id = 'p' ORDER BY created_at, rowid")?;
            let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await
        .unwrap()
}

pub(super) fn big_numbers(prefix: &str, bytes: usize) -> String {
    let n = (bytes - prefix.len() - 4) / 2;
    let mut s = String::with_capacity(bytes);
    s.push_str(prefix);
    for i in 0..n {
        if i > 0 {
            s.push(',');
        }
        s.push('1');
    }
    s.push_str("]}");
    s
}
