//! `typst-editor-server --collab-worker`: an apply process (plan §2.5). Implemented by WS-04.
//!
//! Translated from Phase C's apply-worker.ts (`handle`, `apply`): the worker holds one mirror per
//! document and answers one frame at a time, in order. Validation and the cost estimate run on
//! the actor (D-048), so APPLY only applies; LOAD and APPLY clear pending structs, as the server
//! does on the real document, and APPLY reports whether there were any (AW:98-104, :120-126).
//!
//! Replies: LOAD → LOADED(u64 structs), or APPLIED with the error bit if the state does not
//! decode or apply; APPLY → PHASE just before `apply_update`, then APPLIED(u8 flags, u64
//! structs), or DROPPED if this process holds no mirror of the document; DROP → DROPPED.

use std::collections::HashMap;
use std::io::{self, BufReader, BufWriter, Write};

use yrs::inspect::Inspect;
use yrs::updates::decoder::Decode;
use yrs::{Doc, OffsetKind, Options, ReadTxn, Transact, Update};

use super::ipc::{self, Frame};

/// APPLIED flag: the update left pending structs or deletions (cleared).
pub const FLAG_PENDING: u8 = 1;
/// APPLIED flag: the update did not decode or apply.
pub const FLAG_ERROR: u8 = 2;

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
                    None => reply(ipc::OP_APPLIED, applied(FLAG_ERROR, 0)),
                }
            }
            ipc::OP_APPLY => match mirrors.get(&frame.doc) {
                None => reply(ipc::OP_DROPPED, Vec::new()),
                Some(doc) => {
                    let (flags, structs) = apply(doc, &frame.payload, || {
                        ipc::write_frame(output, &reply(ipc::OP_PHASE, Vec::new()))?;
                        output.flush()
                    })?;
                    reply(ipc::OP_APPLIED, applied(flags, structs))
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

fn applied(flags: u8, structs: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(9);
    out.push(flags);
    out.extend_from_slice(&structs.to_le_bytes());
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
