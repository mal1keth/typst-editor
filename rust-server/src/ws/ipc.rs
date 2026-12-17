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

/// The bytes of `op`, `job` and `doc`: the least a frame's `len` can be.
const HEADER: usize = 1 + 8 + 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub op: u8,
    pub job: u64,
    pub doc: u64,
    pub payload: Vec<u8>,
}

/// Read one frame; `Ok(None)` at a clean end of stream.
pub fn read_frame(r: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut len = [0u8; 4];
    // A clean end of stream is one before the first byte of a frame.
    let mut got = 0;
    while got < len.len() {
        match r.read(&mut len[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    let len = u32::from_le_bytes(len) as usize;
    if len < HEADER {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("ipc frame too short: {len} bytes")));
    }
    let mut head = [0u8; HEADER];
    r.read_exact(&mut head)?;
    let mut payload = vec![0u8; len - HEADER];
    r.read_exact(&mut payload)?;
    let word = |at: usize| u64::from_le_bytes(head[at..at + 8].try_into().unwrap_or([0; 8]));
    Ok(Some(Frame { op: head[0], job: word(1), doc: word(9), payload }))
}

/// Write one frame.
pub fn write_frame(w: &mut impl Write, frame: &Frame) -> io::Result<()> {
    let len = u32::try_from(HEADER + frame.payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "ipc frame over 4 GiB"))?;
    let mut head = [0u8; 4 + HEADER];
    head[..4].copy_from_slice(&len.to_le_bytes());
    head[4] = frame.op;
    head[5..13].copy_from_slice(&frame.job.to_le_bytes());
    head[13..21].copy_from_slice(&frame.doc.to_le_bytes());
    w.write_all(&head)?;
    w.write_all(&frame.payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let a = Frame { op: OP_APPLY, job: 7, doc: u64::MAX, payload: vec![1, 2, 3] };
        let b = Frame { op: OP_DROPPED, job: 8, doc: 0, payload: vec![] };
        let mut buf = Vec::new();
        write_frame(&mut buf, &a).unwrap();
        write_frame(&mut buf, &b).unwrap();
        assert_eq!(&buf[..4], &20u32.to_le_bytes());
        let mut r = buf.as_slice();
        assert_eq!(read_frame(&mut r).unwrap(), Some(a));
        assert_eq!(read_frame(&mut r).unwrap(), Some(b));
        assert_eq!(read_frame(&mut r).unwrap(), None);
    }

    #[test]
    fn truncated_and_short_frames_are_errors() {
        let mut buf = Vec::new();
        write_frame(&mut buf, &Frame { op: OP_LOAD, job: 1, doc: 2, payload: vec![9; 10] }).unwrap();
        let mut cut = &buf[..buf.len() - 1];
        assert_eq!(read_frame(&mut cut).unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        let mut half_len = &buf[..2];
        assert_eq!(read_frame(&mut half_len).unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        let mut short = &[3u8, 0, 0, 0, 1, 2, 3][..];
        assert_eq!(read_frame(&mut short).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }
}
