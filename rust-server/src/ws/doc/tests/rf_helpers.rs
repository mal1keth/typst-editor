//! Helpers more than one of the test modules use.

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
) -> (Tx, Budgets) {
    let own = deps(w, save_ms, gc_ms, limits);
    let budgets = budgets.unwrap_or_else(|| own.budgets.clone());
    let ledger = ledger.unwrap_or_else(|| own.ledger.clone());
    (start_main(gen, DocDeps { budgets: budgets.clone(), ledger, ..own }, w.reg.clone()), budgets)
}

pub(super) fn released(w: &World, gen: u64) -> bool {
    w.reg.released.lock().unwrap().iter().any(|(k, g)| k == "p:main.typ" && *g == gen)
}

/// The files in `DATA_DIR/recovery/<project>/`, as (name, content), by name.
pub(super) fn recovery_files(w: &World, project: &str) -> Vec<(String, String)> {
    let dir = w.st.storage.data_dir().join("recovery").join(project);
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut v: Vec<(String, String)> = rd
        .map(|e| e.unwrap())
        .map(|e| (e.file_name().to_string_lossy().into_owned(), std::fs::read_to_string(e.path()).unwrap_or_default()))
        .collect();
    v.sort();
    v
}

/// The recovered texts of project `p`: a file still being written (`.tmp`) does not count.
pub(super) fn recovered(w: &World) -> Vec<String> {
    recovery_files(w, "p").into_iter().filter(|(n, _)| n.ends_with(".typ")).map(|(_, text)| text).collect()
}

/// Sends Shutdown to a live actor and waits at most `secs` seconds for its answer.
pub(super) async fn shutdown_within(tx: &Tx, secs: u64) {
    let (reply, r) = oneshot::channel();
    tx.send(DocCmd::Shutdown { reply }).expect("the actor is gone");
    let _ = tokio::time::timeout(Duration::from_secs(secs), r).await.expect("Shutdown not answered in time");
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

/// The (user, summary) of every History entry of `p`, oldest first.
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

/// `prefix`, then as many ones as make a frame of about `bytes` bytes, then `]}`.
pub(super) fn big_numbers(prefix: &str, bytes: usize) -> String {
    let n = (bytes - prefix.len() - 4) / 2;
    format!("{prefix}{}]}}", vec!["1"; n].join(","))
}

pub(super) fn awareness_frame(bytes: usize) -> String {
    big_numbers(r#"{"type":"awareness","state":["#, bytes)
}
