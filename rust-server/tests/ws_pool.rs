//! The apply process pool (WS-04, plan §2.5), translated from Phase C's apply-pool.test.ts (tap)
//! as plan §8.1 maps it. Every test runs alone (the timing bounds need an idle machine and the
//! process check counts this test process's children) and ends with no worker left.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::{Duration, Instant};

use typst_editor_server::ws::ipc::{self, Frame};
use typst_editor_server::ws::pool::{ApplyOutcome, ApplyPool, LoadOutcome, PoolConfig};
use typst_editor_server::ws::worker::{FLAG_ERROR, FLAG_PENDING};
use yrs::block::ClientID;
use yrs::encoding::write::Write as YWrite;
use yrs::inspect::Inspect;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

/// The server's client id in Phase C's builders.
const S: u64 = 1_000_000;
const DEADLINE: Duration = Duration::from_millis(250);

static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn config() -> PoolConfig {
    PoolConfig {
        exe: PathBuf::from(env!("CARGO_BIN_EXE_typst-editor-server")),
        small_slots: 2,
        apply_deadline: DEADLINE,
        job_deadline: Duration::from_secs(2),
        load_deadline: Duration::from_secs(30),
        large_structs: 500_000,
        quarantine_for: Duration::from_secs(600),
        idle_drop: Duration::from_secs(600),
    }
}

/// Worker processes that are children of this test process.
fn workers() -> Vec<String> {
    let out = Command::new("pgrep")
        .args(["-P", &std::process::id().to_string(), "-f", "collab-worker"])
        .output()
        .expect("pgrep");
    String::from_utf8_lossy(&out.stdout).split_whitespace().map(str::to_owned).collect()
}

async fn finish(pool: &ApplyPool) {
    pool.shutdown().await;
    assert_eq!(workers(), Vec::<String>::new(), "a worker outlived shutdown");
}

// ------------------------------------------------------------------ documents ---

fn doc_with(client: u64) -> Doc {
    Doc::with_options(Options {
        client_id: ClientID::new(client),
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

/// Phase C's `serverDoc`: the server's document with `text` in "content".
fn server_doc(text: &str) -> Doc {
    let doc = doc_with(S);
    let t = doc.get_or_insert_text("content");
    t.insert(&mut doc.transact_mut(), 0, text);
    doc
}

fn state(doc: &Doc) -> Arc<[u8]> {
    doc.transact().encode_state_as_update_v1(&StateVector::default()).into()
}

fn blocks(doc: &Doc) -> u64 {
    doc.transact().total_blocks()
}

fn text(doc: &Doc) -> String {
    let t = doc.get_or_insert_text("content");
    t.get_string(&doc.transact())
}

/// What the actor does with an update the mirror applied.
fn apply_main(doc: &Doc, update: &[u8]) {
    let mut txn = doc.transact_mut();
    txn.apply_update(Update::decode_v1(update).unwrap()).unwrap();
    txn.clear_pending();
}

/// A tab synced with `doc` under `client`.
fn tab_of(doc: &Doc, client: u64) -> Doc {
    let tab = doc_with(client);
    tab.transact_mut().apply_update(Update::decode_v1(&state(doc)).unwrap()).unwrap();
    tab
}

fn insert(tab: &Doc, at: u32, s: &str) -> Arc<[u8]> {
    let sv = tab.transact().state_vector();
    let t = tab.get_or_insert_text("content");
    t.insert(&mut tab.transact_mut(), at, s);
    tab.transact().encode_diff_v1(&sv).into()
}

// --------------------------------------------- Phase C's attack shapes, in yrs ---

type Id = Option<(u64, u64)>;

/// A ContentString (`string`) or ContentDeleted item in the text root (measure-apply-cost.ts).
fn item(b: &mut Vec<u8>, origin: Id, right: Id, content: Result<&str, u64>) {
    let reference = if content.is_ok() { 4 } else { 1 };
    b.write_u8(reference | if origin.is_some() { 128 } else { 0 } | if right.is_some() { 64 } else { 0 });
    for (client, clock) in [origin, right].into_iter().flatten() {
        b.write_var(client);
        b.write_var(clock);
    }
    if origin.is_none() && right.is_none() {
        b.write_var(1u32);
        b.write_string("content");
    }
    match content {
        Ok(s) => b.write_string(s),
        Err(len) => b.write_var(len),
    }
}

/// A V1 update: one section of `n` items under `client` from `clock`, then delete ranges.
fn v1(section: Option<(u64, u64, u64, Vec<u8>)>, ds: &[(u64, Vec<(u64, u64)>)]) -> Arc<[u8]> {
    let mut b = Vec::new();
    match section {
        Some((client, clock, n, items)) => {
            b.write_var(1u32);
            b.write_var(n);
            b.write_var(client);
            b.write_var(clock);
            b.extend_from_slice(&items);
        }
        None => b.write_var(0u32),
    }
    b.write_var(ds.len() as u64);
    for (client, ranges) in ds {
        b.write_var(*client);
        b.write_var(ranges.len() as u64);
        for &(clock, len) in ranges {
            b.write_var(clock);
            b.write_var(len);
        }
    }
    b.into()
}

/// Phase C's `mergePairs(n)`: one frame of `n` one-char items under client 9 in pairs that
/// merge in cleanup. Base: serverDoc("Hello world").
fn merge_pairs(n: u64) -> Arc<[u8]> {
    let mut b = Vec::new();
    for k in 0..n / 2 {
        let right = if k % 2 == 0 { Some((S, 5)) } else { None };
        item(&mut b, Some(if k == 0 { (S, 4) } else { (9, 2 * k - 1) }), right, Ok("a"));
        item(&mut b, Some((9, 2 * k)), right, Ok("b"));
    }
    v1(Some((9, 0, n, b)), &[])
}

/// Phase C's `mergeGroupFrames` + `oneRangeMerges`: the setup frames, then the attack.
fn one_range_merges(groups: u64, tail: u64) -> (Vec<Arc<[u8]>>, Arc<[u8]>) {
    let total = 2 * groups + tail;
    let right = |i: u64| {
        let k = if i < 2 * groups { i / 2 } else { groups + (i - 2 * groups) };
        if k % 2 == 0 { Some((S, 5)) } else { None }
    };
    let mut frames = Vec::new();
    let mut from = 0;
    while from < total {
        let n = 150_000.min(total - from);
        let mut b = Vec::new();
        for i in from..from + n {
            let o = Some(if i == 0 { (S, 4) } else { (9, i - 1) });
            let content = if i < 2 * groups && i % 2 == 1 { Err(1) } else { Ok("a") };
            item(&mut b, o, right(i), content);
        }
        frames.push(v1(Some((9, from, n, b)), &[]));
        from += n;
    }
    (frames, v1(None, &[(9, vec![(0, 2 * groups)])]))
}

/// Phase C's `mergeBack(m)`. Base: serverDoc("x" × (m + 2)).
fn merge_back(m: u64) -> Arc<[u8]> {
    let mut b = Vec::new();
    for j in 0..m {
        if j % 2 == 0 {
            item(&mut b, Some((S, j)), Some((S, j + 1)), Ok("a"));
        } else {
            item(&mut b, Some((9, j - 1)), Some((S, j + 1)), Ok("b"));
        }
    }
    v1(Some((9, 0, m, b)), &[])
}

async fn load(pool: &ApplyPool, id: u64, doc: &Doc) -> u64 {
    load_hinted(pool, id, doc, blocks(doc)).await
}

async fn load_hinted(pool: &ApplyPool, id: u64, doc: &Doc, hint: u64) -> u64 {
    match pool.load(id, hint, state(doc)).await {
        LoadOutcome::Loaded { structs, .. } => {
            assert_eq!(structs, blocks(doc), "the mirror's blocks equal the document's");
            structs
        }
        other => panic!("load: {other:?}"),
    }
}

/// Applies `u` through the pool and, if the mirror took it, to `doc`; checks they agree.
async fn step(pool: &ApplyPool, id: u64, doc: &Doc, who: Option<&str>, u: &Arc<[u8]>) -> ApplyOutcome {
    let r = pool.apply(id, who.map(Arc::from), u.clone()).await;
    if let ApplyOutcome::Applied { structs, .. } = r {
        apply_main(doc, u);
        assert_eq!(structs, blocks(doc), "the mirror's blocks equal the document's");
    }
    r
}

fn attacker() -> Option<Arc<str>> {
    Some(Arc::from("user:attacker"))
}

fn assert_applied(r: &ApplyOutcome, pending: bool) {
    assert!(matches!(r, ApplyOutcome::Applied { pending: p, .. } if *p == pending), "{r:?}");
}

/// A pool whose apply deadline no 150k-item frame meets: the attack is always killed. In debug builds [ApplyDelay::attacks]
/// makes sure of that and honest frames keep the usual deadline, because on a busy machine they can miss 2 ms too.
fn killing(small_slots: usize) -> PoolConfig {
    let apply_deadline = if cfg!(debug_assertions) { DEADLINE } else { Duration::from_millis(2) };
    PoolConfig { small_slots, apply_deadline, ..config() }
}

/// Sends the mergePairs attack to `id` (base "Hello world") and expects a kill.
async fn kill_with(pool: &ApplyPool, id: u64) {
    let r = pool.apply(id, attacker(), merge_pairs(150_000)).await;
    assert!(matches!(r, ApplyOutcome::Killed { .. }), "{r:?}");
}

// ---------------------------------------------------------------------- tests ---

/// tap:106: state equals an in-process document; the first apply after `load` is not Missing.
#[tokio::test]
async fn honest_updates_keep_the_mirror_in_step() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(config());
    let main = server_doc("Hello world");
    let tab = tab_of(&main, 7);
    let u = insert(&tab, 11, "!");
    assert_eq!(pool.apply(1, None, u.clone()).await, ApplyOutcome::Missing { charge_to: None });
    load(&pool, 1, &main).await;
    assert_applied(&step(&pool, 1, &main, Some("user:honest"), &u).await, false);
    assert_eq!(text(&main), "Hello world!");
    for i in 0..20 {
        let u = insert(&tab, i % 5, "xy");
        assert_applied(&step(&pool, 1, &main, Some("user:honest"), &u).await, false);
    }
    // A frame that does not decode is an error and leaves the mirror usable.
    let r = pool.apply(1, None, Arc::from(&[9u8, 9, 9, 9][..])).await;
    assert!(matches!(r, ApplyOutcome::Error { .. }), "{r:?}");
    let u = insert(&tab, 0, "z");
    assert_applied(&step(&pool, 1, &main, None, &u).await, false);
    assert_eq!(text(&main), text(&tab));
    finish(&pool).await;
}

/// tap:134: an incomplete update reports bit0 and the next apply integrates.
#[tokio::test]
async fn an_incomplete_update_reports_pending_and_is_cleared() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(config());
    let main = server_doc("Hello world");
    load(&pool, 1, &main).await;
    let tab = tab_of(&main, 7);
    let _never_sent = insert(&tab, 0, "a");
    let later = insert(&tab, 1, "b");
    assert_applied(&step(&pool, 1, &main, None, &later).await, true);
    let next = insert(&tab_of(&main, 8), 0, "c");
    assert_applied(&step(&pool, 1, &main, None, &next).await, false);
    assert_eq!(text(&main), "cHello world");
    finish(&pool).await;
}

/// tap:169: after `drop_doc` the document is Missing, charged to no one.
#[tokio::test]
async fn a_dropped_document_is_missing() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(config());
    let main = server_doc("Hello world");
    load(&pool, 1, &main).await;
    pool.drop_doc(1).await;
    let u = insert(&tab_of(&main, 7), 0, "x");
    assert_eq!(pool.apply(1, None, u.clone()).await, ApplyOutcome::Missing { charge_to: None });
    load(&pool, 1, &main).await;
    assert_applied(&step(&pool, 1, &main, None, &u).await, false);
    finish(&pool).await;
}

/// tap:194: each attack is Killed within the deadline + 150 ms or Applied within the deadline,
/// never later (D-046.4). A kill loses the neighbour's mirror, charged to the attacker; the
/// other process is untouched.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn attacks_are_killed_at_the_deadline() {
    let _serial = SERIAL.lock().await;
    let (prelude, ranges) = one_range_merges(75_000, 150_000);
    let attacks: Vec<(&str, Doc, Arc<[u8]>)> = vec![
        ("mergePairs(150k)", server_doc("Hello world"), merge_pairs(150_000)),
        ("oneRangeMerges(75k, 150k)", server_doc("Hello world"), ranges),
        ("mergeBack(150k)", server_doc(&"x".repeat(150_002)), merge_back(150_000)),
    ];
    for f in &prelude {
        apply_main(&attacks[1].1, f);
    }
    for (name, main, attack) in attacks {
        // One small slot: the attack's neighbour shares its process; `far` is in LARGE.
        let pool = ApplyPool::new(PoolConfig { small_slots: 1, ..config() });
        let near = server_doc("Hello world");
        let far = server_doc("Hello world");
        load(&pool, 1, &main).await;
        load(&pool, 2, &near).await;
        load_hinted(&pool, 3, &far, 1_000_000).await;
        let text_before = text(&main);
        let t0 = Instant::now();
        let r = pool.apply(1, attacker(), attack).await;
        let total = t0.elapsed();
        eprintln!("{name}: {r:?} after {} ms", total.as_millis());
        match r {
            ApplyOutcome::Killed { .. } => {
                assert!(total < DEADLINE + Duration::from_millis(150), "{name}: killed after {total:?}");
                assert_eq!(text(&main), text_before);
                let u = insert(&tab_of(&near, 7), 0, "m");
                assert_eq!(pool.apply(2, None, u.clone()).await, ApplyOutcome::Missing { charge_to: attacker() });
                load(&pool, 2, &near).await;
                assert_applied(&step(&pool, 2, &near, None, &u).await, false);
                assert_eq!(pool.apply(1, None, u.clone()).await, ApplyOutcome::Missing { charge_to: attacker() });
            }
            ApplyOutcome::Applied { apply_ms, .. } => {
                assert!(apply_ms <= DEADLINE.as_secs_f64() * 1000.0 + 10.0, "{name}: applied in {apply_ms} ms");
            }
            other => panic!("{name}: {other:?}"),
        }
        let u = insert(&tab_of(&far, 7), 0, "k");
        assert_applied(&step(&pool, 3, &far, None, &u).await, false);
        finish(&pool).await;
    }
}

/// The deadline covers the apply itself, not only the [ApplyDelay] the tests below use.
#[tokio::test]
async fn the_apply_itself_is_under_the_deadline() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(PoolConfig { apply_deadline: Duration::from_millis(2), ..config() });
    load(&pool, 1, &server_doc("Hello world")).await;
    kill_with(&pool, 1).await;
    finish(&pool).await;
}

/// tap:244: jobs of a document stay in order across a kill; the ones behind it are Missing,
/// charged to the attacker, and apply once the mirror is reloaded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn jobs_stay_in_order_across_a_kill() {
    let _serial = SERIAL.lock().await;
    #[cfg(debug_assertions)]
    let _delay = ApplyDelay::attacks();
    let pool = ApplyPool::new(killing(1));
    let main = server_doc("Hello world");
    load(&pool, 1, &main).await;
    let tab = tab_of(&main, 7);
    let u1 = insert(&tab, 0, "1");
    let u2 = insert(&tab, 1, "2");
    let order = SyncMutex::new(Vec::new());
    let job = |name: &'static str, who: Option<Arc<str>>, u: Arc<[u8]>| {
        let (pool, order) = (&pool, &order);
        async move {
            let r = pool.apply(1, who, u).await;
            order.lock().unwrap().push(name);
            r
        }
    };
    let (ra, r1, r2) = tokio::join!(
        job("attack", attacker(), merge_pairs(150_000)),
        job("u1", Some(Arc::from("user:honest")), u1.clone()),
        job("u2", Some(Arc::from("user:honest")), u2.clone()),
    );
    assert_eq!(*order.lock().unwrap(), ["attack", "u1", "u2"]);
    assert!(matches!(ra, ApplyOutcome::Killed { .. }), "{ra:?}");
    assert_eq!(r1, ApplyOutcome::Missing { charge_to: attacker() });
    assert_eq!(r2, ApplyOutcome::Missing { charge_to: attacker() });
    load(&pool, 1, &main).await;
    assert_applied(&step(&pool, 1, &main, None, &u1).await, false);
    assert_applied(&step(&pool, 1, &main, None, &u2).await, false);
    assert_eq!(text(&main), "12Hello world");
    // The reload consumed the charge.
    pool.drop_doc(1).await;
    assert_eq!(pool.apply(1, None, u1).await, ApplyOutcome::Missing { charge_to: None });
    finish(&pool).await;
}

/// A job deadline that passes before PHASE is Busy; the process is killed all the same.
#[tokio::test]
async fn a_job_that_does_not_start_in_time_is_busy() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(PoolConfig { job_deadline: Duration::from_millis(1), ..config() });
    let main = server_doc("Hello world");
    load(&pool, 1, &main).await;
    let r = pool.apply(1, Some(Arc::from("user:x")), merge_pairs(150_000)).await;
    assert!(matches!(r, ApplyOutcome::Busy { .. }), "{r:?}");
    assert_eq!(pool.apply(1, None, merge_pairs(2)).await, ApplyOutcome::Missing { charge_to: Some(Arc::from("user:x")) });
    finish(&pool).await;
}

/// The killer's document reloads in the quarantine process until `quarantine_for` passes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_killer_is_quarantined() {
    let _serial = SERIAL.lock().await;
    #[cfg(debug_assertions)]
    let _delay = ApplyDelay::attacks();
    let quarantine = Duration::from_secs(2);
    let pool = ApplyPool::new(PoolConfig { quarantine_for: quarantine, ..killing(1) });
    let (a, b) = (server_doc("Hello world"), server_doc("Hello world"));
    load(&pool, 1, &a).await;
    load(&pool, 2, &b).await;
    let ub = insert(&tab_of(&b, 7), 0, "b");
    kill_with(&pool, 1).await;
    assert_eq!(pool.apply(2, None, ub.clone()).await, ApplyOutcome::Missing { charge_to: attacker() });
    let quarantined_at = Instant::now();
    load(&pool, 1, &a).await; // quarantine
    load(&pool, 2, &b).await; // small
    kill_with(&pool, 1).await;
    assert_applied(&step(&pool, 2, &b, None, &ub).await, false);
    assert_eq!(pool.apply(1, None, ub.clone()).await, ApplyOutcome::Missing { charge_to: attacker() });
    assert!(quarantined_at.elapsed() < quarantine, "the machine is too slow for this test");
    // After the quarantine the document loads in a small slot again, next to b.
    tokio::time::sleep(quarantine + Duration::from_millis(100)).await;
    load(&pool, 1, &a).await;
    kill_with(&pool, 1).await;
    let ub2 = insert(&tab_of(&b, 7), 0, "c");
    assert_eq!(pool.apply(2, None, ub2).await, ApplyOutcome::Missing { charge_to: attacker() });
    finish(&pool).await;
}

/// A document over LARGE_STRUCTS loads in LARGE; one that grows past it in a small slot is
/// dropped after the apply and reloads in LARGE. Kills in a small slot do not touch LARGE.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_documents_get_their_own_process() {
    let _serial = SERIAL.lock().await;
    #[cfg(debug_assertions)]
    let _delay = ApplyDelay::attacks();
    let pool = ApplyPool::new(PoolConfig { large_structs: 50, ..killing(1) });
    let large = server_doc("Hello world");
    let grows = server_doc("Hello world");
    load_hinted(&pool, 1, &large, 100).await;
    load(&pool, 2, &grows).await;
    load(&pool, 3, &server_doc("Hello world")).await;
    load(&pool, 4, &server_doc("Hello world")).await;
    kill_with(&pool, 3).await;
    let u = insert(&tab_of(&large, 7), 0, "l");
    assert_applied(&step(&pool, 1, &large, None, &u).await, false);
    assert_eq!(pool.apply(2, None, u.clone()).await, ApplyOutcome::Missing { charge_to: attacker() });

    load(&pool, 2, &grows).await; // small
    let grow = merge_pairs(200);
    let r = step(&pool, 2, &grows, None, &grow).await;
    assert!(matches!(r, ApplyOutcome::Applied { structs, .. } if structs > 50), "{r:?}");
    let u = insert(&tab_of(&grows, 7), 0, "g");
    assert_eq!(pool.apply(2, None, u.clone()).await, ApplyOutcome::Missing { charge_to: None });
    load(&pool, 2, &grows).await; // LARGE, by its struct count
    load(&pool, 4, &server_doc("Hello world")).await;
    kill_with(&pool, 4).await;
    assert_applied(&step(&pool, 2, &grows, None, &u).await, false);
    finish(&pool).await;
}

/// Mirrors idle for `idle_drop` are dropped and reloaded on their next frame.
#[tokio::test]
async fn idle_mirrors_are_dropped() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(PoolConfig { idle_drop: Duration::from_millis(100), ..config() });
    let main = server_doc("Hello world");
    load(&pool, 1, &main).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let u = insert(&tab_of(&main, 7), 0, "x");
    assert_eq!(pool.apply(1, None, u).await, ApplyOutcome::Missing { charge_to: None });
    finish(&pool).await;
}

/// tap:299: the round trip of a small job.
#[tokio::test]
async fn small_jobs_round_trip_quickly() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(config());
    let main = server_doc("Hello world");
    load(&pool, 1, &main).await;
    let tab = tab_of(&main, 7);
    let mut times = Vec::new();
    for _ in 0..200 {
        let u = insert(&tab, 0, "a");
        let t0 = Instant::now();
        assert_applied(&step(&pool, 1, &main, None, &u).await, false);
        times.push(t0.elapsed());
    }
    times.sort();
    eprintln!("small job round trip: p50 {:?}, p99 {:?}", times[100], times[198]);
    assert!(times[100] < Duration::from_millis(20));
    finish(&pool).await;
}

/// Shutdown ends the job in flight and every later one, and kills every process.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn shutdown_ends_every_job_and_process() {
    let _serial = SERIAL.lock().await;
    let pool = ApplyPool::new(PoolConfig { apply_deadline: Duration::from_secs(30), ..config() });
    let (a, b) = (server_doc("Hello world"), server_doc("Hello world"));
    load(&pool, 1, &a).await;
    load(&pool, 2, &b).await;
    assert_eq!(workers().len(), 2);
    let inflight = pool.apply(1, attacker(), merge_pairs(150_000));
    let t0 = Instant::now();
    let (r, ()) = tokio::join!(inflight, async {
        tokio::time::sleep(Duration::from_millis(5)).await;
        pool.shutdown().await;
    });
    assert!(t0.elapsed() < Duration::from_secs(5));
    assert!(matches!(r, ApplyOutcome::Killed { .. } | ApplyOutcome::Busy { .. } | ApplyOutcome::Applied { .. }), "{r:?}");
    let u = insert(&tab_of(&b, 7), 0, "x");
    assert!(matches!(pool.apply(2, None, u).await, ApplyOutcome::Busy { .. }));
    assert!(matches!(pool.load(3, 0, state(&b)).await, LoadOutcome::Failed(_)));
    finish(&pool).await;
}

/// A worker exits 0 at EOF on stdin, after answering LOAD and a bad APPLY.
#[tokio::test]
async fn a_worker_exits_at_eof() {
    let _serial = SERIAL.lock().await;
    let mut child = Command::new(env!("CARGO_BIN_EXE_typst-editor-server"))
        .arg("--collab-worker")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn worker");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let main = server_doc("Hello world");
    let load = Frame { op: ipc::OP_LOAD, job: 1, doc: 5, payload: state(&main).to_vec() };
    ipc::write_frame(&mut stdin, &load).unwrap();
    stdin.flush().unwrap();
    let loaded = ipc::read_frame(&mut stdout).unwrap().unwrap();
    assert_eq!((loaded.op, loaded.job, loaded.doc), (ipc::OP_LOADED, 1, 5));
    assert_eq!(u64::from_le_bytes(loaded.payload[..8].try_into().unwrap()), blocks(&main));
    let honest = insert(&tab_of(&main, 7), 0, "x");
    let later = tab_of(&main, 8);
    let _ = insert(&later, 0, "y");
    let gap = insert(&later, 0, "z");
    for (job, payload) in [(2, honest.to_vec()), (3, gap.to_vec()), (4, vec![9, 9, 9, 9])] {
        ipc::write_frame(&mut stdin, &Frame { op: ipc::OP_APPLY, job, doc: 5, payload }).unwrap();
    }
    stdin.flush().unwrap();
    let mut replies = Vec::new();
    for _ in 0..5 {
        replies.push(ipc::read_frame(&mut stdout).unwrap().unwrap());
    }
    let ops: Vec<(u8, u64)> = replies.iter().map(|f| (f.op, f.job)).collect();
    assert_eq!(ops, [(ipc::OP_PHASE, 2), (ipc::OP_APPLIED, 2), (ipc::OP_PHASE, 3), (ipc::OP_APPLIED, 3), (ipc::OP_APPLIED, 4)]);
    assert_eq!(replies[1].payload[0], 0);
    assert_eq!(replies[3].payload[0], FLAG_PENDING);
    assert_eq!(replies[4].payload[0], FLAG_ERROR);
    drop(stdin);
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the worker did not exit at EOF");
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    assert!(status.success(), "{status:?}");
    let mut rest = Vec::new();
    stdout.read_to_end(&mut rest).unwrap();
    assert!(rest.is_empty());
    assert_eq!(workers(), Vec::<String>::new());
}

/// Removes the worker apply delay hook when dropped (the pool passes it to its processes).
#[cfg(debug_assertions)]
struct ApplyDelay;

#[cfg(debug_assertions)]
impl ApplyDelay {
    /// `value`: milliseconds, then the size in bytes from which an update is delayed.
    fn set(value: &str) -> ApplyDelay {
        std::env::set_var(typst_editor_server::ws::worker::TEST_APPLY_DELAY_ENV, value);
        ApplyDelay
    }

    /// Delays only [merge_pairs]' 150k items: past the apply deadline, but not past the job's, which would kill them too.
    fn attacks() -> ApplyDelay {
        ApplyDelay::set("1000:100000")
    }
}

#[cfg(debug_assertions)]
impl Drop for ApplyDelay {
    fn drop(&mut self) {
        std::env::remove_var(typst_editor_server::ws::worker::TEST_APPLY_DELAY_ENV);
    }
}

/// With one small slot, user:a's four jobs at t0 and user:b's one 20 ms later: the order they finish in.
#[cfg(debug_assertions)]
async fn slot_finish_order(fair: bool) -> Vec<&'static str> {
    let _delay = ApplyDelay::set("150:0");
    let pool = ApplyPool::with_fairness(
        PoolConfig { small_slots: 1, apply_deadline: Duration::from_secs(5), ..config() },
        fair,
    );
    let names = ["a1", "a2", "a3", "a4", "b1"];
    let mut docs = Vec::new();
    for (i, _) in names.iter().enumerate() {
        let doc = server_doc("Hello world");
        load(&pool, i as u64 + 1, &doc).await;
        docs.push(doc);
    }
    let done = Arc::new(SyncMutex::new(Vec::new()));
    let mut tasks = Vec::new();
    for (i, name) in names.iter().enumerate() {
        if i == 4 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let who: Arc<str> = Arc::from(if i < 4 { "user:a" } else { "user:b" });
        let u = insert(&tab_of(&docs[i], 100 + i as u64), 0, "x");
        let (pool, done) = (pool.clone(), done.clone());
        let name = *name;
        tasks.push(tokio::spawn(async move {
            let r = pool.apply(i as u64 + 1, Some(who), u).await;
            assert_applied(&r, false);
            done.lock().unwrap().push(name);
        }));
        // a1 must hold the slot before a2..a4 queue behind it.
        if i == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    for t in tasks {
        t.await.unwrap();
    }
    finish(&pool).await;
    let order = done.lock().unwrap().clone();
    order
}

/// D-218: a slot is handed to waiting identities in turn, so b's one job finishes third, not last.
/// a2..a4 are spawned back to back while a1 holds the slot, so their order among themselves is not fixed;
/// a1 going first and b1's place are.
#[cfg(debug_assertions)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slot_serves_waiting_identities_in_turn() {
    let _serial = SERIAL.lock().await;
    let check = |order: &[&str], b1_at: usize| {
        assert_eq!(order.first(), Some(&"a1"), "{order:?}");
        assert_eq!(order.iter().position(|n| *n == "b1"), Some(b1_at), "{order:?}");
        let mut a: Vec<&str> = order.iter().copied().filter(|n| n.starts_with('a')).collect();
        a.sort_unstable();
        assert_eq!(a, ["a1", "a2", "a3", "a4"], "{order:?}");
    };
    // Fair: after a1, one more of a's jobs, then b's turn, then a's other two.
    check(&slot_finish_order(true).await, 2);
    // FIFO: b1 queued last, so it finishes last.
    check(&slot_finish_order(false).await, 4);
}
