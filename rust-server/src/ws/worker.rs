//! `typst-editor-server --collab-worker`: an apply process (plan §2.5). Implemented by WS-04.
//!
//! Translated from Phase C's apply-worker.ts (`handle`, `apply`): the worker holds one mirror per
//! document and answers one frame at a time, in order. Validation and the cost estimate run on
//! the actor (D-048), so APPLY only applies; LOAD and APPLY clear pending structs, as the server
//! does on the real document, and APPLY reports whether there were any (AW:98-104, :120-126).
//!
//! Replies: LOAD → LOADED(u64 structs), or APPLIED with the error bit if the state does not
//! decode or apply; APPLY → PHASE just before `apply_update`, then APPLIED(u8 flags, u64
//! structs, u64 own µs), or DROPPED if this process holds no mirror of the document; DROP → DROPPED.
//!
//! D-093.1: `own µs` is the job's own execution in this process, from the frame read to the
//! commit (decode, apply, cleanup merges): the actor charges its sender that, never the time the
//! job queued in the slot behind other jobs.
//!
//! Test hook (debug builds only, EST-1): `YJS_TEST_APPLY_DELAY_MS` = `<ms>` or `<ms>:<min_bytes>`
//! makes APPLY sleep that long after PHASE, inside the deadline, for updates of at least
//! `min_bytes` bytes (0 when absent), so the kill tests have a deterministic slow apply.

use std::collections::HashMap;
use std::io::{self, BufReader, BufWriter, Write};
use std::time::{Duration, Instant};

use yrs::inspect::Inspect;
use yrs::updates::decoder::Decode;
use yrs::{Doc, OffsetKind, Options, ReadTxn, Transact, Update};

use super::ipc::{self, Frame};

/// APPLIED flag: the update left pending structs or deletions (cleared).
pub const FLAG_PENDING: u8 = 1;
/// APPLIED flag: the update did not decode or apply.
pub const FLAG_ERROR: u8 = 2;

/// The test hook's variable; the pool passes it to the apply process in debug builds only.
pub const TEST_APPLY_DELAY_ENV: &str = "YJS_TEST_APPLY_DELAY_MS";

/// The test hook's delay and the smallest update it applies to, from `get` (the environment).
/// Compiled out of release builds: there it is always None, whatever the environment.
fn test_apply_delay(get: impl Fn(&str) -> Option<String>) -> Option<(Duration, usize)> {
    #[cfg(debug_assertions)]
    {
        let v = get(TEST_APPLY_DELAY_ENV)?;
        let (ms, min) = v.trim().split_once(':').unwrap_or((v.trim(), "0"));
        let ms: u64 = ms.trim().parse().ok().filter(|&ms| ms > 0)?;
        Some((Duration::from_millis(ms), min.trim().parse().ok()?))
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = get;
        None
    }
}

/// Serve frames on stdin/stdout until EOF; the process exit code.
pub fn run() -> i32 {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut input = BufReader::with_capacity(1 << 16, stdin.lock());
    let mut output = BufWriter::new(stdout.lock());
    match serve(&mut input, &mut output) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("collab worker: {e}");
            1
        }
    }
}

fn serve(input: &mut impl io::Read, output: &mut impl Write) -> io::Result<()> {
    let mut mirrors: HashMap<u64, Doc> = HashMap::new();
    let delay = test_apply_delay(|k| std::env::var(k).ok());
    while let Some(frame) = ipc::read_frame(input)? {
        let reply = |op: u8, payload: Vec<u8>| Frame { op, job: frame.job, doc: frame.doc, payload };
        let out = match frame.op {
            ipc::OP_LOAD => {
                mirrors.remove(&frame.doc);
                match load(&frame.payload) {
                    Some((doc, structs)) => {
                        mirrors.insert(frame.doc, doc);
                        reply(ipc::OP_LOADED, structs.to_le_bytes().to_vec())
                    }
                    None => reply(ipc::OP_APPLIED, applied(FLAG_ERROR, 0, Duration::ZERO)),
                }
            }
            ipc::OP_APPLY => match mirrors.get(&frame.doc) {
                None => reply(ipc::OP_DROPPED, Vec::new()),
                Some(doc) => {
                    let started = Instant::now();
                    let (flags, structs) = apply(doc, &frame.payload, || {
                        ipc::write_frame(output, &reply(ipc::OP_PHASE, Vec::new()))?;
                        output.flush()?;
                        if let Some((d, _)) = delay.filter(|&(_, min)| frame.payload.len() >= min) {
                            std::thread::sleep(d);
                        }
                        Ok(())
                    })?;
                    reply(ipc::OP_APPLIED, applied(flags, structs, started.elapsed()))
                }
            },
            ipc::OP_DROP => {
                mirrors.remove(&frame.doc);
                reply(ipc::OP_DROPPED, Vec::new())
            }
            op => {
                return Err(io::Error::new(io::ErrorKind::InvalidData, format!("unknown ipc op {op}")));
            }
        };
        ipc::write_frame(output, &out)?;
        output.flush()?;
    }
    Ok(())
}

/// APPLIED's payload: flags, structs, then the job's own time in microseconds (D-093.1).
fn applied(flags: u8, structs: u64, own: Duration) -> Vec<u8> {
    let mut out = Vec::with_capacity(17);
    out.push(flags);
    out.extend_from_slice(&structs.to_le_bytes());
    let us = u64::try_from(own.as_micros()).unwrap_or(u64::MAX);
    out.extend_from_slice(&us.to_le_bytes());
    out
}

/// A mirror built from main's state (plan §2.5: the same bytes, UTF-16 offsets as main).
fn load(state: &[u8]) -> Option<(Doc, u64)> {
    let update = Update::decode_v1(state).ok()?;
    let doc = Doc::with_options(Options { offset_kind: OffsetKind::Utf16, ..Options::default() });
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(update).ok()?;
        txn.clear_pending();
        // The commit (cleanup merges) runs here, at drop.
    }
    let structs = doc.transact().total_blocks();
    Some((doc, structs))
}

/// Applies one update; `phase` runs after decoding, just before `apply_update`.
fn apply(doc: &Doc, update: &[u8], phase: impl FnOnce() -> io::Result<()>) -> io::Result<(u8, u64)> {
    let Ok(update) = Update::decode_v1(update) else {
        return Ok((FLAG_ERROR, doc.transact().total_blocks()));
    };
    phase()?;
    let mut txn = doc.transact_mut();
    let mut flags = 0;
    if txn.apply_update(update).is_err() {
        flags |= FLAG_ERROR;
    }
    let store = ReadTxn::store(&txn);
    if store.pending_update().is_some() || store.pending_ds().is_some() {
        flags |= FLAG_PENDING;
    }
    txn.clear_pending();
    // The commit (cleanup merges, the costly part of some frames) runs at drop, inside the deadline.
    drop(txn);
    Ok((flags, doc.transact().total_blocks()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // EST-1: the apply-delay hook exists only in debug builds; release builds ignore the variable.
    #[test]
    fn the_apply_delay_hook_is_debug_only() {
        let get = |v: &'static str| move |k: &str| (k == TEST_APPLY_DELAY_ENV).then(|| v.to_string());
        let want = |d: Option<(Duration, usize)>| if cfg!(debug_assertions) { d } else { None };
        assert_eq!(test_apply_delay(get("2000")), want(Some((Duration::from_millis(2000), 0))));
        assert_eq!(test_apply_delay(get(" 2000:100000 ")), want(Some((Duration::from_millis(2000), 100_000))));
        assert_eq!(test_apply_delay(get("0")), None);
        assert_eq!(test_apply_delay(get("x")), None);
        assert_eq!(test_apply_delay(|_| None), None);
        // The gate is a cfg in the source, not a runtime check.
        let src = include_str!("worker.rs");
        let body = &src[src.find("fn test_apply_delay(").unwrap()..src.find("/// Serve frames").unwrap()];
        assert!(body.contains("#[cfg(debug_assertions)]") && body.contains("#[cfg(not(debug_assertions))]"));
    }
}
