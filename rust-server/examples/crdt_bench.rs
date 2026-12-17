//! CRDT benchmark, yrs side (contract: .swarm/specs/CB-shared.md).
//! Modes: typing <FIX>, load <FIX> <runs>, attack <FIX>/attacks/<slug>, hold <FIX|none>.
//! Calibration modes (WS-13, plan §3.6), on fixtures.ts --calib:
//! estimate <FIX>/calib/cases/<slug> (C1: the server's own scan, reduce and cost::estimate per
//! frame, then the timed apply of the reduced update), keystroke <FIX>/calib/v2max (C6: one
//! keystroke's whole-state frame through parse, admit and two applies), reload
//! <FIX>/calib/v2max <server-exe> (C7: kill, respawn and reload of a mirror in the apply pool).

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};
use typst_editor_server::config::Config;
use typst_editor_server::ws::cost::{self, CostReport};
use typst_editor_server::ws::limits::Limits;
use typst_editor_server::ws::pool::{ApplyOutcome, ApplyPool, LoadOutcome, PoolConfig};
use typst_editor_server::ws::protocol::{bytes_json, parse_client_frame, ClientFrame};
use typst_editor_server::ws::scan::{reduce, scan_update_v1, KnownDeletes};
use typst_editor_server::ws::validate::{admit, Owners, Verdict};
use yrs::inspect::Inspect;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);

// SAFETY: delegates every operation to `System`, only adding bookkeeping.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(l) };
        if !p.is_null() {
            LIVE.fetch_add(l.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn alloc_zeroed(&self, l: Layout) -> *mut u8 {
        let p = unsafe { System.alloc_zeroed(l) };
        if !p.is_null() {
            LIVE.fetch_add(l.size(), Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        unsafe { System.dealloc(p, l) };
        LIVE.fetch_sub(l.size(), Ordering::Relaxed);
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new_size: usize) -> *mut u8 {
        let q = unsafe { System.realloc(p, l, new_size) };
        if !q.is_null() {
            LIVE.fetch_add(new_size, Ordering::Relaxed);
            LIVE.fetch_sub(l.size(), Ordering::Relaxed);
        }
        q
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

type Res<T> = Result<T, String>;

fn read_file(p: &Path) -> Res<Vec<u8>> {
    std::fs::read(p).map_err(|e| format!("read {}: {e}", p.display()))
}

fn read_frames(p: &Path) -> Res<Vec<Vec<u8>>> {
    let b = read_file(p)?;
    let u32_at = |o: usize| -> Res<usize> {
        b.get(o..o + 4)
            .map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as usize)
            .ok_or_else(|| format!("truncated framed list {}", p.display()))
    };
    let n = u32_at(0)?;
    let mut off = 4;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let len = u32_at(off)?;
        off += 4;
        let item = b
            .get(off..off + len)
            .ok_or_else(|| format!("truncated frame in {}", p.display()))?;
        out.push(item.to_vec());
        off += len;
    }
    Ok(out)
}

fn fnv1a64(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn new_doc() -> Doc {
    let doc = Doc::new();
    doc.get_or_insert_text("content");
    doc
}

/// Decode + apply in one write transaction. Returns (elapsed ms, pending).
fn apply(doc: &Doc, bytes: &[u8]) -> Res<(f64, bool)> {
    let t = Instant::now();
    let mut txn = doc.transact_mut();
    let update = Update::decode_v1(bytes).map_err(|e| format!("decode: {e}"))?;
    txn.apply_update(update).map_err(|e| format!("apply: {e}"))?;
    let pending = txn.store().pending_update().is_some() || txn.store().pending_ds().is_some();
    // Commit inside the timed region: yrs does GC and struct merging on commit, which Yjs does
    // inside applyUpdate (its transaction cleanup).
    drop(txn);
    let elapsed = ms(t);
    Ok((elapsed, pending))
}

fn text_hash(doc: &Doc) -> String {
    let text = doc.get_or_insert_text("content");
    let txn = doc.transact();
    fnv1a64(text.get_string(&txn).as_bytes())
}

fn base(fix: &Path) -> Res<Doc> {
    let doc = new_doc();
    apply(&doc, &read_file(&fix.join("base.bin"))?)?;
    Ok(doc)
}

fn base_json(mode: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("runtime".into(), json!("yrs"));
    m.insert("mode".into(), json!(mode));
    m
}

fn run_typing(fix: &Path) -> Res<Value> {
    let doc = base(fix)?;
    let frames = read_frames(&fix.join("typing.bin"))?;
    let mut times = Vec::with_capacity(frames.len());
    let mut pending = false;
    for f in &frames {
        let (t, p) = apply(&doc, f)?;
        times.push(t);
        pending |= p;
    }
    let mut m = base_json("typing");
    m.insert("n".into(), json!(frames.len()));
    m.insert("per_update_ms".into(), json!(times));
    m.insert("text_hash".into(), json!(text_hash(&doc)));
    if pending {
        m.insert("pending".into(), json!(true));
    }
    Ok(Value::Object(m))
}

fn run_load(fix: &Path, runs: usize) -> Res<Value> {
    let bytes = read_file(&fix.join("base.bin"))?;
    let (mut load, mut sv, mut full) = (vec![], vec![], vec![]);
    let (mut sv_bytes, mut full_bytes, mut hash) = (0, 0, String::new());
    let mut pending = false;
    for _ in 0..runs {
        let doc = new_doc();
        let (t, p) = apply(&doc, &bytes)?;
        pending |= p;
        load.push(t);
        let txn = doc.transact();
        let t = Instant::now();
        let s = txn.state_vector().encode_v1();
        sv.push(ms(t));
        let t = Instant::now();
        let f = txn.encode_state_as_update_v1(&StateVector::default());
        full.push(ms(t));
        sv_bytes = s.len();
        full_bytes = f.len();
        drop(txn);
        hash = text_hash(&doc);
    }
    let mut m = base_json("load");
    m.insert("load_ms".into(), json!(load));
    m.insert("sv_ms".into(), json!(sv));
    m.insert("full_ms".into(), json!(full));
    m.insert("sv_bytes".into(), json!(sv_bytes));
    m.insert("full_bytes".into(), json!(full_bytes));
    m.insert("text_hash".into(), json!(hash));
    if pending {
        m.insert("pending".into(), json!(true));
    }
    Ok(Value::Object(m))
}

fn run_attack(dir: &Path) -> Res<Value> {
    let doc = base(dir)?;
    let mut pending = false;
    let mut prelude_ms = vec![];
    for f in read_frames(&dir.join("prelude.bin"))? {
        let (t, p) = apply(&doc, &f)?;
        prelude_ms.push(t);
        pending |= p;
    }
    let frames = read_frames(&dir.join("updates.bin"))?;
    let mut apply_ms = vec![];
    for f in &frames {
        let (t, p) = apply(&doc, f)?;
        apply_ms.push(t);
        pending |= p;
    }
    let slug = dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut m = base_json("attack");
    m.insert("slug".into(), json!(slug));
    m.insert("frame_bytes".into(), json!(frames.iter().map(Vec::len).collect::<Vec<_>>()));
    m.insert("apply_ms".into(), json!(apply_ms));
    m.insert("prelude_ms".into(), json!(prelude_ms));
    m.insert("text_hash".into(), json!(text_hash(&doc)));
    if pending {
        m.insert("pending".into(), json!(true));
    }
    Ok(Value::Object(m))
}

fn run_hold(fix: &str) -> Res<()> {
    let doc = if fix == "none" { None } else { Some(base(Path::new(fix))?) };
    let heap = LIVE.load(Ordering::Relaxed);
    let mut m = base_json("hold");
    m.insert("ready".into(), json!(true));
    m.insert("heap_bytes".into(), json!(heap));
    let mut out = std::io::stdout();
    writeln!(out, "{}", Value::Object(m)).and_then(|_| out.flush()).map_err(|e| e.to_string())?;
    let _keep = doc;
    loop {
        std::thread::sleep(std::time::Duration::from_secs(3600));
    }
}

// ------------------------------------------------------------ calibration (WS-13) ---

fn sv_map<T: ReadTxn>(txn: &T) -> HashMap<u64, u32> {
    txn.state_vector().iter().map(|(c, k)| (c.get(), *k)).collect()
}

fn report_json(r: &CostReport) -> Value {
    json!({
        "new_structs": r.new_structs, "new_ranges": r.new_ranges, "bytes_moved": r.bytes_moved,
        "covered": r.covered, "integration_steps": r.integration_steps, "merge_moves": r.merge_moves,
        "bytes_scanned": r.bytes_scanned,
    })
}

fn structs_of(doc: &Doc) -> u64 {
    doc.transact().total_blocks()
}

/// C1: per measured frame, the server's estimate (scan, reduce against main with the known
/// deletes so far, `cost::estimate` with no caps) and the apply of the reduced update, timed
/// as `apply` (decode, apply, commit). A frame the scan refuses is applied whole, untimed for
/// the fit, so the frames after it see the same document.
fn run_estimate(dir: &Path) -> Res<Value> {
    let doc = base(dir)?;
    let mut pending = false;
    for f in read_frames(&dir.join("prelude.bin"))? {
        pending |= apply(&doc, &f)?.1;
    }
    let structs_before = structs_of(&doc);
    let mut known = KnownDeletes::default();
    let mut frames_out = vec![];
    for f in read_frames(&dir.join("updates.bin"))? {
        let t = Instant::now();
        let txn = doc.transact();
        let sv = sv_map(&txn);
        let scanned = scan_update_v1(&f);
        let mut o = Map::new();
        o.insert("frame_bytes".into(), json!(f.len()));
        match scanned {
            Err(e) => {
                drop(txn);
                o.insert("scan_error".into(), json!(format!("{e:?}")));
                let (a, p) = apply(&doc, &f)?;
                pending |= p;
                o.insert("apply_ms".into(), json!(a));
            }
            Ok(scanned) => {
                let reduced = reduce(&scanned, &f, &sv, &known);
                let report = cost::estimate(&txn, &scanned, &reduced);
                let est_ms = ms(t);
                drop(txn);
                o.insert("estimate_ms".into(), json!(est_ms));
                o.insert("report".into(), report_json(&report));
                o.insert("reduced_bytes".into(), json!(reduced.update.len()));
                let a = if reduced.empty {
                    0.0
                } else {
                    let (a, p) = apply(&doc, &reduced.update)?;
                    pending |= p;
                    a
                };
                o.insert("apply_ms".into(), json!(a));
                let after = sv_map(&doc.transact());
                known.add_clamped(&reduced.new_ds, &after);
            }
        }
        frames_out.push(Value::Object(o));
    }
    let slug = dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut m = base_json("estimate");
    m.insert("slug".into(), json!(slug));
    m.insert("structs_before".into(), json!(structs_before));
    m.insert("structs_after".into(), json!(structs_of(&doc)));
    m.insert("frames".into(), json!(frames_out));
    m.insert("text_hash".into(), json!(text_hash(&doc)));
    if pending {
        m.insert("pending".into(), json!(true));
    }
    Ok(Value::Object(m))
}

fn default_limits() -> Res<Limits> {
    let config = Config::from_lookup(|_| None).map_err(|e| format!("config: {e}"))?;
    Ok(Limits::from_config(&config))
}

fn verdict_name(v: &Verdict) -> String {
    match v {
        Verdict::Apply { .. } => "apply".into(),
        Verdict::Nothing => "nothing".into(),
        Verdict::Invalid(r) => format!("invalid: {r}"),
        Verdict::TooCostly => "too_costly".into(),
    }
}

/// C6: a tab holding the document types one keystroke at a time (typing.bin, from Yjs) and
/// sends its whole state, as the v2 client does (cl:431-439). Timed per keystroke, as the
/// actor runs it: parse of the JSON text frame, `validate::admit` (scan, reduce, counts,
/// ownership, estimate) against main with the default limits, then the apply on the mirror
/// and on main. Keystroke 0 is the first frame after a load: the server knows no deletes yet,
/// so it re-sends every delete range of the document; it is reported apart.
fn run_keystroke(dir: &Path) -> Res<Value> {
    let limits = default_limits()?;
    let main_doc = base(dir)?;
    let mirror = base(dir)?;
    let tab = base(dir)?;
    let keys = read_frames(&dir.join("typing.bin"))?;
    let meta: Value = serde_json::from_slice(&read_file(&dir.join("meta.json"))?).map_err(|e| e.to_string())?;
    let tab_client = meta["tab"].as_u64().ok_or("meta.tab missing")?;
    let mut owners = Owners::new();
    owners.commit_claims("s", &[tab_client], limits.max_claims_per_session);
    let mut known = KnownDeletes::default();
    let (mut parse_v, mut admit_v, mut mirror_v, mut main_v, mut total_v) = (vec![], vec![], vec![], vec![], vec![]);
    let mut verdicts: HashMap<String, u64> = HashMap::new();
    let (mut frame_bytes, mut text_bytes) = (0usize, 0usize);
    let mut first_report = Value::Null;
    let mut max_report = CostReport::default();
    for (k, key) in keys.iter().enumerate() {
        apply(&tab, key)?;
        let frame = tab.transact().encode_state_as_update_v1(&StateVector::default());
        let text = format!("{{\"type\":\"update\",\"data\":{}}}", bytes_json(&frame));
        frame_bytes = frame.len();
        text_bytes = text.len();
        // Untimed: the terms of this frame.
        {
            let txn = main_doc.transact();
            let sv = sv_map(&txn);
            let scanned = scan_update_v1(&frame).map_err(|e| format!("keystroke {k} scan: {e:?}"))?;
            let reduced = reduce(&scanned, &frame, &sv, &known);
            let r = cost::estimate(&txn, &scanned, &reduced);
            if k == 0 {
                first_report = report_json(&r);
            } else {
                max_report.new_structs = max_report.new_structs.max(r.new_structs);
                max_report.new_ranges = max_report.new_ranges.max(r.new_ranges);
                max_report.bytes_moved = max_report.bytes_moved.max(r.bytes_moved);
                max_report.covered = max_report.covered.max(r.covered);
                max_report.integration_steps = max_report.integration_steps.max(r.integration_steps);
                max_report.merge_moves = max_report.merge_moves.max(r.merge_moves);
            }
        }
        let t = Instant::now();
        // SWARM-PATCH(RF-01): parse_client_frame gained its max_awareness parameter.
        let ClientFrame::Update { data, .. } = parse_client_frame(&text, usize::MAX) else {
            return Err(format!("keystroke {k}: frame did not parse"));
        };
        let parse_ms = ms(t);
        let t1 = Instant::now();
        let verdict = {
            let txn = main_doc.transact();
            let sv = sv_map(&txn);
            admit(&txn, &data, &sv, &known, &owners, "s", &limits)
        };
        let admit_ms = ms(t1);
        *verdicts.entry(verdict_name(&verdict)).or_default() += 1;
        let (mut mirror_ms, mut main_ms) = (0.0, 0.0);
        if let Verdict::Apply { update, new_ds, .. } = &verdict {
            mirror_ms = apply(&mirror, update)?.0;
            main_ms = apply(&main_doc, update)?.0;
            let after = sv_map(&main_doc.transact());
            known.add_clamped(new_ds, &after);
        }
        let total = ms(t);
        if k == 0 {
            let mut m = Map::new();
            m.insert("parse_ms".into(), json!(parse_ms));
            m.insert("admit_ms".into(), json!(admit_ms));
            m.insert("total_ms".into(), json!(total));
            m.insert("verdict".into(), json!(verdict_name(&verdict)));
            first_report["timing"] = Value::Object(m);
            continue;
        }
        parse_v.push(parse_ms);
        admit_v.push(admit_ms);
        mirror_v.push(mirror_ms);
        main_v.push(main_ms);
        total_v.push(total);
    }
    let mut m = base_json("keystroke");
    m.insert("structs".into(), json!(structs_of(&main_doc)));
    m.insert("frame_bytes".into(), json!(frame_bytes));
    m.insert("text_bytes".into(), json!(text_bytes));
    m.insert("first".into(), first_report);
    m.insert("max_report".into(), report_json(&max_report));
    m.insert("verdicts".into(), json!(verdicts));
    m.insert("parse_ms".into(), json!(parse_v));
    m.insert("admit_ms".into(), json!(admit_v));
    m.insert("apply_mirror_ms".into(), json!(mirror_v));
    m.insert("apply_main_ms".into(), json!(main_v));
    m.insert("total_ms".into(), json!(total_v));
    Ok(Value::Object(m))
}

/// C7: an apply pool of the real worker (`<server-exe> --collab-worker`) loads the document
/// (cold: spawn + load), a paste frame is killed by a 1 ms apply deadline, and the mirror is
/// reloaded (respawn + reload), as the actor does after `Missing`.
fn run_reload(dir: &Path, exe: &Path) -> Res<Value> {
    let state: Arc<[u8]> = read_file(&dir.join("base.bin"))?.into();
    let doc = base(dir)?;
    let structs = structs_of(&doc);
    // The kill frame: a 6 MB paste at the front by a new client.
    let paste = {
        let tab = base(dir)?;
        let text = tab.get_or_insert_text("content");
        let sv = tab.transact().state_vector();
        text.insert(&mut tab.transact_mut(), 0, &"x".repeat(6_000_000));
        let txn = tab.transact();
        txn.encode_state_as_update_v1(&sv)
    };
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| e.to_string())?;
    rt.block_on(async move {
        let pool = ApplyPool::new(PoolConfig {
            exe: exe.to_path_buf(),
            small_slots: 1,
            apply_deadline: Duration::from_millis(1),
            job_deadline: Duration::from_secs(2),
            load_deadline: Duration::from_secs(60),
            large_structs: 500_000,
            quarantine_for: Duration::from_secs(600),
            idle_drop: Duration::ZERO,
        });
        let t = Instant::now();
        let cold = pool.load(1, structs, state.clone()).await;
        let cold_ms = ms(t);
        let t = Instant::now();
        let killed = pool.apply(1, None, paste.into()).await;
        let kill_ms = ms(t);
        let missing = pool.apply(1, None, Arc::from(&[0u8, 0][..])).await;
        let t = Instant::now();
        let reload = pool.load(1, structs, state).await;
        let reload_ms = ms(t);
        pool.shutdown().await;
        let mut m = base_json("reload");
        m.insert("structs".into(), json!(structs));
        m.insert("cold_load_ms".into(), json!(cold_ms));
        m.insert("cold".into(), json!(format!("{cold:?}")));
        m.insert("kill_ms".into(), json!(kill_ms));
        m.insert("killed".into(), json!(matches!(killed, ApplyOutcome::Killed { .. })));
        m.insert("kill_outcome".into(), json!(format!("{killed:?}")));
        m.insert("then".into(), json!(format!("{missing:?}")));
        m.insert("reload_ms".into(), json!(reload_ms));
        m.insert("reloaded".into(), json!(matches!(reload, LoadOutcome::Loaded { .. })));
        m.insert("reload".into(), json!(format!("{reload:?}")));
        Ok(Value::Object(m))
    })
}

fn dispatch(args: &[String]) -> (Res<Value>, &'static str) {
    let arg = |i: usize| args.get(i).map(String::as_str).ok_or_else(|| "missing argument".to_string());
    match args.first().map(String::as_str) {
        Some("typing") => (arg(1).and_then(|p| run_typing(Path::new(p))), "typing"),
        Some("load") => (
            arg(1).and_then(|p| {
                let runs = arg(2)?.parse::<usize>().map_err(|e| format!("runs: {e}"))?;
                run_load(Path::new(p), runs)
            }),
            "load",
        ),
        Some("attack") => (arg(1).and_then(|p| run_attack(Path::new(p))), "attack"),
        Some("estimate") => (arg(1).and_then(|p| run_estimate(Path::new(p))), "estimate"),
        Some("keystroke") => (arg(1).and_then(|p| run_keystroke(Path::new(p))), "keystroke"),
        Some("reload") => (arg(1).and_then(|p| run_reload(Path::new(p), Path::new(arg(2)?))), "reload"),
        _ => (
            Err("usage: typing <FIX> | load <FIX> <runs> | attack <dir> | hold <FIX|none> | estimate <dir> \
                 | keystroke <dir> | reload <dir> <server-exe>"
                .into()),
            "usage",
        ),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("hold") {
        let r = args.get(1).ok_or_else(|| "missing argument".to_string()).and_then(|f| run_hold(f));
        if let Err(e) = r {
            println!("{}", json!({"runtime":"yrs","mode":"hold","error":e}));
            std::process::exit(1);
        }
        return;
    }
    match dispatch(&args) {
        (Ok(v), _) => println!("{v}"),
        (Err(e), mode) => {
            println!("{}", json!({"runtime":"yrs","mode":mode,"error":e}));
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames_bytes(items: &[Vec<u8>]) -> Vec<u8> {
        let mut o = (items.len() as u32).to_le_bytes().to_vec();
        for i in items {
            o.extend((i.len() as u32).to_le_bytes());
            o.extend(i);
        }
        o
    }

    /// Returns (dir, expected text). base = "hello", edits = " world" then "!".
    fn fixture() -> (tempfile::TempDir, String) {
        let d = tempfile::tempdir().unwrap();
        let src = Doc::new();
        let t = src.get_or_insert_text("content");
        t.insert(&mut src.transact_mut(), 0, "hello");
        let base = src.transact().encode_state_as_update_v1(&StateVector::default());
        let mut ups = vec![];
        for (i, s) in [(5u32, " world"), (11, "!")] {
            let sv = src.transact().state_vector();
            t.insert(&mut src.transact_mut(), i, s);
            ups.push(src.transact().encode_state_as_update_v1(&sv));
        }
        let p = d.path();
        std::fs::write(p.join("base.bin"), &base).unwrap();
        std::fs::write(p.join("typing.bin"), frames_bytes(&ups)).unwrap();
        let a = p.join("attacks").join("tiny");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(a.join("base.bin"), &base).unwrap();
        std::fs::write(a.join("prelude.bin"), frames_bytes(&ups[..1])).unwrap();
        std::fs::write(a.join("updates.bin"), frames_bytes(&ups[1..])).unwrap();
        (d, "hello world!".to_string())
    }

    #[test]
    fn hash_empty() {
        assert_eq!(fnv1a64(b""), "cbf29ce484222325");
    }

    #[test]
    fn typing_mode() {
        let (d, text) = fixture();
        let v = run_typing(d.path()).unwrap();
        assert_eq!(v["runtime"], "yrs");
        assert_eq!(v["n"], 2);
        assert_eq!(v["per_update_ms"].as_array().unwrap().len(), 2);
        assert_eq!(v["text_hash"], fnv1a64(text.as_bytes()));
        assert!(v.get("pending").is_none());
    }

    #[test]
    fn load_mode() {
        let (d, _) = fixture();
        let v = run_load(d.path(), 3).unwrap();
        assert_eq!(v["load_ms"].as_array().unwrap().len(), 3);
        assert_eq!(v["full_ms"].as_array().unwrap().len(), 3);
        assert!(v["sv_bytes"].as_u64().unwrap() > 0);
        assert!(v["full_bytes"].as_u64().unwrap() > 0);
        assert_eq!(v["text_hash"], fnv1a64(b"hello"));
    }

    #[test]
    fn attack_mode() {
        let (d, text) = fixture();
        let v = run_attack(&d.path().join("attacks").join("tiny")).unwrap();
        assert_eq!(v["slug"], "tiny");
        assert_eq!(v["prelude_ms"].as_array().unwrap().len(), 1);
        assert_eq!(v["apply_ms"].as_array().unwrap().len(), 1);
        assert_eq!(v["frame_bytes"].as_array().unwrap().len(), 1);
        assert_eq!(v["text_hash"], fnv1a64(text.as_bytes()));
    }

    #[test]
    fn missing_prelude_reports_pending() {
        // Applying the second edit without the first leaves pending structs.
        let (d, _) = fixture();
        let ups = read_frames(&d.path().join("typing.bin")).unwrap();
        let doc = base(d.path()).unwrap();
        let (_, pending) = apply(&doc, &ups[1]).unwrap();
        assert!(pending);
    }

    #[test]
    fn estimate_mode() {
        let (d, text) = fixture();
        let v = run_estimate(&d.path().join("attacks").join("tiny")).unwrap();
        let f = &v["frames"].as_array().unwrap()[0];
        assert_eq!(f["report"]["new_structs"], 1);
        assert_eq!(f["report"]["new_ranges"], 0);
        assert!(f["apply_ms"].as_f64().unwrap() >= 0.0);
        assert_eq!(v["text_hash"], fnv1a64(text.as_bytes()));
    }

    #[test]
    fn bad_update_errors() {
        let doc = new_doc();
        assert!(apply(&doc, &[0xff, 0xff, 0xff]).is_err());
    }
}
