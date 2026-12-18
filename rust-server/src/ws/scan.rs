//! v1 update scanner, state vectors, the reducer and KnownDeletes (plan §3.1). Implemented by WS-03.
//!
//! `scan_update_v1` translates Phase C's `scanUpdate` (apply-cost.ts:34-107) and the structural
//! and content rules of `checkUpdate` (validate-update.ts:39-49, :66-72, :91-99), in Phase C's
//! order: the byte walk's refusals first, as they occur; then clocks past 2³¹ and the delete set
//! (Malformed); then parents other than the "content" root (NonText). The client cap and
//! ownership are WS-09's, on the reduced update.

use std::collections::{BTreeMap, HashMap};

/// No struct or delete range may end past this clock (VU:26).
pub const MAX_CLOCK: u64 = 1 << 31;
/// The name of the document's text root.
pub const TEXT_KEY: &str = "content";
/// lib0 reads integers as JavaScript numbers: nothing past 2⁵³ − 1 is exact.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// What a whole-frame scan of a v1 update found.
#[derive(Debug, Clone, Default)]
pub struct Scanned {
    pub structs: Vec<StructHead>,
    pub ds: Vec<(u64, u32, u32)>,
    /// Each struct's byte span in the frame, and the sections: what `reduce` needs (D-117.3:
    /// built once, by the scan).
    spans: Vec<(usize, usize)>,
    sections: Vec<Section>,
}

impl Scanned {
    /// The heap the four vectors hold (capacity x element size): what the metered walk reports (D-215).
    pub fn heap_bytes(&self) -> u64 {
        use std::mem::size_of;
        (self.structs.capacity() * size_of::<StructHead>()
            + self.ds.capacity() * size_of::<(u64, u32, u32)>()
            + self.spans.capacity() * size_of::<(usize, usize)>()
            + self.sections.capacity() * size_of::<Section>()) as u64
    }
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
    /// 1008 "Update exceeds a structural limit" (D-205.2): a numeric cap or structural rule, not unreadable bytes.
    Limit,
    /// 1008 "Update changes something other than the file's text".
    NonText,
    /// The scan held more structs or delete ranges than its caps (D-108.3): refused as too costly.
    TooLarge,
}

use ScanError::{Limit, Malformed, NonText};

/// lib0's `readVarUint`, with JavaScript number arithmetic: `None` past the end of the input or
/// when a continued value passes 2⁵³ − 1. The result may be inexact (or NaN) on its last byte.
fn read_var_js(b: &[u8], pos: &mut usize) -> Option<f64> {
    let (mut num, mut mult) = (0.0f64, 1.0f64);
    loop {
        let r = *b.get(*pos)?;
        *pos += 1;
        num += f64::from(r & 0x7f) * mult;
        mult *= 128.0;
        if r < 0x80 {
            return Some(num);
        }
        if num > MAX_SAFE {
            return None;
        }
    }
}

struct Reader<'a> { b: &'a [u8], pos: usize }

impl<'a> Reader<'a> {
    /// A varuint that yrs can read too: at most 2⁵³ − 1, else Malformed.
    fn uint(&mut self) -> Result<u64, ScanError> {
        match read_var_js(self.b, &mut self.pos) {
            Some(n) if n <= MAX_SAFE => Ok(n as u64),
            _ => Err(Malformed),
        }
    }

    fn u32(&mut self) -> Result<u32, ScanError> { u32::try_from(self.uint()?).map_err(|_| Limit) }

    fn byte(&mut self) -> Result<u8, ScanError> {
        self.pos += 1;
        self.b.get(self.pos - 1).copied().ok_or(Malformed)
    }

    /// A length-prefixed byte string.
    fn string(&mut self) -> Result<&'a [u8], ScanError> {
        let n = usize::try_from(self.uint()?).ok().filter(|n| *n <= self.b.len() - self.pos).ok_or(Malformed)?;
        self.pos += n;
        Ok(&self.b[self.pos - n..self.pos])
    }
}

/// One struct section of the frame: `count` structs from `first` in `Walk::structs`.
#[derive(Debug, Clone)]
struct Section { client: u64, first: usize, count: usize }

#[cfg(test)]
thread_local! {
    /// Test hooks: walks run, and the most structs / ranges any walk held.
    static WALKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PEAK_STRUCTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PEAK_RANGES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Push `item`, reporting any capacity growth (in bytes) to `meter` (D-215).
fn push_metered<T>(v: &mut Vec<T>, item: T, meter: &mut dyn FnMut(u64)) {
    let old = v.capacity();
    v.push(item);
    let new = v.capacity();
    if new != old {
        meter(((new - old) * std::mem::size_of::<T>()) as u64);
    }
}

fn walk(frame: &[u8], max_structs: usize, max_ranges: usize, meter: &mut dyn FnMut(u64)) -> Result<Scanned, ScanError> {
    #[cfg(test)]
    WALKS.with(|c| c.set(c.get() + 1));
    let mut r = Reader { b: frame, pos: 0 };
    let (mut structs, mut spans, mut sections) = (Vec::new(), Vec::new(), Vec::new());
    let (mut over_clock, mut foreign_parent) = (false, false);
    let n_sections = r.uint()?;
    for _ in 0..n_sections {
        let (n, client, mut clock) = (r.uint()?, r.uint()?, r.uint()?);
        let first = structs.len();
        for _ in 0..n {
            let start = r.pos;
            let info = r.byte()?;
            let rf = info & 0b1_1111;
            if rf == 0 || rf == 10 { return Err(Limit) } // GC, Skip
            if rf > 10 { return Err(Malformed) } // unknown
            // An origin's clock past u32 is unreadable to yrs (Yjs would hold the item back).
            let origin = if info & 0b1000_0000 != 0 { Some((r.uint()?, r.u32()?)) } else { None };
            let right_origin = if info & 0b0100_0000 != 0 { Some((r.uint()?, r.u32()?)) } else { None };
            // M1: no struct ends at a clock of 2³¹ or more, so such an origin can never
            // integrate (Node v2 holds it pending, then 1008); refused as a clock past 2³¹.
            over_clock |= [origin, right_origin].iter().flatten().any(|o| u64::from(o.1) >= MAX_CLOCK);
            if origin.is_none() && right_origin.is_none() {
                if r.uint()? == 1 {
                    let key = r.string()?;
                    std::str::from_utf8(key).map_err(|_| Malformed)?;
                    foreign_parent |= key != TEXT_KEY.as_bytes();
                } else {
                    r.uint()?; // parent ID
                    r.uint()?;
                    foreign_parent = true;
                }
                if info & 0b0010_0000 != 0 { return Err(NonText) } // parentSub (map entry)
            }
            let (len, deleted, utf8_len) = match rf {
                1 => match r.uint()? {
                    0 => return Err(Malformed),
                    n => (n, true, 0),
                },
                4 => {
                    let s = r.string()?;
                    let s = std::str::from_utf8(s).map_err(|_| Malformed)?;
                    if s.is_empty() { return Err(Malformed) }
                    (s.encode_utf16().count() as u64, false, s.len() as u64)
                }
                _ => return Err(NonText),
            };
            let end = clock.saturating_add(len);
            if end > MAX_CLOCK {
                over_clock = true;
            } else {
                let (clock, len, utf8_len) = (clock as u32, len as u32, u32::try_from(utf8_len).unwrap_or(u32::MAX));
                push_metered(&mut structs, StructHead { client, clock, len, origin, right_origin, deleted, utf8_len }, meter);
                push_metered(&mut spans, (start, r.pos), meter);
                #[cfg(test)]
                PEAK_STRUCTS.with(|c| c.set(c.get().max(structs.len())));
                if structs.len() > max_structs { return Err(ScanError::TooLarge) }
            }
            clock = end;
        }
        if structs.len() > first {
            push_metered(&mut sections, Section { client, first, count: structs.len() - first }, meter);
        }
    }
    // The delete set: per client (sections of one client together), ranges strictly
    // increasing, none empty, none ending past 2³¹ (deleteSetOk).
    let mut ds = Vec::new();
    let mut ends: HashMap<u64, u64> = HashMap::new();
    let mut ds_ok = true;
    let n_ds = r.uint()?;
    for _ in 0..n_ds {
        let (client, n) = (r.uint()?, r.uint()?);
        for _ in 0..n {
            let (clock, len) = (r.uint()?, r.uint()?);
            if len == 0 { return Err(Malformed) }
            let old_cap = ends.capacity();
            ends.entry(client).or_insert(0);
            let new_cap = ends.capacity();
            if new_cap != old_cap {
                meter(((new_cap - old_cap) * (std::mem::size_of::<(u64, u64)>() + 1)) as u64);
            }
            let end = ends.entry(client).or_insert(0);
            let next = clock + len;
            if clock < *end || next > MAX_CLOCK {
                ds_ok = false;
            } else {
                push_metered(&mut ds, (client, clock as u32, len as u32), meter);
                #[cfg(test)]
                PEAK_RANGES.with(|c| c.set(c.get().max(ds.len())));
                if ds.len() > max_ranges { return Err(ScanError::TooLarge) }
            }
            *end = next;
        }
    }
    match (over_clock || !ds_ok, foreign_parent) {
        (true, _) => return Err(Limit),
        (false, true) => return Err(NonText),
        _ => {}
    }
    Ok(Scanned { structs, ds, spans, sections })
}

/// Scan a whole v1 update (§3.1).
pub fn scan_update_v1(frame: &[u8]) -> Result<Scanned, ScanError> {
    walk(frame, usize::MAX, usize::MAX, &mut |_| {})
}

/// [scan_update_v1], stopping with `TooLarge` the moment it holds more than `max_structs` structs
/// or `max_ranges` delete ranges (D-108.3). Under the caps the result is the same.
pub fn scan_update_v1_capped(frame: &[u8], max_structs: usize, max_ranges: usize) -> Result<Scanned, ScanError> {
    walk(frame, max_structs, max_ranges, &mut |_| {})
}

/// [scan_update_v1_capped], reporting every growth of the walk's own vectors (bytes) to `meter` (D-215).
pub fn scan_update_v1_metered(
    frame: &[u8],
    max_structs: usize,
    max_ranges: usize,
    meter: &mut dyn FnMut(u64),
) -> Result<Scanned, ScanError> {
    walk(frame, max_structs, max_ranges, meter)
}

/// Decode a lib0 state vector (C4): count, then pairs, last wins, trailing bytes ignored.
///
/// Values lib0 reads but a `u64`/`u32` cannot hold are saturated: a clock past `u32::MAX` (or a
/// client past 2⁵³) is never a server's, so the comparison with the server's vector keeps
/// lib0's result.
pub fn decode_state_vector(bytes: &[u8]) -> Option<HashMap<u64, u32>> {
    let mut pos = 0;
    let n = read_var_js(bytes, &mut pos)?;
    let mut sv = HashMap::new();
    let mut i = 0.0;
    while i < n {
        let client = read_var_js(bytes, &mut pos)?;
        let clock = read_var_js(bytes, &mut pos)?;
        let client = if client <= MAX_SAFE { client as u64 } else { u64::MAX };
        let clock = if clock <= f64::from(u32::MAX) { clock as u32 } else { u32::MAX };
        sv.insert(client, clock);
        i += 1.0;
    }
    Some(sv)
}

/// Delete ranges the document already holds, clamped to its state vector.
#[derive(Debug, Clone, Default)]
pub struct KnownDeletes {
    /// Per client, disjoint and non-adjacent intervals `start → end`.
    clients: HashMap<u64, BTreeMap<u32, u32>>,
}

impl KnownDeletes {
    /// Record accepted ranges `(client, clock, len)`, clamped to the post-apply state vector.
    pub fn add_clamped(&mut self, ranges: &[(u64, u32, u32)], sv: &HashMap<u64, u32>) {
        for &(client, clock, len) in ranges {
            let end = (u64::from(clock) + u64::from(len)).min(u64::from(sv.get(&client).copied().unwrap_or(0)));
            if end <= u64::from(clock) { continue }
            let set = self.clients.entry(client).or_default();
            let (mut start, mut end) = (clock, end as u32);
            // Merge every interval that overlaps or touches [start, end).
            while let Some((&s, &e)) = set.range(..=end).next_back() {
                if e < start { break }
                set.remove(&s);
                start = start.min(s);
                end = end.max(e);
            }
            set.insert(start, end);
        }
    }

    /// The parts of `[clock, clock + len)` of `client` not known to be deleted, in order.
    fn subtract(&self, client: u64, clock: u32, len: u32, out: &mut Vec<(u64, u32, u32)>) {
        let end = clock + len;
        let Some(set) = self.clients.get(&client) else {
            out.push((client, clock, len));
            return;
        };
        // The interval that starts at or before `clock` may cover its start.
        let mut at = set.range(..=clock).next_back().map_or(clock, |(_, &e)| e.max(clock));
        for (&s, &e) in set.range(clock..end) {
            if s > at { out.push((client, at, s - at)) }
            at = at.max(e);
        }
        if at < end { out.push((client, at, end - at)) }
    }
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

fn write_var(out: &mut Vec<u8>, mut v: u64) {
    while v > 127 {
        out.push(0x80 | (v & 0x7f) as u8);
        v >>= 7;
    }
    out.push(v as u8);
}

/// Reduce a scanned frame against the server's state vector and known deletes.
///
/// A struct is kept whole when it ends past the server's clock for its client (a straddler is
/// sliced by yrs, as Yjs does, AC:259-267); its bytes are copied. Delete ranges lose the parts
/// the server is known to have deleted. `frame` must be the bytes `scanned` came from.
pub fn reduce(scanned: &Scanned, frame: &[u8], sv: &HashMap<u64, u32>, known: &KnownDeletes) -> Reduced {
    debug_assert!(scanned.spans.len() == scanned.structs.len(), "reduce: not a scanned frame");
    let w = scanned;
    let (mut kept, mut clients, mut body, mut n_sections) = (Vec::new(), Vec::<u64>::new(), Vec::new(), 0u64);
    for sec in &w.sections {
        let have = u64::from(sv.get(&sec.client).copied().unwrap_or(0));
        // Ends increase within a section, so the kept structs are a suffix of it.
        let to = sec.first + sec.count;
        let ends_past = |i: &usize| u64::from(w.structs[*i].clock) + u64::from(w.structs[*i].len) > have;
        let from = (sec.first..to).find(ends_past).unwrap_or(to);
        if from == to { continue }
        n_sections += 1;
        for v in [(to - from) as u64, sec.client, u64::from(w.structs[from].clock)] {
            write_var(&mut body, v);
        }
        body.extend_from_slice(&frame[w.spans[from].0..w.spans[to - 1].1]);
        kept.extend(from..to);
        if !clients.contains(&sec.client) { clients.push(sec.client) }
    }
    let mut new_ds = Vec::new();
    scanned.ds.iter().for_each(|&(client, clock, len)| known.subtract(client, clock, len, &mut new_ds));
    let mut update = Vec::with_capacity(body.len() + 8 + new_ds.len() * 4);
    write_var(&mut update, n_sections);
    update.extend_from_slice(&body);
    // The delete set, grouped by client in order of first appearance.
    let mut groups: Vec<(u64, Vec<(u32, u32)>)> = Vec::new();
    let mut at: HashMap<u64, usize> = HashMap::new();
    for &(c, clock, len) in &new_ds {
        let i = *at.entry(c).or_insert_with(|| (groups.push((c, Vec::new())), groups.len() - 1).1);
        groups[i].1.push((clock, len));
    }
    write_var(&mut update, groups.len() as u64);
    for (c, ranges) in &groups {
        write_var(&mut update, *c); write_var(&mut update, ranges.len() as u64);
        for &(clock, len) in ranges {
            write_var(&mut update, u64::from(clock)); write_var(&mut update, u64::from(len));
        }
    }
    let empty = kept.is_empty() && new_ds.is_empty();
    Reduced { update, new_struct_clients: clients, new_structs: kept.len() as u32, new_ds, empty, kept }
}

/// Phase C's update builders (scripts/measure-apply-cost.ts) over yrs, for scan, cost and
/// validation tests. `server_doc` is a yrs document of client 1,000,000.
#[cfg(test)]
pub(crate) mod v1w {
    use yrs::{ClientID, Doc, OffsetKind, Options, Text, Transact};

    /// The server's own client ID in these docs (the "disk" insert).
    pub const SERVER_CLIENT: u64 = 1_000_000;
    const S: u64 = SERVER_CLIENT;
    pub type Id = (u64, u64);

    /// A minimal V1 encoder: lib0's varuint and string layout (MS:19-56).
    #[derive(Default)]
    pub struct Bytes(pub Vec<u8>);

    impl Bytes {
        pub fn u8(&mut self, v: u8) { self.0.push(v) }
        pub fn uint(&mut self, v: u64) { super::write_var(&mut self.0, v) }
        pub fn str(&mut self, s: &str) { (self.uint(s.len() as u64), self.raw(s.as_bytes())).1 }
        pub fn raw(&mut self, b: &[u8]) { self.0.extend_from_slice(b) }
    }

    /// One struct section: client, first clock, struct count and its writer.
    pub type Section<'a> = (u64, u64, u64, &'a dyn Fn(&mut Bytes));

    /// A V1 update from struct sections and delete ranges (MS:71-94).
    pub fn v1(sections: &[Section<'_>], ds: &[(u64, &[(u64, u64)])]) -> Vec<u8> {
        let mut b = Bytes::default();
        b.uint(sections.len() as u64);
        for (client, clock, n, write) in sections {
            b.uint(*n); b.uint(*client); b.uint(*clock); write(&mut b);
        }
        b.uint(ds.len() as u64);
        for (client, ranges) in ds {
            b.uint(*client); b.uint(ranges.len() as u64);
            ranges.iter().for_each(|&(clock, len)| (b.uint(clock), b.uint(len)).1);
        }
        b.0
    }

    fn item_head(b: &mut Bytes, rf: u8, origin: Option<Id>, right: Option<Id>) {
        b.u8(rf | if origin.is_some() { 128 } else { 0 } | if right.is_some() { 64 } else { 0 });
        origin.into_iter().chain(right).for_each(|(c, k)| (b.uint(c), b.uint(k)).1);
        if origin.is_none() && right.is_none() {
            b.uint(1); b.str(super::TEXT_KEY);
        }
    }

    /// A ContentString item in the text root.
    pub fn str_item(b: &mut Bytes, origin: Option<Id>, right: Option<Id>, s: &str) {
        item_head(b, 4, origin, right); b.str(s);
    }

    /// A ContentDeleted item in the text root.
    pub fn del_item(b: &mut Bytes, origin: Option<Id>, right: Option<Id>, len: u64) {
        item_head(b, 1, origin, right); b.uint(len);
    }

    pub fn ydoc(client: u64) -> Doc {
        let mut o = Options::with_client_id(ClientID::new(client));
        o.offset_kind = OffsetKind::Utf16;
        Doc::with_options(o)
    }

    /// A server doc loaded from "disk": one insert by the server's client.
    pub fn server_doc(text: &str) -> Doc {
        let doc = ydoc(SERVER_CLIENT);
        let t = doc.get_or_insert_text(super::TEXT_KEY);
        if !text.is_empty() { t.insert(&mut doc.transact_mut(), 0, text) }
        doc
    }

    pub struct Built {
        pub base: Doc,
        pub prelude: Vec<Vec<u8>>,
        pub updates: Vec<Vec<u8>>,
    }

    /// N one-char items under `client`, all after origin `o` (siblings, MS:256-259).
    pub fn siblings(client: u64, n: u64, o: Id, right: Option<Id>, clock: u64) -> Vec<u8> {
        let w = |b: &mut Bytes| (0..n).for_each(|_| str_item(b, Some(o), right, "a"));
        v1(&[(client, clock, n, &w)], &[])
    }

    pub fn two_frame(n: u64) -> Built {
        Built { base: server_doc("x"), prelude: vec![siblings(1, n, (S, 0), None, 0)], updates: vec![siblings(2, n, (S, 0), None, 0)] }
    }

    /// Pairs of one-char items under client 9 sharing a right origin (MS:466-477).
    pub fn merge_pairs(n: u64) -> Built {
        let w = |b: &mut Bytes| {
            for k in 0..n.div_ceil(2) {
                let right = if k % 2 == 0 { Some((S, 5)) } else { None };
                str_item(b, Some(if k == 0 { (S, 4) } else { (9, 2 * k - 1) }), right, "a");
                str_item(b, Some((9, 2 * k)), right, "b");
            }
        };
        Built { base: server_doc("Hello world"), prelude: vec![], updates: vec![v1(&[(9, 0, n, &w)], &[])] }
    }

    /// `m` fresh items splitting the disk item at ascending clocks (MS:574-583).
    pub fn merge_back(m: u64) -> Built {
        let w = |b: &mut Bytes| {
            for j in 0..m {
                let (origin, s) = if j % 2 == 0 { ((S, j), "a") } else { ((9, j - 1), "b") };
                str_item(b, Some(origin), Some((S, j + 1)), s);
            }
        };
        let base = server_doc(&"x".repeat(m as usize + 2));
        Built { base, prelude: vec![], updates: vec![v1(&[(9, 0, m, &w)], &[])] }
    }
}

#[cfg(test)]
mod tests {
    use super::v1w::*;
    use super::*;
    use yrs::updates::decoder::Decode;
    use yrs::{Any, Doc, GetString, Map, MapPrelim, ReadTxn, StateVector, Text, TextPrelim, Transact, Update};

    const S: u64 = SERVER_CLIENT;

    /// Runs `f` on a value and returns it.
    trait Tap: Sized {
        fn tap(mut self, f: impl FnOnce(&mut Self)) -> Self { (f(&mut self), self).1 }
    }
    impl<T> Tap for T {}
    fn ok(u: &[u8]) -> Scanned { scan_update_v1(u).unwrap_or_else(|e| panic!("{e:?} for {u:?}")) }
    fn state(d: &Doc) -> Vec<u8> { d.transact().encode_state_as_update_v1(&StateVector::default()) }
    fn diff(d: &Doc, sv: &StateVector) -> Vec<u8> { d.transact().encode_state_as_update_v1(sv) }
    fn apply(d: &Doc, u: &[u8]) { d.transact_mut().apply_update(Update::decode_v1(u).unwrap()).unwrap() }
    fn sv_of(d: &Doc) -> HashMap<u64, u32> { d.transact().state_vector().iter().map(|(c, k)| (c.get(), *k)).collect() }
    /// Runs `f` on doc's text in one transaction and returns what it encoded.
    fn edit(d: &Doc, f: impl FnOnce(&yrs::TextRef, &mut yrs::TransactionMut)) -> Vec<u8> {
        let t = d.get_or_insert_text(TEXT_KEY);
        let mut txn = d.transact_mut();
        f(&t, &mut txn);
        txn.encode_update_v1()
    }
    /// One raw section of one struct by client 7 at clock 0 (apply-cost.test.ts oneStruct).
    fn one_struct(write: impl Fn(&mut Bytes), ds: &[u8]) -> Vec<u8> {
        let mut b = Bytes(vec![1, 1, 7, 0]);
        write(&mut b); b.raw(ds);
        b.0
    }
    /// validate-update.test.ts `update`: sections of root items ("str"/"del") and GC/Skip.
    enum St<'a> { Gc(u64), Skip(u64), Del(u64), Str(&'a str) }
    fn upd(sections: &[(u64, u64, &[St])], ds: &[(u64, &[(u64, u64)])]) -> Vec<u8> {
        let mut b = Bytes::default();
        b.uint(sections.len() as u64);
        for (client, clock, structs) in sections {
            b.uint(structs.len() as u64); b.uint(*client); b.uint(*clock);
            for s in *structs {
                match s {
                    St::Gc(n) => (b.u8(0), b.uint(*n)).1,
                    St::Skip(n) => (b.u8(10), b.uint(*n)).1,
                    St::Del(n) => del_item(&mut b, None, None, *n),
                    St::Str(x) => str_item(&mut b, None, None, x),
                }
            }
        }
        let tail = v1(&[], ds);
        b.raw(&tail[1..]);
        b.0
    }
    const M: Result<(), ScanError> = Err(Malformed);
    const L: Result<(), ScanError> = Err(Limit);
    const N: Result<(), ScanError> = Err(NonText);
    fn res(u: &[u8]) -> Result<(), ScanError> { scan_update_v1(u).map(|_| ()) }

    // D-108.3 / D-117.3.
    /// One section of `n` deleted items (4 bytes each), then `r` delete ranges of one client.
    fn big_frame(n: u64, r: u64) -> Vec<u8> {
        let mut b = Bytes::default();
        b.uint(u64::from(n > 0));
        if n > 0 {
            for v in [n, 7, 0] { b.uint(v) }
            for _ in 0..n { b.u8(0x81); for v in [9, 0, 1] { b.uint(v) } }
        }
        b.uint(u64::from(r > 0));
        if r > 0 {
            for v in [8, r] { b.uint(v) }
            for i in 0..r { for v in [2 * i, 1] { b.uint(v) } }
        }
        b.0
    }
    fn peaks() -> (usize, usize) {
        (PEAK_STRUCTS.with(|c| c.replace(0)), PEAK_RANGES.with(|c| c.replace(0)))
    }

    #[test]
    fn too_many_structs_stops_the_scan_at_cap_plus_one() {
        peaks();
        assert_eq!(scan_update_v1_capped(&big_frame(101, 0), 100, 100).unwrap_err(), ScanError::TooLarge);
        assert_eq!(peaks(), (101, 0));
    }

    #[test]
    fn too_many_ranges_stops_the_scan_at_cap_plus_one() {
        peaks();
        assert_eq!(scan_update_v1_capped(&big_frame(0, 51), 100, 50).unwrap_err(), ScanError::TooLarge);
        assert_eq!(peaks(), (0, 51));
    }

    #[test]
    fn a_frame_just_under_the_caps_scans_as_before() {
        let f = big_frame(100, 50);
        let capped = scan_update_v1_capped(&f, 100, 50).unwrap();
        let plain = scan_update_v1(&f).unwrap();
        assert_eq!((capped.structs.len(), capped.ds.len()), (100, 50));
        assert_eq!((capped.structs, capped.ds), (plain.structs, plain.ds));
    }

    #[test]
    fn the_meter_sums_to_the_held_heap() {
        for (n, r) in [(0, 0), (1, 0), (37, 0), (101, 0)] {
            let f = big_frame(n, r);
            let mut sum = 0;
            let s = scan_update_v1_metered(&f, usize::MAX, usize::MAX, &mut |b| sum += b).unwrap();
            assert_eq!(sum, s.heap_bytes(), "{n} structs, no delete set");
        }
        let f = big_frame(10, 20);
        let mut sum = 0;
        let s = scan_update_v1_metered(&f, usize::MAX, usize::MAX, &mut |b| sum += b).unwrap();
        assert!(sum >= s.heap_bytes(), "the delete set's map counts too: {sum} < {}", s.heap_bytes());
    }

    #[test]
    fn the_metered_scan_still_stops_at_cap_plus_one() {
        assert_eq!(scan_update_v1_metered(&big_frame(101, 0), 100, 100, &mut |_| {}).unwrap_err(), ScanError::TooLarge);
        assert_eq!(scan_update_v1_metered(&big_frame(0, 51), 100, 50, &mut |_| {}).unwrap_err(), ScanError::TooLarge);
    }

    #[test]
    fn scan_and_reduce_walk_the_frame_once() {
        let f = big_frame(10, 3);
        WALKS.with(|c| c.set(0));
        let s = scan_update_v1(&f).unwrap();
        let r = reduce(&s, &f, &HashMap::new(), &KnownDeletes::default());
        assert_eq!(r.new_structs, 10);
        assert_eq!(WALKS.with(|c| c.get()), 1);
    }

    #[test]
    fn counts_structs_and_delete_ranges() {
        let w5 = |b: &mut Bytes| (str_item(b, None, None, "ab"), str_item(b, Some((5, 1)), None, "c"), del_item(b, Some((5, 2)), Some((S, 0)), 4)).0;
        let w6 = |b: &mut Bytes| (str_item(b, Some((5, 0)), Some((5, 1)), "é😀"), str_item(b, Some((6, 11)), None, "z")).0;
        let u = v1(&[(5, 0, 3, &w5), (6, 10, 2, &w6)], &[(5, &[(0, 1), (3, 2)]), (S, &[(0, 1)])]);
        let s = ok(&u);
        assert_eq!((s.structs.len(), s.ds.len()), (5, 3));
        assert_eq!(s.structs[3], StructHead { client: 6, clock: 10, len: 3, origin: Some((5, 0)), right_origin: Some((5, 1)), deleted: false, utf8_len: 6 });
        assert_eq!((s.structs[2].len, s.structs[2].deleted, s.structs[4].clock), (4, true, 13));
        assert_eq!(s.ds, vec![(5, 0, 1), (5, 3, 2), (S, 0, 1)]);
        assert!(Update::decode_v1(&u).is_ok());
    }

    #[test]
    fn agrees_with_yrs_on_honest_updates() {
        let server = server_doc(&"the of and a to in is you\n".repeat(400));
        let tab = ydoc(21);
        apply(&tab, &state(&server));
        let before = tab.transact().state_vector();
        let mut updates: Vec<Vec<u8>> = (0..300u32).map(|i| edit(&tab, |t, x| t.insert(x, (i * 37) % 9000, "k"))).collect();
        updates.extend([edit(&tab, |t, x| t.remove_range(x, 100, 5000)), diff(&tab, &before), state(&server), state(&tab)]);
        updates.push(edit(&tab, |t, x| { let n = t.len(x); t.remove_range(x, 0, n) }));
        for u in updates {
            let s = ok(&u);
            // Each client's structs start and end where yrs's decode says (it bounds ends only from clock 0).
            let y = Update::decode_v1(&u).unwrap();
            let m = |sv: StateVector| sv.iter().map(|(c, k)| (c.get(), *k)).collect::<HashMap<u64, u32>>();
            let mut starts: HashMap<u64, u32> = HashMap::new();
            for h in s.structs.iter().rev() { starts.insert(h.client, h.clock); }
            let ends = s.structs.iter().filter(|h| starts[&h.client] == 0).map(|h| (h.client, h.clock + h.len)).collect();
            assert_eq!((starts, ends), (m(y.state_vector_lower()), m(y.state_vector())));
        }
    }

    #[test]
    fn refuses_gc_skip_empty_content_and_empty_ranges() {
        assert_eq!(res(&one_struct(|b| (b.u8(0), b.uint(3)).1, &[0])), L);
        assert_eq!(res(&one_struct(|b| (b.u8(10), b.uint(3)).1, &[0])), L);
        assert_eq!(res(&one_struct(|b| del_item(b, Some((S, 0)), None, 0), &[0])), M);
        assert_eq!(res(&one_struct(|b| str_item(b, Some((S, 0)), None, ""), &[0])), M);
        assert_eq!(res(&v1(&[], &[(S, &[(4, 0)])])), M);
        // ws-security.test.ts:45: a GC of client 200; :61 unreadable bytes.
        assert_eq!(res(&[1, 1, 200 & 127 | 128, 1, 5, 0, 10, 0]), L);
        assert_eq!(res(&[255, 255, 255, 255]), M);
    }

    #[test]
    fn refuses_content_other_than_text_and_map_entries() {
        for rf in [2u8, 3, 5, 6, 7, 8, 9] {
            assert_eq!(res(&one_struct(|b| { b.u8(rf | 128); b.uint(S); b.uint(0); b.uint(1); }, &[0])), N, "{rf}");
        }
        let sub = one_struct(|b| { b.u8(4 | 32); b.uint(1); b.str("content"); b.str("k"); b.str("v"); }, &[0]);
        assert_eq!(res(&sub), N);
        // The parentSub bit is not read when an origin is present (as in Yjs).
        assert_eq!(ok(&one_struct(|b| { b.u8(4 | 32 | 128); b.uint(S); b.uint(0); b.str("v"); }, &[0])).structs.len(), 1);
        // A parent given as an ID is read (two varuints), then refused as not the text root
        // (scanUpdate reads it; checkUpdate refuses it).
        assert_eq!(res(&one_struct(|b| { b.u8(4); b.uint(0); b.uint(S); b.uint(3); b.str("v"); }, &[0])), N);
    }

    #[test]
    fn refuses_any_read_past_the_end() {
        let w = |b: &mut Bytes| (str_item(b, None, None, "héllo"), del_item(b, Some((300, 70_004)), Some((S, 1)), 200)).0;
        let u = v1(&[(300, 70_000, 2, &w)], &[(300, &[(1, 2), (200, 3000)])]);
        ok(&u);
        (0..u.len()).for_each(|len| assert_eq!(res(&u[..len]), M, "{len}"));
        let long = one_struct(|b| { b.u8(4 | 128); b.uint(S); b.uint(0); b.uint(50); b.raw(&[0; 3]); }, &[]);
        assert_eq!(res(&long), M);
        assert_eq!(res(&[255; 9]), M);
    }

    #[test]
    fn skip_gc_and_zero_length_structs() {
        assert_eq!(res(&upd(&[(7, 0, &[St::Skip(5)])], &[])), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Del(1), St::Skip(2), St::Del(1)])], &[])), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Gc(1)])], &[])), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Gc(8_388_607)]), (8, 0, &[St::Gc(2)])], &[])), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Gc(0)])], &[])), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Del(1), St::Gc(1)])], &[])), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Str("")])], &[])), M);
        assert_eq!(res(&upd(&[(7, 0, &[St::Del(0)])], &[])), M);
        assert_eq!(res(&upd(&[(7, 0, &[St::Str("ab"), St::Del(0)])], &[])), M);
        assert_eq!(res(&upd(&[(7, 0, &[St::Str("ab"), St::Del(3)])], &[])), Ok(()));
        // A merge with a gap: yrs writes a Skip, as Y.mergeUpdates does.
        let d = ydoc(7);
        let parts: Vec<_> = ["a", "b", "c"].iter().enumerate().map(|(i, c)| edit(&d, |t, x| t.insert(x, i as u32, c))).collect();
        assert_eq!(res(&yrs::merge_updates_v1([&parts[0], &parts[2]]).unwrap()), L);
        assert_eq!(res(&yrs::merge_updates_v1(&parts).unwrap()), Ok(()));
    }

    #[test]
    fn clock_bounds() {
        let at = |clock: u64, len: u64| res(&upd(&[(7, clock, &[St::Del(len)])], &[]));
        assert_eq!(at(MAX_CLOCK - 10, 10), Ok(()));
        assert_eq!(at(MAX_CLOCK - 10, 11), L);
        assert_eq!(at(1 << 40, 1), L);
        assert_eq!(res(&upd(&[(7, 0, &[St::Del(1 << 56), St::Del(1 << 54)])], &[])), M);
        // A yrs-built item moved to end past 2³¹.
        let d = ydoc(7);
        edit(&d, |t, x| t.insert(x, 0, "abc"));
        let bytes = state(&d);
        assert_eq!(bytes[..4], [1, 1, 7, 0]);
        let moved = |clock: u64| res(&[&[1, 1, 7][..], &Bytes::default().tap(|b| b.uint(clock)).0[..], &bytes[4..]].concat());
        assert_eq!(moved(MAX_CLOCK - 2), L);
        assert_eq!(moved(MAX_CLOCK - 3), Ok(()));
    }

    /// M1 (RF-03): an origin or right-origin clock of 2³¹ or more is a clock past 2³¹.
    #[test]
    fn origin_clock_bounds() {
        let with = |origin: Option<(u64, u64)>, right: Option<(u64, u64)>| {
            res(&one_struct(|b| str_item(b, origin, right, "x"), &[0]))
        };
        assert_eq!(with(Some((12345, MAX_CLOCK - 1)), None), Ok(()));
        assert_eq!(with(Some((12345, MAX_CLOCK)), None), L);
        assert_eq!(with(Some((12345, u64::from(u32::MAX))), None), L);
        assert_eq!(with(None, Some((12345, MAX_CLOCK - 1))), Ok(()));
        assert_eq!(with(None, Some((12345, MAX_CLOCK))), L);
        assert_eq!(with(Some((12345, 3)), Some((12345, MAX_CLOCK))), L);
    }

    #[test]
    fn honest_updates_are_accepted() {
        let d = ydoc(9);
        let mut parts = vec![edit(&d, |t, x| t.insert(x, 0, "hello world"))];
        parts.extend([edit(&d, |t, x| t.remove_range(x, 2, 3)), edit(&d, |t, x| t.insert(x, 4, &"pasted text ".repeat(500)))]);
        let before = d.transact().state_vector();
        parts.extend([edit(&d, |t, x| t.remove_range(x, 0, 5)), diff(&d, &before), state(&d)]);
        let empty = ydoc(10);
        edit(&empty, |t, x| t.insert(x, 0, "restored"));
        parts.push(state(&empty));
        // Typing in the middle and deleting its own text (ws-security.test.ts:73).
        let m = ydoc(100);
        edit(&m, |t, x| { t.insert(x, 0, "abc"); t.insert(x, 1, "X"); t.remove_range(x, 0, 1) });
        parts.push(state(&m));
        parts.iter().for_each(|u| drop(ok(u)));
    }

    #[test]
    fn delete_sets() {
        let ds = |r: &[(u64, u64)]| res(&upd(&[], &[(3, r)]));
        assert_eq!(ds(&[(0, 2), (2, 3), (10, 1)]), Ok(()));
        assert_eq!(ds(&[(0, 5), (4, 2)]), L);
        assert_eq!(ds(&[(0, 20_000), (0, 20_000)]), L);
        assert_eq!(ds(&[(10, 1), (0, 1)]), L);
        assert_eq!(res(&upd(&[], &[(3, &[(0, 5)]), (3, &[(2, 1)])])), L);
        assert_eq!(res(&upd(&[], &[(3, &[(0, 5)]), (4, &[(0, 5)])])), Ok(()));
        assert_eq!(ds(&[(MAX_CLOCK - 5, 5)]), Ok(()));
        assert_eq!(ds(&[(MAX_CLOCK - 5, 6)]), L);
        assert_eq!(ds(&[(0, 1 << 56)]), M);
        assert_eq!(ds(&[(0, 0)]), M);
        assert_eq!(ds(&[(0, 2), (5, 0)]), M);
        let spread: Vec<(u64, u64)> = (0..100_000).map(|i| (2 * i, 1)).collect();
        let s = ok(&upd(&[], &[(3, &spread), (4, &spread)]));
        assert_eq!(s.ds.len(), 200_000);
        let u = upd(&[], &[(3, &[(0, 1), (2, 1)])]);
        assert_eq!(res(&u[..u.len() - 1]), M);
        // A real edit: every other character deleted.
        let d = ydoc(3);
        edit(&d, |t, x| t.insert(x, 0, &"x".repeat(1000)));
        let before = d.transact().state_vector();
        (0..500).for_each(|i| drop(edit(&d, |t, x| t.remove_range(x, i + 1, 1))));
        assert_eq!(ok(&diff(&d, &before)).ds.len(), 500);
        // Another client's text deleted (ws-security.test.ts:50).
        let other = ydoc(200);
        edit(&other, |t, x| t.insert(x, 0, "abc"));
        let mine = ydoc(100);
        apply(&mine, &state(&other));
        let before = mine.transact().state_vector();
        edit(&mine, |t, x| t.remove_range(x, 0, 2));
        assert_eq!(ok(&diff(&mine, &before)).ds, vec![(200, 0, 2)]);
    }

    #[test]
    fn refuses_anything_but_the_text() {
        let by = |f: &dyn Fn(&Doc)| res(&state(&ydoc(100).tap(|d| f(d))));
        let attrs = || [("bold".into(), Any::Bool(true))].into_iter().collect();
        assert_eq!(by(&|d| { d.get_or_insert_map("x").insert(&mut d.transact_mut(), "a", 1.0); }), N);
        assert_eq!(by(&|d| { yrs::Array::push_back(&d.get_or_insert_array("x"), &mut d.transact_mut(), 1.0); }), N);
        assert_eq!(by(&|d| d.get_or_insert_text("other").insert(&mut d.transact_mut(), 0, "x")), N);
        assert_eq!(by(&|d| { d.get_or_insert_map("content2").insert(&mut d.transact_mut(), "a", MapPrelim::default()); }), N);
        assert_eq!(by(&|d| d.get_or_insert_text(TEXT_KEY).insert_with_attributes(&mut d.transact_mut(), 0, "a", attrs())), N);
        assert_eq!(by(&|d| { d.get_or_insert_text(TEXT_KEY).insert_embed(&mut d.transact_mut(), 0, Any::from(vec![Any::from(1.0)])); }), N);
        assert_eq!(by(&|d| { d.get_or_insert_map("x").insert(&mut d.transact_mut(), "b", Any::from(vec![1u8])); }), N);
        // Text-only rules one at a time (ws-security.test.ts:94-117).
        let root_item = |info: u8, after: &[u8], content: &[u8]| [&[1, 1, 100, 0, info, 1, 7][..], &b"content"[..], after, content, &[0u8][..]].concat();
        assert_eq!(res(&root_item(4, &[], &[1, b'a'])), Ok(()));
        assert_eq!(res(&root_item(4 | 32, &[1, b'k'], &[1, b'a'])), N);
        assert_eq!(res(&root_item(8, &[], &[1, 125, 5])), N);
        assert_eq!(res(&root_item(7, &[], &[0])), N);
        let d = ydoc(100);
        let nested = d.get_or_insert_map("x").insert(&mut d.transact_mut(), "t", TextPrelim::new(""));
        let before = d.transact().state_vector();
        nested.insert(&mut d.transact_mut(), 0, "abc");
        assert_eq!(res(&diff(&d, &before)), N);
        // A root other than "content", or invalid UTF-8 in a string.
        assert_eq!(res(&v1(&[(7, 0, 1, &|b: &mut Bytes| { b.u8(4); b.uint(1); b.str("contents"); b.str("a"); })], &[])), N);
        assert_eq!(res(&one_struct(|b| { b.u8(4 | 128); b.uint(S); b.uint(0); b.uint(1); b.u8(0xff); }, &[0])), M);
    }

    #[test]
    fn state_vectors_decode_like_lib0() {
        let sv = |b: &[u8]| decode_state_vector(b);
        assert_eq!(sv(&[0]), Some(HashMap::new()));
        assert_eq!(sv(&[2, 5, 3, 200, 1, 0]), Some([(5, 3), (200, 0)].into()));
        assert_eq!(sv(&[2, 5, 3, 5, 7]), Some([(5, 7)].into()), "last wins");
        assert_eq!(sv(&[1, 5, 3, 9, 9, 9]), Some([(5, 3)].into()), "trailing bytes ignored");
        assert_eq!(sv(&[]), None);
        assert_eq!(sv(&[2, 5, 3, 6]), None);
        assert_eq!(sv(&[1, 5, 0x80]), None);
        // A clock past u32 and a client past 2⁵³ never equal a server's.
        let mut b = Bytes(vec![2, 5]);
        b.uint(1 << 40); b.u8(0x80); b.raw(&[0x80; 7]); b.u8(0x10); b.u8(1);
        assert_eq!(sv(&b.0), Some([(5, u32::MAX), (u64::MAX, 1)].into()));
        // lib0 throws once a continued value passes 2⁵³ − 1.
        assert_eq!(sv(&[1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, 0]), None);
        let d = server_doc("abc");
        let enc = yrs::updates::encoder::Encode::encode_v1(&d.transact().state_vector());
        assert_eq!(sv(&enc), Some(sv_of(&d)));
    }

    #[test]
    fn known_deletes_merge_clamp_and_subtract() {
        let mut k = KnownDeletes::default();
        let sv: HashMap<u64, u32> = [(1, 100), (2, 5)].into();
        k.add_clamped(&[(1, 10, 5), (1, 15, 5), (1, 30, 10), (2, 3, 10), (3, 0, 4), (1, 95, 10)], &sv);
        let sub = |k: &KnownDeletes, c, clock, len| Vec::new().tap(|out| k.subtract(c, clock, len, out));
        assert_eq!(k.clients[&1].iter().map(|(a, b)| (*a, *b)).collect::<Vec<_>>(), vec![(10, 20), (30, 40), (95, 100)]);
        assert_eq!(sub(&k, 1, 0, 50), vec![(1, 0, 10), (1, 20, 10), (1, 40, 10)]);
        assert_eq!(sub(&k, 1, 12, 3), vec![]);
        assert_eq!(sub(&k, 1, 18, 15), vec![(1, 20, 10)]);
        assert_eq!(sub(&k, 1, 98, 10), vec![(1, 100, 8)], "a pending delete is never known");
        assert_eq!(sub(&k, 2, 0, 10), vec![(2, 0, 3), (2, 5, 5)]);
        assert_eq!(sub(&k, 3, 0, 4), vec![(3, 0, 4)]);
        k.add_clamped(&[(1, 5, 30)], &sv);
        assert_eq!(sub(&k, 1, 0, 50), vec![(1, 0, 5), (1, 40, 10)]);
    }

    #[test]
    fn reduce_keeps_only_what_the_server_lacks() {
        let server = server_doc("Hello");
        let tab = ydoc(11);
        apply(&tab, &state(&server));
        edit(&tab, |t, x| { t.insert(x, 5, " world"); t.remove_range(x, 0, 2) });
        let frame = state(&tab);
        let s = ok(&frame);
        let r = reduce(&s, &frame, &sv_of(&server), &KnownDeletes::default());
        assert_eq!((r.new_struct_clients.clone(), r.new_structs, r.new_ds.clone()), (vec![11], 1, vec![(S, 0, 2)]));
        assert_eq!(r.kept.iter().map(|&i| s.structs[i].client).collect::<Vec<_>>(), vec![11]);
        apply(&server, &r.update);
        assert_eq!(server.get_or_insert_text(TEXT_KEY).get_string(&server.transact()), "llo world");
        let mut known = KnownDeletes::default();
        known.add_clamped(&r.new_ds, &sv_of(&server));
        let again = reduce(&s, &frame, &sv_of(&server), &known);
        assert!(again.empty && again.kept.is_empty() && again.update == [0, 0]);
        // A straddler is kept whole: yrs slices it.
        let b = two_frame(3);
        let r = reduce(&ok(&b.prelude[0]), &b.prelude[0], &[(1, 2)].into(), &known);
        assert_eq!((r.new_structs, r.kept.clone()), (1, vec![2]));
        assert_eq!(r.update, siblings(1, 1, (S, 0), None, 2));
        for b in [merge_pairs(6), merge_back(6)] {
            let r = reduce(&ok(&b.updates[0]), &b.updates[0], &sv_of(&b.base), &known);
            assert_eq!(r.update, b.updates[0]);
        }
    }

    /// Two tabs edit at random and send whole-state frames; the server that applies the reduced
    /// frames ends every step in the same state as the one that applies them whole.
    #[test]
    fn reduced_frames_apply_like_whole_frames() {
        use rand::{Rng, SeedableRng};
        let (mut seen, mut kept, mut ds_seen, mut ds_kept) = (0, 0, 0, 0);
        for seed in 0..200u64 {
            let mut rng = rand::rngs::StdRng::seed_from_u64(seed);
            let full = server_doc("Hello world\nline two\n");
            let red = ydoc(1);
            apply(&red, &state(&full));
            let tabs = [ydoc(11), ydoc(22)].map(|t| t.tap(|t| apply(t, &state(&full))));
            let (ft, rt) = (full.get_or_insert_text(TEXT_KEY), red.get_or_insert_text(TEXT_KEY));
            let mut known = KnownDeletes::default();
            for step in 0..80 {
                let i = rng.random_range(0..2);
                for _ in 0..rng.random_range(1..4) {
                    edit(&tabs[i], |t, x| {
                        let n = t.len(x);
                        if n > 0 && rng.random_bool(0.4) {
                            let at = rng.random_range(0..n);
                            t.remove_range(x, at, rng.random_range(1..=(n - at).min(6)));
                        } else {
                            let s: String = (0..rng.random_range(1..5)).map(|_| ['a', 'b', 'é', '\n', 'Ж'][rng.random_range(0..5)]).collect();
                            t.insert(x, rng.random_range(0..=n), &s);
                        }
                    });
                }
                if rng.random_bool(0.3) { continue }
                let frame = state(&tabs[i]);
                let s = ok(&frame);
                let r = reduce(&s, &frame, &sv_of(&red), &known);
                assert!(r.new_struct_clients.iter().all(|&c| c == [11, 22][i]), "seed {seed} step {step}: {:?}", r.new_struct_clients);
                apply(&full, &frame);
                (seen, kept, ds_seen, ds_kept) = (seen + s.structs.len(), kept + r.kept.len(), ds_seen + s.ds.len(), ds_kept + r.new_ds.len());
                if !r.empty {
                    apply(&red, &r.update);
                    known.add_clamped(&r.new_ds, &sv_of(&red));
                }
                let (a, b) = (full.transact(), red.transact());
                assert!(!a.has_missing_updates() && !b.has_missing_updates());
                assert_eq!(a.snapshot(), b.snapshot(), "seed {seed} step {step}");
                assert_eq!(ft.get_string(&a), rt.get_string(&b));
                drop((a, b));
                // The relay reaches the other tab, sometimes late.
                if rng.random_bool(0.7) {
                    let u = diff(&full, &tabs[1 - i].transact().state_vector());
                    apply(&tabs[1 - i], &u);
                }
            }
        }
        // The frames carried whole documents; the reduced ones a small part of them.
        assert!(seen > 5 * kept && ds_seen > 2 * ds_kept, "{kept} of {seen} structs, {ds_kept} of {ds_seen} ranges kept");
    }
}
