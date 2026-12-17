//! v1 update scanner, state vectors, the reducer and KnownDeletes (plan §3.1). Implemented by WS-03.

use std::collections::HashMap;

/// What a whole-frame scan of a v1 update found.
#[derive(Debug, Clone, Default)]
pub struct Scanned {
    pub structs: Vec<StructHead>,
    pub ds: Vec<(u64, u32, u32)>,
}

/// One struct of a scanned frame: its place in the clock space, its origins, whether it is
/// deleted content and its UTF-8 length.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StructHead {
    pub client: u64,
    pub clock: u32,
    pub len: u32,
    pub origin: Option<(u64, u32)>,
    pub right_origin: Option<(u64, u32)>,
    pub deleted: bool,
    pub utf8_len: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanError {
    /// 1008 "Update could not be read".
    Malformed,
    /// 1008 "Update changes something other than the file's text".
    NonText,
}

/// Scan a whole v1 update (§3.1).
pub fn scan_update_v1(_frame: &[u8]) -> Result<Scanned, ScanError> {
    Ok(Scanned::default())
}

/// Decode a lib0 state vector (C4): count, then pairs, last wins, trailing bytes ignored.
pub fn decode_state_vector(_bytes: &[u8]) -> Option<HashMap<u64, u32>> {
    None
}

/// Delete ranges the document already holds, clamped to its state vector.
#[derive(Debug, Clone, Default)]
pub struct KnownDeletes {}

impl KnownDeletes {
    /// Record accepted ranges `(client, clock, len)`, clamped to the post-apply state vector.
    pub fn add_clamped(&mut self, _ranges: &[(u64, u32, u32)], _sv: &HashMap<u64, u32>) {}
}

/// A frame reduced to what the server lacks (PROPOSED D-049).
#[derive(Debug, Clone, Default)]
pub struct Reduced {
    pub update: Vec<u8>,
    pub new_struct_clients: Vec<u64>,
    pub new_structs: u32,
    pub new_ds: Vec<(u64, u32, u32)>,
    pub empty: bool,
    /// Indexes into `Scanned::structs` of the structs the reduced update keeps.
    pub kept: Vec<usize>,
}

/// Reduce a scanned frame against the server's state vector and known deletes.
pub fn reduce(_scanned: &Scanned, frame: &[u8], _sv: &HashMap<u64, u32>, _known: &KnownDeletes) -> Reduced {
    Reduced { update: frame.to_vec(), new_struct_clients: Vec::new(), new_structs: 0, new_ds: Vec::new(), empty: false, kept: Vec::new() }
}
