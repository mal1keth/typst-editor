//! The actor side of the killable apply (D-048): a lockstep mirror in an apply process. The actor's
//! main document and the mirror are built from the same bytes `encode_state_as_update_v1(main)`
//! (`ensure_loaded`), and every accepted update goes to the mirror first (`prove_timed`), then to
//! main. A frame the mirror did not apply in time is applied nowhere, so a kill needs no forced
//! reset and no journal: the mirror is reloaded lazily from main on the next frame.
//!
//! The actor runs on its own thread, outside the runtime: every pool call is a
//! `Handle::block_on` on the server's runtime.

use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::runtime::Handle;

use super::pool::{ApplyOutcome, ApplyPool, LoadOutcome};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Proof {
    /// The mirror applied the update in time: main may apply it.
    Applied,
    /// The update failed to apply: 1008 MALFORMED, reload the mirror.
    Error,
    /// The apply ran past its deadline and the process was killed.
    Killed,
    /// The job did not start in time: 1013 "Server busy; reconnect".
    Busy,
    /// The mirror is gone (its process was killed or dropped): the actor rebuilds it with
    /// `ensure_loaded`, calls `Budgets::charge_rebuild` with `charge_to` and proves once more.
    Missing { charge_to: Option<Arc<str>> },
}

/// A document's mirror. With no pool (unit tests) every update is `Applied` and nothing spawns.
pub struct Mirror {
    pool: Option<ApplyPool>,
    handle: Handle,
    doc_id: u64,
    /// Whether the pool holds this document's mirror, as far as this side knows: a kill caused
    /// by another document, a LARGE move or an idle drop shows up as `Missing` on the next prove.
    loaded: bool,
    /// The last struct count a LOADED or APPLIED report gave: the placement hint of a reload,
    /// so a document that lived in LARGE is reloaded there.
    structs: u64,
    /// When the mirror last loaded or applied (for idle drops under memory pressure).
    used: Option<Instant>,
}

impl Mirror {
    pub fn new(pool: Option<ApplyPool>, handle: Handle, doc_id: u64) -> Mirror {
        Mirror { pool, handle, doc_id, loaded: false, structs: 0, used: None }
    }

    /// Load the mirror if it is missing. `Some(bytes)`: rebuild main from those bytes.
    ///
    /// `None` when there is no pool, when the mirror is already loaded, or when the load failed
    /// (the next `prove` is then `Missing`, and a second `Missing` counts as Busy).
    pub fn ensure_loaded(&mut self, encode: &dyn Fn() -> Vec<u8>) -> Option<Vec<u8>> {
        let pool = self.pool.as_ref()?;
        if self.loaded {
            return None;
        }
        let bytes = encode();
        let update: Arc<[u8]> = Arc::from(bytes.as_slice());
        match self.handle.block_on(pool.load(self.doc_id, self.structs, update)) {
            LoadOutcome::Loaded { structs, .. } => {
                self.loaded = true;
                self.structs = structs;
                self.used = Some(Instant::now());
                Some(bytes)
            }
            LoadOutcome::Failed(why) => {
                tracing::warn!("Yjs: the mirror of document {} did not load: {why}", self.doc_id);
                None
            }
            LoadOutcome::Killed { ms } => {
                tracing::warn!("Yjs: the mirror of document {} was killed loading after {ms:.0} ms", self.doc_id);
                None
            }
        }
    }

    /// Apply `update` to the mirror within the deadline.
    pub fn prove(&mut self, update: &[u8], identity: Option<Arc<str>>) -> Proof {
        self.prove_timed(update, identity, false).0
    }

    /// `prove`, placing the frame by cost (D-093.2: `large` frames apply only in LARGE or
    /// quarantine; a document on a small slot answers `Missing` and reloads in LARGE), and the
    /// part of the call that was not this job's own execution (D-093.1): the wait for the slot
    /// and the pipe when the mirror applied it (the call's time minus the worker's own time), the
    /// whole call when it was `Missing`; zero otherwise.
    pub fn prove_timed(&mut self, update: &[u8], identity: Option<Arc<str>>, large: bool) -> (Proof, Duration) {
        let Some(pool) = self.pool.as_ref() else {
            return (Proof::Applied, Duration::ZERO);
        };
        let update: Arc<[u8]> = Arc::from(update);
        let started = Instant::now();
        let outcome = self.handle.block_on(pool.apply_placed(self.doc_id, identity, update, large));
        let wall = started.elapsed();
        let wait = match &outcome {
            ApplyOutcome::Applied { own_ms, .. } => wall.saturating_sub(Duration::from_secs_f64(own_ms.max(0.0) / 1000.0)),
            ApplyOutcome::Missing { .. } => wall,
            _ => Duration::ZERO,
        };
        (self.settle(pool.clone(), outcome), wait)
    }

    fn settle(&mut self, pool: ApplyPool, outcome: ApplyOutcome) -> Proof {
        // Only an applied update leaves a mirror: a job that did not start in time killed its process
        // (D-062.1) as an overrun does, and shutdown ends every mirror.
        self.forget();
        match outcome {
            ApplyOutcome::Applied { structs, .. } => {
                self.loaded = true;
                self.structs = structs;
                self.used = Some(Instant::now());
                Proof::Applied
            }
            ApplyOutcome::Error { .. } => {
                // The worker may hold part of the update: drop that mirror; the next prove is
                // `Missing` and the actor reloads it from main.
                self.handle.block_on(pool.drop_doc(self.doc_id));
                Proof::Error
            }
            ApplyOutcome::Missing { charge_to } => Proof::Missing { charge_to },
            ApplyOutcome::Killed { .. } => Proof::Killed,
            ApplyOutcome::Busy { .. } => Proof::Busy,
        }
    }

    pub fn drop_mirror(&mut self) {
        if let Some(pool) = self.pool.as_ref() {
            if self.loaded {
                self.handle.block_on(pool.drop_doc(self.doc_id));
            }
        }
        self.forget();
    }

    /// When the loaded mirror last loaded or applied; None with no mirror (or no pool). The
    /// memory-pressure policy drops mirrors idle for `idle_drop_pressure`.
    pub fn last_used(&self) -> Option<Instant> {
        if self.loaded { self.used } else { None }
    }

    fn forget(&mut self) {
        self.loaded = false;
        self.used = None;
    }
}

#[cfg(test)]
// pub(crate) so the real-pool tests of doc and route share `serial()` (else a worker of theirs fails
// this module's no-worker-left assertions).
pub(crate) mod tests {
    //! With the real pool: the binary next to this test executable (`cargo build` makes it;
    //! `CARGO_BIN_EXE_*` exists only for integration tests). Tests run one at a time and end
    //! with no worker process left.

    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::Mutex as SyncMutex;
    use std::time::Duration;

    use yrs::block::ClientID;
    use yrs::encoding::write::Write as YWrite;
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

    use super::*;
    use crate::ws::pool::PoolConfig;

    /// The server's client id in Phase C's builders.
    const S: u64 = 1_000_000;

    static SERIAL: SyncMutex<()> = SyncMutex::new(());

    pub(crate) fn serial() -> std::sync::MutexGuard<'static, ()> {
        SERIAL.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn exe() -> PathBuf {
        let me = std::env::current_exe().expect("current_exe");
        // target/<profile>/deps/<test> → target/<profile>/typst-editor-server
        let bin = me.parent().and_then(|d| d.parent()).expect("target dir").join("typst-editor-server");
        assert!(bin.exists(), "{} is missing: run `cargo build` first", bin.display());
        bin
    }

    pub(crate) fn config(apply_deadline: Duration, small_slots: usize) -> PoolConfig {
        PoolConfig {
            exe: exe(),
            small_slots,
            apply_deadline,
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

    fn finish(rt: &tokio::runtime::Runtime, pool: &ApplyPool) {
        rt.block_on(pool.shutdown());
        assert_eq!(workers(), Vec::<String>::new(), "a worker outlived shutdown");
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()
    }

    fn doc_with(client: u64) -> Doc {
        Doc::with_options(Options {
            client_id: ClientID::new(client),
            offset_kind: OffsetKind::Utf16,
            ..Options::default()
        })
    }

    /// The actor's main document: the server's client id, `text` in "content".
    fn server_doc(text: &str) -> Doc {
        let doc = doc_with(S);
        let t = doc.get_or_insert_text("content");
        t.insert(&mut doc.transact_mut(), 0, text);
        doc
    }

    fn encode(doc: &Doc) -> Vec<u8> {
        let bytes = doc.transact().encode_state_as_update_v1(&StateVector::default());
        bytes
    }

    fn text(doc: &Doc) -> String {
        let t = doc.get_or_insert_text("content");
        let s = t.get_string(&doc.transact());
        s
    }

    /// The actor's step after a proof: main applies only what the mirror applied (§2.5).
    fn apply_main(doc: &Doc, update: &[u8]) {
        let mut txn = doc.transact_mut();
        txn.apply_update(Update::decode_v1(update).unwrap()).unwrap();
        txn.clear_pending();
    }

    /// `main := new Doc(same client id) + apply(B)` (§2.5).
    fn rebuilt(bytes: &[u8]) -> Doc {
        let doc = doc_with(S);
        doc.get_or_insert_text("content");
        apply_main(&doc, bytes);
        doc
    }

    fn insert(main: &Doc, client: u64, at: u32, s: &str) -> Vec<u8> {
        let tab = doc_with(client);
        apply_main(&tab, &encode(main));
        let sv = tab.transact().state_vector();
        let t = tab.get_or_insert_text("content");
        t.insert(&mut tab.transact_mut(), at, s);
        let diff = tab.transact().encode_diff_v1(&sv);
        diff
    }

    /// One `string` item in the text root (Phase C's measure-apply-cost.ts encoding).
    fn item(b: &mut Vec<u8>, origin: (u64, u64), right: Option<(u64, u64)>, s: &str) {
        b.write_u8(4 | 128 | if right.is_some() { 64 } else { 0 });
        for (client, clock) in std::iter::once(origin).chain(right) {
            b.write_var(client);
            b.write_var(clock);
        }
        b.write_string(s);
    }

    /// Phase C's `mergePairs(n)`: `n` one-char items under client 9 in pairs that merge in
    /// cleanup. Base: server_doc("Hello world").
    fn merge_pairs(n: u64) -> Vec<u8> {
        let mut items = Vec::new();
        for k in 0..n / 2 {
            let right = if k % 2 == 0 { Some((S, 5)) } else { None };
            item(&mut items, if k == 0 { (S, 4) } else { (9, 2 * k - 1) }, right, "a");
            item(&mut items, (9, 2 * k), right, "b");
        }
        let mut b = Vec::new();
        b.write_var(1u32);
        b.write_var(n);
        b.write_var(9u64);
        b.write_var(0u64);
        b.extend_from_slice(&items);
        b.write_var(0u32);
        b
    }

    fn attacker() -> Option<Arc<str>> {
        Some(Arc::from("user:attacker"))
    }

    /// Proves `attack` under a 2 ms apply deadline. Only the attack gets it: an honest frame can miss
    /// it too on a busy machine.
    fn prove_attack(m: &mut Mirror, attack: &[u8]) -> Proof {
        let pool = m.pool.clone();
        m.pool = pool.as_ref().map(|p| p.with_apply_deadline(Duration::from_millis(2)));
        let proof = m.prove(attack, attacker());
        m.pool = pool;
        proof
    }

    #[test]
    fn without_a_pool_every_update_is_applied_and_nothing_spawns() {
        let _serial = serial();
        let rt = runtime();
        let mut m = Mirror::new(None, rt.handle().clone(), 1);
        let main = server_doc("Hello world");
        assert_eq!(m.ensure_loaded(&|| encode(&main)), None);
        assert_eq!(m.prove(&insert(&main, 7, 0, "x"), None), Proof::Applied);
        assert_eq!(m.prove(&merge_pairs(150_000), attacker()), Proof::Applied);
        assert_eq!(m.last_used(), None);
        m.drop_mirror();
        assert_eq!(workers(), Vec::<String>::new());
    }

    #[test]
    fn honest_updates_are_proved_then_applied_on_main() {
        let _serial = serial();
        let rt = runtime();
        let pool = ApplyPool::new(config(Duration::from_millis(250), 2));
        let mut m = Mirror::new(Some(pool.clone()), rt.handle().clone(), 1);
        let main = server_doc("Hello world");
        let bytes = m.ensure_loaded(&|| encode(&main)).expect("first load rebuilds main");
        let main = rebuilt(&bytes);
        assert_eq!(text(&main), "Hello world");
        assert!(m.last_used().is_some());
        // Loaded: no second load, no rebuild.
        assert_eq!(m.ensure_loaded(&|| encode(&main)), None);
        for (i, s) in ["A", "B", "C"].iter().enumerate() {
            let u = insert(&main, 7, i as u32, s);
            assert_eq!(m.prove(&u, None), Proof::Applied);
            apply_main(&main, &u);
        }
        assert_eq!(text(&main), "ABCHello world");
        // An update that does not decode is an error; the mirror is dropped and reloaded.
        assert_eq!(m.prove(&[0xff, 0xff, 0xff], None), Proof::Error);
        assert_eq!(m.last_used(), None);
        assert_eq!(m.prove(&insert(&main, 7, 0, "D"), None), Proof::Missing { charge_to: None });
        let bytes = m.ensure_loaded(&|| encode(&main)).expect("reloaded");
        let main = rebuilt(&bytes);
        let u = insert(&main, 7, 0, "D");
        assert_eq!(m.prove(&u, None), Proof::Applied);
        apply_main(&main, &u);
        assert_eq!(text(&main), "DABCHello world");
        m.drop_mirror();
        assert_eq!(m.last_used(), None);
        assert_eq!(m.prove(&insert(&main, 7, 0, "E"), None), Proof::Missing { charge_to: None });
        finish(&rt, &pool);
    }

    #[test]
    fn merge_pairs_is_killed_and_main_never_applies_it() {
        let _serial = serial();
        let rt = runtime();
        // A second longer for the attack alone, so it is killed even if this process stalls meanwhile.
        #[cfg(debug_assertions)]
        let _delay = ApplyDelay::set(1_000, 100_000);
        let pool = ApplyPool::new(config(Duration::from_secs(2), 1));
        let mut m = Mirror::new(Some(pool.clone()), rt.handle().clone(), 1);
        let main = rebuilt(&m.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        let before = encode(&main);
        let attack = merge_pairs(150_000);
        let proof = prove_attack(&mut m, &attack);
        assert_eq!(proof, Proof::Killed);
        if proof == Proof::Applied {
            apply_main(&main, &attack);
        }
        assert_eq!(text(&main), "Hello world");
        assert_eq!(encode(&main), before, "main holds no part of the killed frame");
        // The next frame finds the mirror gone, charged to the attacker; the rebuild proves it.
        let u = insert(&main, 7, 0, "x");
        assert_eq!(m.prove(&u, None), Proof::Missing { charge_to: attacker() });
        let main = rebuilt(&m.ensure_loaded(&|| encode(&main)).expect("reloaded"));
        assert_eq!(m.prove(&u, None), Proof::Applied);
        apply_main(&main, &u);
        assert_eq!(text(&main), "xHello world");
        finish(&rt, &pool);
    }

    #[test]
    fn a_neighbour_killed_with_the_process_is_missing_then_rebuilt() {
        let _serial = serial();
        let rt = runtime();
        #[cfg(debug_assertions)]
        let _delay = ApplyDelay::set(1_000, 100_000);
        let pool = ApplyPool::new(config(Duration::from_secs(2), 1));
        let mut attacked = Mirror::new(Some(pool.clone()), rt.handle().clone(), 1);
        let mut honest = Mirror::new(Some(pool.clone()), rt.handle().clone(), 2);
        let a = rebuilt(&attacked.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        let h = rebuilt(&honest.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        assert_eq!(prove_attack(&mut attacked, &merge_pairs(150_000)), Proof::Killed);
        assert_eq!(text(&a), "Hello world");
        // The honest document shared the killed process: Missing, charged to the attacker.
        let u = insert(&h, 7, 5, "!");
        assert_eq!(honest.prove(&u, Some(Arc::from("user:honest"))), Proof::Missing { charge_to: attacker() });
        let h = rebuilt(&honest.ensure_loaded(&|| encode(&h)).expect("reloaded"));
        assert_eq!(honest.prove(&u, Some(Arc::from("user:honest"))), Proof::Applied);
        apply_main(&h, &u);
        assert_eq!(text(&h), "Hello! world");
        // A second missing after the rebuild would count as Busy (the actor's rule, C6); here
        // the rebuilt mirror keeps applying.
        let u = insert(&h, 7, 0, ">");
        assert_eq!(honest.prove(&u, None), Proof::Applied);
        finish(&rt, &pool);
        // Shutdown is final: a load fails and returns no bytes, an apply is Busy.
        assert_eq!(honest.prove(&u, None), Proof::Busy);
        assert_eq!(honest.ensure_loaded(&|| encode(&h)), None);
        assert_eq!(workers(), Vec::<String>::new());
    }

    /// The debug-only apply delay (worker.rs) for updates of at least `min_bytes`, in this
    /// process's environment until the guard drops: every apply process spawned meanwhile inherits
    /// it (the pool passes it through). The caller holds `serial()`.
    #[cfg(debug_assertions)]
    struct ApplyDelay;

    #[cfg(debug_assertions)]
    impl ApplyDelay {
        fn set(ms: u64, min_bytes: usize) -> ApplyDelay {
            std::env::set_var(crate::ws::worker::TEST_APPLY_DELAY_ENV, format!("{ms}:{min_bytes}"));
            ApplyDelay
        }
    }

    #[cfg(debug_assertions)]
    impl Drop for ApplyDelay {
        fn drop(&mut self) {
            std::env::remove_var(crate::ws::worker::TEST_APPLY_DELAY_ENV);
        }
    }

    // D-093.1: a cheap frame queued in its slot behind a slow job is charged its own apply, not the
    // wait: the worker measures the job, and `prove_timed` reports the rest of the call as wait,
    // which `FrameParts` keeps out of the session, identity and spend record.
    // Time bounds scale with a baseline measured in the test (slack, head start), so the claim holds
    // on slow runners; charging the wait would exceed them at any speed.
    #[cfg(debug_assertions)]
    #[test]
    fn d093_a_cheap_frame_behind_a_slow_job_is_charged_its_own_apply() {
        use crate::config::V2Charge;
        use crate::ws::budget::FrameParts;
        let _serial = serial();
        let rt = runtime();
        let mut c = config(Duration::from_secs(5), 1);
        c.job_deadline = Duration::from_secs(5);
        let pool = ApplyPool::new(c);
        const DELAY_MS: u64 = 600;
        // One small slot: both documents share it; only the 8 KiB frame is delayed.
        let _delay = ApplyDelay::set(DELAY_MS, 8_000);
        let mut slow = Mirror::new(Some(pool.clone()), rt.handle().clone(), 1);
        let mut cheap = Mirror::new(Some(pool.clone()), rt.handle().clone(), 2);
        let s = rebuilt(&slow.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        let h = rebuilt(&cheap.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        let ms = |d: Duration| d.as_secs_f64() * 1000.0;
        // Baseline: three uncontended cheap proves on this runner (far under the delay threshold).
        let mut base = Duration::ZERO;
        for k in 0..3 {
            let u = insert(&h, 20 + k, 0, "b");
            let t = Instant::now();
            let (proof, _) = cheap.prove_timed(&u, Some(Arc::from("user:honest")), false);
            let took = t.elapsed();
            assert_eq!(proof, Proof::Applied);
            base = base.max(took);
        }
        let slack = (base * 3).clamp(Duration::from_millis(50), Duration::from_millis(DELAY_MS / 4));
        let head = (base * 3).clamp(Duration::from_millis(150), Duration::from_millis(250));
        println!("d093: base {base:?}, slack {slack:?}, head start {head:?}");
        let big = insert(&s, 7, 0, &"y".repeat(10_000));
        assert!(big.len() >= 8_000);
        let slow_job = std::thread::spawn(move || {
            let t = Instant::now();
            let (proof, wait) = slow.prove_timed(&big, attacker(), false);
            (proof, wait, t.elapsed())
        });
        // Let the slow job reach the worker, then queue the cheap one behind it.
        std::thread::sleep(head);
        let u = insert(&h, 8, 0, "x");
        let t = Instant::now();
        let (proof, wait) = cheap.prove_timed(&u, Some(Arc::from("user:honest")), false);
        let wall = t.elapsed();
        assert_eq!(proof, Proof::Applied);
        let (slow_proof, slow_wait, slow_wall) = slow_job.join().unwrap();
        assert_eq!(slow_proof, Proof::Applied);
        // The cheap frame waited for most of the slow job (~450 ms) and is charged only its own apply:
        // under `slack`, 3 x an uncontended cheap prove on this runner, between 50 and 150 ms.
        assert!(wall >= Duration::from_millis(300), "the cheap frame queued: {wall:?}");
        let own = wall - wait;
        assert!(own < slack, "own {own:?} of {wall:?}, slack {slack:?}");
        // The slow job's own time is its delay, and it waited for nothing: its wait is only the pipe and scheduling,
        // which a loaded runner stretches, so it is bounded at a quarter of the delay (reporting the delay as wait
        // would put it over 600 ms).
        assert!(slow_wall - slow_wait >= Duration::from_millis(DELAY_MS), "{slow_wall:?} {slow_wait:?}");
        assert!(slow_wait < Duration::from_millis(DELAY_MS / 4), "the slow job waited for nothing: {slow_wait:?}");
        // What the budgets see: the session and identity pay ~own; the process bucket the whole wall.
        let parts = FrameParts { rest_ms: ms(own), wait_ms: ms(wait), ..Default::default() };
        for mode in [V2Charge::Reduced, V2Charge::Full] {
            assert!(parts.session_ms(mode) < ms(slack), "{mode:?}: {}, slack {slack:?}", parts.session_ms(mode));
        }
        assert!(parts.own_ms() < ms(slack), "own_ms {}, slack {slack:?}", parts.own_ms());
        assert!((parts.full_ms() - ms(wall)).abs() < 1.0);
        finish(&rt, &pool);
    }

    // D-093.2: a frame predicted expensive (`large`) is applied in LARGE: its document leaves the
    // small slot (Missing, then a reload there), so a cheap frame on another document of that small
    // slot completes while the large frame is still running.
    #[cfg(debug_assertions)]
    #[test]
    fn d093_a_cheap_frame_completes_while_a_large_frame_runs() {
        let _serial = serial();
        let rt = runtime();
        let mut c = config(Duration::from_secs(5), 1);
        c.job_deadline = Duration::from_secs(5);
        let pool = ApplyPool::new(c);
        const DELAY_MS: u64 = 1_000;
        let _delay = ApplyDelay::set(DELAY_MS, 8_000);
        let mut heavy = Mirror::new(Some(pool.clone()), rt.handle().clone(), 1);
        let mut cheap = Mirror::new(Some(pool.clone()), rt.handle().clone(), 2);
        let s = rebuilt(&heavy.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        let h = rebuilt(&cheap.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded"));
        let big = insert(&s, 7, 0, &"y".repeat(10_000));
        let (tx, rx) = std::sync::mpsc::channel();
        let large_job = std::thread::spawn(move || {
            // The actor's step 5: Missing (moved off the small slot), reload in LARGE, prove again.
            let (first, _) = heavy.prove_timed(&big, attacker(), true);
            assert_eq!(first, Proof::Missing { charge_to: None });
            // The LARGE process spawns now (with the delay hook).
            assert!(heavy.ensure_loaded(&|| encode(&s)).is_some());
            tx.send(()).unwrap();
            let t = Instant::now();
            let (second, _) = heavy.prove_timed(&big, attacker(), true);
            (second, t.elapsed())
        });
        // The cheap document's process is the small slot; the heavy one now lives in LARGE.
        rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let u = insert(&h, 8, 0, "x");
        let t = Instant::now();
        let (proof, _) = cheap.prove_timed(&u, None, false);
        let cheap_wall = t.elapsed();
        assert_eq!(proof, Proof::Applied);
        assert!(!large_job.is_finished(), "the large frame is still running");
        assert!(cheap_wall < Duration::from_millis(300), "the cheap frame did not wait: {cheap_wall:?}");
        let (second, large_wall) = large_job.join().unwrap();
        assert_eq!(second, Proof::Applied);
        assert!(large_wall >= Duration::from_millis(DELAY_MS), "{large_wall:?}");
        finish(&rt, &pool);
    }

    // D-129 step 1: a document's unload (the actor's `release`) and D-092's relief both end in
    // `drop_mirror`; so do the D-093.2 move to LARGE and an apply error. After every document's
    // mirror is dropped, no apply process holds any mirror (each process reports its own count).
    #[cfg(debug_assertions)]
    #[test]
    fn d129_no_mirror_outlives_its_documents_unload() {
        let _serial = serial();
        let rt = runtime();
        let pool = ApplyPool::new(config(Duration::from_secs(5), 2));
        const N: u64 = 8;
        let mut mirrors: Vec<Mirror> = (1..=N).map(|d| Mirror::new(Some(pool.clone()), rt.handle().clone(), d)).collect();
        let mut mains = Vec::new();
        for m in &mut mirrors {
            mains.push(rebuilt(&m.ensure_loaded(&|| encode(&server_doc("Hello world"))).expect("loaded")));
        }
        for (m, main) in mirrors.iter_mut().zip(&mains) {
            let u = insert(main, 7, 0, "x");
            assert_eq!(m.prove(&u, None), Proof::Applied);
            apply_main(main, &u);
        }
        let held: u64 = rt.block_on(pool.live_mirrors()).into_iter().flatten().sum();
        assert_eq!(held, N, "every document has one mirror");
        // Document 1 moves to LARGE (D-093.2); document 2's mirror is dropped on an apply error.
        let (first, _) = mirrors[0].prove_timed(&insert(&mains[0], 7, 0, "y"), None, true);
        assert_eq!(first, Proof::Missing { charge_to: None });
        assert!(mirrors[0].ensure_loaded(&|| encode(&mains[0])).is_some());
        assert_eq!(mirrors[1].prove(&[0xff, 0xff, 0xff], None), Proof::Error);
        let held: u64 = rt.block_on(pool.live_mirrors()).into_iter().flatten().sum();
        assert_eq!(held, N - 1, "the move left no copy behind; the error dropped its mirror");
        // Every document unloads.
        for m in &mut mirrors {
            m.drop_mirror();
        }
        let live = rt.block_on(pool.live_mirrors());
        assert!(live.iter().filter(|c| c.is_some()).count() >= 3, "two small slots and LARGE ran: {live:?}");
        assert!(live.iter().all(|c| c.unwrap_or(0) == 0), "mirrors outlived their documents: {live:?}");
        finish(&rt, &pool);
    }

    // D-129 step 1: the pool's idle sweep frees the processes' mirrors too.
    #[cfg(debug_assertions)]
    #[test]
    fn d129_idle_dropped_mirrors_are_freed() {
        let _serial = serial();
        let rt = runtime();
        let mut c = config(Duration::from_secs(5), 2);
        c.idle_drop = Duration::from_millis(100);
        let pool = ApplyPool::new(c);
        let mut a = Mirror::new(Some(pool.clone()), rt.handle().clone(), 1);
        let mut b = Mirror::new(Some(pool.clone()), rt.handle().clone(), 2);
        assert!(a.ensure_loaded(&|| encode(&server_doc("Hello world"))).is_some());
        assert!(b.ensure_loaded(&|| encode(&server_doc("Hello world"))).is_some());
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let live = rt.block_on(pool.live_mirrors());
            if live.iter().all(|c| c.unwrap_or(0) == 0) {
                break;
            }
            assert!(Instant::now() < deadline, "idle mirrors were not freed: {live:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
        finish(&rt, &pool);
    }
}
