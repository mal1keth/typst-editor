//! CRDT benchmark, yrs side (contract: .swarm/specs/CB-shared.md).
//! Modes: typing <FIX>, load <FIX> <runs>, attack <FIX>/attacks/<slug>, hold <FIX|none>.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use serde_json::{json, Map, Value};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Transact, Update};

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
        _ => (Err("usage: typing <FIX> | load <FIX> <runs> | attack <dir> | hold <FIX|none>".into()), "usage"),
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
    use yrs::Text;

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
    fn bad_update_errors() {
        let doc = new_doc();
        assert!(apply(&doc, &[0xff, 0xff, 0xff]).is_err());
    }
}
