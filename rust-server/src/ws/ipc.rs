//! Frames between the server and an apply process (plan §2.5):
//! `[u32 LE len][u8 op][u64 LE job][u64 LE doc][payload]`, `len` counting what follows.
//! Implemented by WS-04.

use std::io::{self, Read, Write};

pub const OP_LOAD: u8 = 1;
pub const OP_APPLY: u8 = 2;
pub const OP_DROP: u8 = 3;
pub const OP_LOADED: u8 = 0x81;
pub const OP_PHASE: u8 = 0x82;
pub const OP_APPLIED: u8 = 0x83;
pub const OP_DROPPED: u8 = 0x84;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub op: u8,
    pub job: u64,
    pub doc: u64,
    pub payload: Vec<u8>,
}

/// Read one frame; `Ok(None)` at a clean end of stream.
pub fn read_frame(_r: &mut impl Read) -> io::Result<Option<Frame>> {
    Ok(None)
}

/// Write one frame.
pub fn write_frame(_w: &mut impl Write, _frame: &Frame) -> io::Result<()> {
    Ok(())
}
