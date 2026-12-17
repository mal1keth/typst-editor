//! Cost bounds of a reduced update against main (plan §3.2). Implemented by WS-09.
//!
//! Translated from Phase C's `estimateApplyCost` (apply-cost.ts:243-664, D-059), on its sliced
//! view of the update (AC:255-267: structs the document already holds dropped, a straddler's
//! start moved to the document's clock and its origin to the clock before), reading main only
//! through `yrs::inspect` (D-053, C1) and never mutating it:
//! - `integration_steps` ← AC:300-566 (the origin forest, YATA's scan over doc items, the run
//!   cache and the bounded runs), unchanged (K1);
//! - `bytes_moved` ← AC:568-604 as D-046.1's list term, on yrs's chunked block list (EST-1: per
//!   split, 24 B × min(elements after it, CHUNK_MAX) + 44 B per later chunk; here also for
//!   splits at new items' origins and right origins, which no guard covers in Rust), plus
//!   D-046.1's string term with the patched yrs formula (D-047): per block, Σ min(left, right)
//!   over its cuts in ascending order, × min(3, ⌈utf8 / len⌉), deleted blocks 0; the origin
//!   cuts, which yrs makes in integration order, × ⌈log₂(origin cuts in the block + 1)⌉ so the
//!   term bounds any order (EST-1; the delete set cuts ascending after them). With the
//!   split-offset patch the offset walk is O(1) for ASCII and at most the smaller side
//!   otherwise, so the term bounds it too;
//! - `covered` ← AC:606-660;
//! - `merge_moves` ← AC:773-900 (cleanupMergeMoves), counted per yrs drain (R4; EST-1: a drain
//!   moves min(elements after it, CHUNK_MAX) + 2 per later chunk): yrs's
//!   delete-set squash drains once per item merge (id_set.rs:475-498, block_store.rs:129-212),
//!   its insert-set squash and GC runs once per run, as Phase C counts.
//!   Merge-backs (AC:677-750) are dropped: yrs never merges origin-split pieces back (K1, R4);
//!   only their split count (`splitsIn`) is kept, for the array's largest length.
//!
//! - D-098 (round-3 review): the list term replays the frame's cuts in yrs's order, so a cut
//!   also moves the pieces the frame's earlier cuts made after it (X8); the string term charges
//!   non-ASCII blocks' offset walk at `WALK_WEIGHT` (X7); and, until the yrs patch for X0 and X4
//!   merges, two INTERIM(D-098) charges in bytes moved: chained runs' quadratic merge copies
//!   (`merge_copy_bytes`, X0) and cuts inside surrogate pairs (`surrogate_units`, X4).
//!   Calibration: rust-server/docs/ws-estimator-r3.md.
//!
//! Phase C stops counting once a total passes its limit; `estimate_within` does the same with
//! `Limits`, `estimate` counts everything. Every limit is a placeholder for WS-13 (R4, §3.6).

use std::collections::{BTreeMap, HashMap, HashSet};

use yrs::inspect::{BlockInfo, Inspect};

use super::limits::Limits;
use super::scan::{Reduced, Scanned, TEXT_KEY};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CostReport {
    pub new_structs: u64,
    pub new_ranges: u64,
    pub bytes_moved: u64,
    pub covered: u64,
    pub integration_steps: u64,
    pub merge_moves: u64,
}

/// Bytes one element of a client's block list moves when a split or merge shifts it
/// (D-046.1's list term). yrs's list element is `UnsafeCell<Block>`, an enum of `Box<Item>` or a
/// 16-byte `BlockRange` plus its tag: 24 bytes. WS-13 (§3.6 C1) fit the time per byte moved;
/// see rust-server/docs/ws-limits.md.
pub const LIST_ELEMENT_BYTES: u64 = 24;
/// The chunked block list's largest chunk (`CHUNK_MAX` in the vendored yrs's block_store.rs,
/// yrs-chunked-block-list.patch; EST-1): a split or removal moves at most this many elements.
pub const CHUNK_MAX: u64 = 1024;
/// Per chunk after the one changed: an insert adds 1 to its prefix count (`starts`, 8 B), and
/// a full chunk's split inserts one entry into `chunks`, `starts` and `firsts` (24 + 8 + 4 B).
/// Charged together on every split (an upper bound: a loaded list's chunks are all full).
pub const CHUNK_ENTRY_BYTES: u64 = 8 + 36;
/// Most UTF-8 bytes per UTF-16 clock unit (D-046.1).
pub const MAX_UTF8_PER_UNIT: u64 = 3;
/// X7 (D-098): a non-ASCII block's split walks `chars()` from the nearer end (the split-offset
/// patch), about 0.8 ns per byte against the bytes-moved k of 25 ps: its string term's bytes are
/// charged 1 + WALK_WEIGHT times. Calibrated in rust-server/docs/ws-estimator-r3.md.
pub const WALK_WEIGHT: u64 = 32;
/// INTERIM(D-098): remove when the X0/X4 yrs patch merges. X0's merge copies (allocation and
/// copy of every absorbed suffix, all held until the drain) per byte, in bytes-moved k.
pub const MERGE_COPY_WEIGHT: u64 = 16;
/// INTERIM(D-098): remove when the X0/X4 yrs patch merges. X4's surrogate-split copies (two
/// owned strings, copied again into the items) per byte of the piece, in bytes-moved k.
pub const SURROGATE_WEIGHT: u64 = 3;

/// Chunks of the list that may follow a position with `tail` elements after it: the chunked
/// list keeps any two adjacent chunks above `CHUNK_MAX / 2` blocks together (its I4).
fn chunks_after(tail: u64) -> u64 {
    if tail == 0 {
        0
    } else {
        4 * tail / CHUNK_MAX + 1
    }
}

/// D-046.1's list term on the chunked list (EST-1): one insert before `tail` elements moves at
/// most `CHUNK_MAX` of them, plus the later chunks' bookkeeping.
fn list_split_bytes(tail: u64) -> u64 {
    LIST_ELEMENT_BYTES * tail.min(CHUNK_MAX) + CHUNK_ENTRY_BYTES * chunks_after(tail)
}

/// The elements one removal (a merge's drain) before `tail` elements moves on the chunked list:
/// at most `CHUNK_MAX`, plus the prefix counts it recomputes and a possible chunk merge.
fn drain_moves(tail: u64) -> u64 {
    tail.min(CHUNK_MAX) + 2 * chunks_after(tail)
}
/// Scans shorter than this many doc items are not cached (AC:497).
const SHORT_SCAN: usize = 16;

/// Estimate the §3.2 terms through `yrs::inspect`, without mutating main.
pub fn estimate(txn: &yrs::Transaction<'_>, scanned: &Scanned, reduced: &Reduced) -> CostReport {
    run(txn, scanned, reduced, Caps::NONE).0
}

/// As `estimate`, but each term stops counting once it passes its limit in `l`, as Phase C's
/// estimator does (AC:233-235): the terms after it are then 0.
pub fn estimate_within(txn: &yrs::Transaction<'_>, scanned: &Scanned, reduced: &Reduced, l: &Limits) -> CostReport {
    run(txn, scanned, reduced, Caps::of(l)).0
}

/// Whether a report passes any limit of §3.2 (costRefusal, AC:210-213).
pub fn over(r: &CostReport, l: &Limits) -> bool {
    r.new_structs > l.max_new_structs
        || r.new_ranges > l.max_new_ranges
        || r.integration_steps > l.max_integration_steps
        || r.bytes_moved > l.max_bytes_moved
        || r.covered > l.max_covered
        || r.merge_moves > l.max_merge_moves
}

#[derive(Debug, Clone, Copy)]
struct Caps {
    steps: u64,
    bytes: u64,
    covered: u64,
    merges: u64,
}

impl Caps {
    const NONE: Caps = Caps { steps: u64::MAX, bytes: u64::MAX, covered: u64::MAX, merges: u64::MAX };
    fn of(l: &Limits) -> Caps {
        Caps { steps: l.max_integration_steps, bytes: l.max_bytes_moved, covered: l.max_covered, merges: l.max_merge_moves }
    }
}

/// The two parts of `bytes_moved`, for tests.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Moved {
    list: u64,
    string: u64,
}

impl Moved {
    fn total(&self) -> u64 {
        self.list.saturating_add(self.string)
    }
}

type Id = (u64, u32);

/// An update item Yjs (and yrs) will integrate, sliced (AC:255-267).
#[derive(Debug, Clone, Copy)]
struct Item {
    client: u64,
    clock: u32,
    len: u32,
    /// `max(clock, state)`.
    start: u32,
    origin: Option<Id>,
    right_origin: Option<Id>,
    /// ContentDeleted.
    deleted: bool,
    utf8_len: u32,
    /// The scanned item has neither origin: its parent is the text root.
    rooted: bool,
}

impl Item {
    fn end(&self) -> u32 {
        self.clock + self.len
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum At {
    Doc,
    Missing,
    Own(usize),
}

/// A doc block: its client, index in the client's block list, and what `inspect` says.
#[derive(Debug, Clone, Copy)]
struct DocBlock {
    client: u64,
    index: usize,
    info: BlockInfo,
}

struct Est<'a, T: Inspect> {
    txn: &'a T,
    items: Vec<Item>,
    /// Per client, its items sorted by start.
    by_client: BTreeMap<u64, Vec<usize>>,
}

impl<T: Inspect> Est<'_, T> {
    /// The document's clock for `c` (`Y.getState`).
    fn state(&self, c: u64) -> u32 {
        let n = self.txn.client_len(c);
        if n == 0 {
            return 0;
        }
        self.txn.block_at(c, n - 1).map_or(0, |b| b.clock + b.len)
    }

    fn in_doc(&self, id: Id) -> bool {
        id.1 < self.state(id.0)
    }

    /// The update item holding `id`, the document, or neither (AC:281-297).
    fn resolve(&self, id: Id) -> At {
        if self.in_doc(id) {
            return At::Doc;
        }
        let Some(list) = self.by_client.get(&id.0) else { return At::Missing };
        let (mut lo, mut hi) = (0usize, list.len());
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let i = list[mid];
            if id.1 < self.items[i].start {
                hi = mid;
            } else if id.1 >= self.items[i].end() {
                lo = mid + 1;
            } else {
                return At::Own(i);
            }
        }
        At::Missing
    }

    fn doc_block(&self, id: Id) -> Option<DocBlock> {
        let index = self.txn.find_index(id.0, id.1)?;
        Some(DocBlock { client: id.0, index, info: self.txn.block_at(id.0, index)? })
    }

    fn block(&self, client: u64, index: usize) -> Option<DocBlock> {
        Some(DocBlock { client, index, info: self.txn.block_at(client, index)? })
    }
}

fn run<T: Inspect>(txn: &T, scanned: &Scanned, reduced: &Reduced, caps: Caps) -> (CostReport, Moved) {
    let mut report = CostReport {
        new_structs: u64::from(reduced.new_structs),
        new_ranges: reduced.new_ds.len() as u64,
        ..CostReport::default()
    };
    let mut moved = Moved::default();
    let mut est = Est { txn, items: Vec::new(), by_client: BTreeMap::new() };

    // Update items that will integrate, with the part already in the doc cut off.
    for &k in &reduced.kept {
        let s = scanned.structs[k];
        let state = est.state(s.client);
        if s.clock + s.len <= state {
            continue;
        }
        est.items.push(Item {
            client: s.client,
            clock: s.clock,
            len: s.len,
            start: s.clock.max(state),
            origin: if s.clock < state { Some((s.client, state - 1)) } else { s.origin },
            right_origin: s.right_origin,
            deleted: s.deleted,
            utf8_len: s.utf8_len,
            rooted: s.origin.is_none() && s.right_origin.is_none(),
        });
    }
    for (i, it) in est.items.iter().enumerate() {
        est.by_client.entry(it.client).or_default().push(i);
    }
    for list in est.by_client.values_mut() {
        let items = &est.items;
        list.sort_by_key(|&i| items[i].start);
    }

    // The delete set of the reduced update, per client, in its order.
    let mut ds: BTreeMap<u64, Vec<(u32, u32)>> = BTreeMap::new();
    for &(c, clock, len) in &reduced.new_ds {
        ds.entry(c).or_default().push((clock, len));
    }

    // Origins and right origins inside each client's doc items (mergeBackMoves' splitsIn,
    // AC:697-712; the merge-backs themselves are dropped, R4).
    let mut splits_in: HashMap<u64, u64> = HashMap::new();
    for it in &est.items {
        for id in [it.origin, it.right_origin].into_iter().flatten() {
            if est.in_doc(id) {
                *splits_in.entry(id.0).or_default() += 1;
            }
        }
    }

    report.integration_steps = integration_steps(&est, caps.steps);
    if report.integration_steps > caps.steps {
        return (report, moved);
    }
    moved = bytes_moved(&est, &ds, caps.bytes);
    report.bytes_moved = moved.total();
    if report.bytes_moved > caps.bytes {
        return (report, moved);
    }
    report.covered = covered(&est, &ds, caps.covered);
    if report.covered > caps.covered {
        return (report, moved);
    }
    report.merge_moves = merge_moves(&est, &ds, &splits_in, caps.merges);
    (report, moved)
}

/// AC:300-566: items visited by YATA scans, one per integrated item plus the items each scan
/// may cross. Stops once past `max`.
fn integration_steps<T: Inspect>(est: &Est<'_, T>, max: u64) -> u64 {
    let items = &est.items;
    let n = items.len();
    const NONE: usize = usize::MAX;

    // Origin forest: nodes 0..n are update items, nodes n.. are anchors (an origin inside a
    // doc item, or the start of the text).
    let mut parent = vec![NONE; n];
    let mut skip = vec![false; n];
    let mut anchor_key: HashMap<Id, usize> = HashMap::new();
    let mut anchor_id: Vec<Option<Id>> = Vec::new();
    let mut start_anchor = NONE;
    let mut anchor_of = |id: Option<Id>, anchor_id: &mut Vec<Option<Id>>| -> usize {
        match id {
            None => {
                if start_anchor == NONE {
                    anchor_id.push(None);
                    start_anchor = n + anchor_id.len() - 1;
                }
                start_anchor
            }
            Some(id) => *anchor_key.entry(id).or_insert_with(|| {
                anchor_id.push(Some(id));
                n + anchor_id.len() - 1
            }),
        }
    };
    for i in 0..n {
        let o = items[i].origin;
        if let Some(ro) = items[i].right_origin {
            if est.resolve(ro) == At::Missing {
                skip[i] = true;
            }
        }
        let Some(oid) = o else {
            parent[i] = anchor_of(None, &mut anchor_id);
            continue;
        };
        match est.resolve(oid) {
            At::Missing => skip[i] = true,
            At::Doc => parent[i] = anchor_of(o, &mut anchor_id),
            At::Own(r) => parent[i] = r,
        }
    }
    let start_anchor = start_anchor;
    let nodes = n + anchor_id.len();

    // Subtree sizes, leaves first (no recursion: chains can be very long).
    let mut size = vec![0u64; nodes];
    let mut pending = vec![0u32; nodes];
    for i in 0..n {
        size[i] = 1;
        if parent[i] != NONE {
            pending[parent[i]] += 1;
        }
    }
    let mut ready: Vec<usize> = (0..n).filter(|&i| pending[i] == 0).collect();
    while let Some(v) = ready.pop() {
        let p = if v < n { parent[v] } else { NONE };
        if p == NONE {
            continue;
        }
        size[p] += size[v];
        pending[p] -= 1;
        if pending[p] == 0 && p < n {
            ready.push(p);
        }
    }

    // Per doc item: its anchors sorted by clock with prefix sums of the update items a scan
    // crosses there (the subtree, plus the split piece it makes).
    let mut sorted: Vec<usize> = (n..nodes).filter(|&a| a != start_anchor).collect();
    sorted.sort_by_key(|&a| anchor_id[a - n]);
    let mut anchor_item: Vec<Option<(u64, usize)>> = vec![None; anchor_id.len()];
    for &a in &sorted {
        let id = anchor_id[a - n].expect("only the start anchor has no id");
        anchor_item[a - n] = est.txn.find_index(id.0, id.1).map(|ix| (id.0, ix));
    }
    let mut sorted_clock = Vec::with_capacity(sorted.len());
    let mut prefix = vec![0u64; sorted.len() + 1];
    let mut anchors_in: HashMap<(u64, usize), (usize, usize)> = HashMap::new();
    for (k, &a) in sorted.iter().enumerate() {
        sorted_clock.push(anchor_id[a - n].map_or(0, |id| id.1));
        prefix[k + 1] = prefix[k] + size[a] + 1;
        if let Some(item) = anchor_item[a - n] {
            anchors_in.entry(item).and_modify(|r| r.1 = k + 1).or_insert((k, k + 1));
        }
    }
    let lower_bound = |mut from: usize, mut to: usize, v: i64| {
        while from < to {
            let m = from + (to - from) / 2;
            if i64::from(sorted_clock[m]) < v {
                from = m + 1;
            } else {
                to = m;
            }
        }
        from
    };
    // Weight of the anchors inside `item` with lo <= clock <= hi.
    let anchor_weight = |item: (u64, usize), lo: i64, hi: i64| -> u64 {
        let Some(&(from, to)) = anchors_in.get(&item) else { return 0 };
        if hi < lo {
            return 0;
        }
        prefix[lower_bound(from, to, hi + 1)] - prefix[lower_bound(from, to, lo)]
    };

    // Whether an origin-less item lands in the text root (typeOf, AC:418-455). Every parent the
    // scan admits is the "content" root, so only a broken chain finds none.
    let root_start = est.txn.root_start(TEXT_KEY);
    let mut type_memo: Vec<Option<bool>> = vec![None; n];
    let mut type_of = |i0: usize| -> bool {
        let mut path = Vec::new();
        let mut i = i0;
        let mut found = false;
        for _ in 0..=n {
            if let Some(m) = type_memo[i] {
                found = m;
                break;
            }
            path.push(i);
            if items[i].rooted {
                found = true;
                break;
            }
            let Some(rf) = items[i].origin.or(items[i].right_origin) else { break };
            match est.resolve(rf) {
                At::Doc => {
                    found = true;
                    break;
                }
                At::Missing => break,
                At::Own(r) => i = r,
            }
        }
        for v in path {
            type_memo[v] = Some(found);
        }
        found
    };

    // YATA's scan over doc items for an item whose origin is a doc item or none (AC:460-516).
    // The scan's length, or None when it takes more than `max_iter` doc items.
    let walk = |i: usize, max_iter: Option<usize>, budget: u64, in_text: bool| -> Option<u64> {
        let it = &items[i];
        let (o, ro, client) = (it.origin, it.right_origin, it.client);
        let mut partial_from: Option<u32> = None;
        let first: Option<DocBlock> = match o {
            None => {
                if in_text {
                    root_start.and_then(|id| est.doc_block(id))
                } else {
                    None
                }
            }
            Some(o) => {
                let (hc, hi) = anchor_item[parent[i] - n]?;
                let holder = est.block(hc, hi)?;
                if o.1 < holder.info.clock + holder.info.len - 1 {
                    partial_from = Some(o.1 + 1);
                    Some(holder)
                } else if holder.info.gc {
                    None
                } else {
                    holder.info.right.and_then(|r| est.doc_block(r))
                }
            }
        };
        let first_key = first.map(|b| (b.client, b.index));
        // Whether `b` holds the right origin (if that is a doc item).
        let holds_right =
            |b: &DocBlock| ro.is_some_and(|r| r.0 == b.client && r.1 >= b.info.clock && r.1 < b.info.clock + b.info.len);
        let mut visited: HashSet<(u64, usize)> = HashSet::new();
        let mut prev: Option<DocBlock> = None;
        let was_visited = |id: Id, prev: &Option<DocBlock>, visited: &HashSet<(u64, usize)>| -> bool {
            let Some(p) = prev else { return false };
            if id.0 == p.client && id.1 >= p.info.clock && id.1 < p.info.clock + p.info.len {
                return true;
            }
            !visited.is_empty() && est.txn.find_index(id.0, id.1).is_some_and(|ix| visited.contains(&(id.0, ix)))
        };
        let mut run = 0u64;
        let mut cur = first;
        let mut iter = 0usize;
        while let Some(c) = cur {
            if c.info.gc {
                break;
            }
            if Some(iter) == max_iter {
                return None;
            }
            iter += 1;
            let at_right = holds_right(&c);
            let lo = match partial_from {
                Some(p) if first_key == Some((c.client, c.index)) => i64::from(p),
                _ => i64::from(c.info.clock),
            };
            let hi = if at_right {
                i64::from(ro.map_or(0, |r| r.1)) - 1
            } else {
                i64::from(c.info.clock) + i64::from(c.info.len) - 1
            };
            if hi < lo {
                break; // reached the right origin
            }
            run += 1;
            // A split remainder's origin is the piece before it, here the origin.
            if lo > i64::from(c.info.clock) || c.info.origin == o {
                // YATA case 1: the scan ends here when the right origins agree and this
                // item's client does not sort before the new item's.
                if c.client >= client && ro == c.info.right_origin {
                    break;
                }
            } else if c.info.origin.is_none_or(|co| !was_visited(co, &prev, &visited)) {
                break;
            }
            if let Some(p) = prev {
                visited.insert((p.client, p.index));
            }
            prev = Some(c);
            run += anchor_weight((c.client, c.index), lo, hi);
            if at_right || run > budget {
                break;
            }
            cur = c.info.right.and_then(|r| est.doc_block(r));
        }
        Some(run)
    };

    let mut steps = 0u64;
    let mut run_cache: HashMap<(u64, Option<Id>, Option<Id>), u64> = HashMap::new();
    let mut run_of: Vec<Option<u64>> = vec![None; n];
    let mut in_chain = vec![false; n];
    for i in 0..n {
        if skip[i] {
            continue;
        }
        let p = parent[i];
        let others = size[p].saturating_sub(u64::from(p < n)).saturating_sub(size[i]);
        let o = items[i].origin;
        let run = if o.is_none_or(|o| est.resolve(o) == At::Doc) {
            // An item whose right origin is the first ID of an update item U with the same
            // origin stops at U: its run is bounded by U's (AC:525-553).
            let mut chain = Vec::new();
            let mut j = i;
            let run = loop {
                if let Some(r) = run_of[j] {
                    break r;
                }
                let ro = items[j].right_origin;
                if let Some(At::Own(u)) = ro.map(|ro| est.resolve(ro)) {
                    if u != j && !in_chain[u] && Some(items[u].start) == ro.map(|r| r.1) && items[u].origin == items[j].origin {
                        in_chain[j] = true;
                        chain.push(j);
                        j = u;
                        continue;
                    }
                }
                // docRun (AC:517-523): short scans uncached, long ones per client and origins.
                let budget = max.saturating_sub(steps);
                let in_text = items[j].origin.is_some() || type_of(j);
                let r = match walk(j, Some(SHORT_SCAN), budget, in_text) {
                    Some(r) => r,
                    None => {
                        let key = (items[j].client, items[j].origin, items[j].right_origin);
                        match run_cache.get(&key) {
                            Some(&r) => r,
                            None => {
                                let r = walk(j, None, budget, in_text).unwrap_or(0);
                                run_cache.insert(key, r);
                                r
                            }
                        }
                    }
                };
                run_of[j] = Some(r);
                break r;
            };
            for k in chain {
                in_chain[k] = false;
                run_of[k] = Some(run);
            }
            run
        } else {
            0
        };
        steps = steps.saturating_add(1 + others + run);
        if steps > max {
            return steps;
        }
    }
    steps
}

/// A block a cut may fall in: a doc block (client, index) or an update item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Holder {
    Doc(u64, usize),
    Own(usize),
}

/// D-046.1 on AC:568-604, on the chunked block list (EST-1): the list term (per split,
/// `list_split_bytes` of the elements after it, the client's list taken as its doc blocks
/// followed by the update's items) and the string term (patched yrs, any cut order).
/// Cuts: delete-range boundaries inside a live item (one per boundary, as Phase C counts), and
/// distinct origin and right-origin points inside an item (no guard covers them in Rust).
/// D-098 (X8): the cuts are replayed in yrs's order (origin points in integration order, then
/// the delete set's boundaries, per client ascending), and each new cut's tail also holds the
/// pieces the frame's earlier cuts made after it. D-098 (X7): non-ASCII blocks add the walk
/// weight. Then the interim X0 and X4 charges (`merge_copy_bytes`, `surrogate_units`).
fn bytes_moved<T: Inspect>(est: &Est<'_, T>, ds: &BTreeMap<u64, Vec<(u32, u32)>>, max: u64) -> Moved {
    let mut m = Moved::default();
    let mut pos_of = vec![0usize; est.items.len()];
    for list in est.by_client.values() {
        for (k, &i) in list.iter().enumerate() {
            pos_of[i] = k;
        }
    }
    let own_len = |c: u64| est.by_client.get(&c).map_or(0, Vec::len);
    // (delete-set cuts, origin cuts) per holder, for the string term.
    let mut cuts: HashMap<Holder, (Vec<u32>, Vec<u32>)> = HashMap::new();
    // The holder of a cut at `b` of `client`, its index in the client's list (doc blocks, then
    // the update's items) and the tail after it, or None when `b` splits no item. `live`
    // requires a live item (a delete set does not split deleted ones).
    let split_at = |client: u64, b: u32, live: bool| -> Option<(Holder, u64, u64)> {
        if b == 0 {
            return None;
        }
        let doc_len = est.txn.client_len(client);
        let total = (doc_len + own_len(client)) as u64;
        if b < est.state(client) {
            let at = est.txn.find_index(client, b)?;
            let s = est.txn.block_at(client, at)?;
            (!s.gc && !(live && s.deleted) && s.clock < b).then(|| (Holder::Doc(client, at), at as u64, total - 1 - at as u64))
        } else {
            match est.resolve((client, b)) {
                At::Own(u) if est.items[u].start < b && !(live && est.items[u].deleted) => {
                    let at = (doc_len + pos_of[u]) as u64;
                    Some((Holder::Own(u), at, total - 1 - at))
                }
                _ => None,
            }
        }
    };
    let over = |m: &Moved| m.total() > max;

    // The cuts in yrs's order: origin and right-origin points first, in the order yrs
    // integrates the items (clients from the highest, each in clock order), origin first, each
    // point once; then the delete-range boundaries (AC:584-603), each one, per client ascending.
    struct Cut {
        client: u64,
        holder: Holder,
        at: u64,
        b: u32,
        tail: u64,
        del: bool,
    }
    let mut events: Vec<Cut> = Vec::new();
    let mut order: Vec<usize> = (0..est.items.len()).collect();
    order.sort_by_key(|&i| (std::cmp::Reverse(est.items[i].client), est.items[i].start));
    let mut seen: HashSet<Id> = HashSet::new();
    for &i in &order {
        let it = &est.items[i];
        // The scan refuses origin clocks of 2³¹ or more (M1); checked all the same.
        let o = it.origin.and_then(|o| o.1.checked_add(1).map(|next| (o.0, next)));
        for (client, b) in [o, it.right_origin].into_iter().flatten() {
            if !seen.insert((client, b)) {
                continue;
            }
            if let Some((holder, at, tail)) = split_at(client, b, false) {
                events.push(Cut { client, holder, at, b, tail, del: false });
            }
        }
    }
    for (&client, ranges) in ds {
        let mut sorted = ranges.clone();
        sorted.sort_unstable();
        for (clock, len) in sorted {
            for b in [clock, clock + len] {
                if let Some((holder, at, tail)) = split_at(client, b, true) {
                    events.push(Cut { client, holder, at, b, tail, del: true });
                }
            }
        }
    }
    // X8 (D-098): per client, the cuts made so far, by (index, clock), in a Fenwick tree. A new
    // cut also moves the pieces made after it; a cut at a point already made splits nothing
    // more and keeps its Phase C charge.
    let mut keys: HashMap<u64, Vec<(u64, u32)>> = HashMap::new();
    for e in &events {
        keys.entry(e.client).or_default().push((e.at, e.b));
    }
    for v in keys.values_mut() {
        v.sort_unstable();
        v.dedup();
    }
    let mut made: HashMap<u64, (Vec<u64>, Vec<bool>, u64)> = HashMap::new();
    for e in &events {
        let k = &keys[&e.client];
        let pos = k.binary_search(&(e.at, e.b)).expect("every cut has a key");
        let (tree, set, count) = made.entry(e.client).or_insert_with(|| (vec![0; k.len() + 1], vec![false; k.len()], 0));
        let tail = if set[pos] {
            e.tail
        } else {
            // Cuts made at keys up to `pos` (Fenwick prefix sum).
            let mut upto = 0u64;
            let mut j = pos + 1;
            while j > 0 {
                upto += tree[j];
                j &= j - 1;
            }
            let after = *count - upto;
            let mut j = pos + 1;
            while j < tree.len() {
                tree[j] += 1;
                j += j & j.wrapping_neg();
            }
            set[pos] = true;
            *count += 1;
            e.tail + after
        };
        m.list = m.list.saturating_add(list_split_bytes(tail));
        let c = cuts.entry(e.holder).or_default();
        if e.del {
            c.0.push(e.b);
        } else {
            c.1.push(e.b);
        }
        if over(&m) {
            return m;
        }
    }
    // A live string holder's first clock, end, UTF-8 bytes and UTF-8 bytes per unit.
    let string_of = |h: Holder| -> Option<(u32, u32, u64, u64)> {
        let (first, end, utf8, live_string) = match h {
            Holder::Doc(c, i) => {
                let b = est.txn.block_at(c, i)?;
                (b.clock, b.clock + b.len, u64::from(b.utf8_len), b.string && !b.deleted)
            }
            Holder::Own(u) => {
                let it = &est.items[u];
                (it.start, it.end(), u64::from(it.utf8_len), !it.deleted)
            }
        };
        if !live_string || end <= first {
            return None;
        }
        let units = u64::from(end - first);
        Some((first, end, utf8, utf8.div_ceil(units.max(1)).clamp(1, MAX_UTF8_PER_UNIT)))
    };
    // The string term, per live string block (`split_units`).
    for (&h, (dels, origins)) in cuts.iter() {
        let Some((first, end, utf8, per_unit)) = string_of(h) else { continue };
        let units = u64::from(end - first);
        let copied = split_units(first, end, origins, dels).saturating_mul(per_unit);
        // X7 (D-098): a non-ASCII block's offsets are walked (`chars()` from the nearer end, at
        // most the copied side), at WALK_WEIGHT × the bytes-moved k per byte.
        let walk = if utf8 != units { copied.saturating_mul(WALK_WEIGHT) } else { 0 };
        m.string = m.string.saturating_add(copied).saturating_add(walk);
        // INTERIM(D-098): remove when the X0/X4 yrs patch merges. X4: a block of 4-byte
        // characters only (2 UTF-8 bytes per unit) copies the whole piece on a cut inside a pair.
        if utf8 == 2 * units {
            let piece_bytes = surrogate_units(first, end, origins, dels).saturating_mul(2);
            m.string = m.string.saturating_add(piece_bytes.saturating_mul(SURROGATE_WEIGHT));
        }
        if over(&m) {
            return m;
        }
    }
    // INTERIM(D-098): remove when the X0/X4 yrs patch merges. X0: runs of chained items.
    m.string = m.string.saturating_add(merge_copy_bytes(est).saturating_mul(MERGE_COPY_WEIGHT));
    m
}

/// INTERIM(D-098): remove when the X0/X4 yrs patch merges. X4: in a block of 4-byte
/// characters only, a cut at an odd UTF-16 offset from its start falls inside a surrogate pair,
/// and yrs's `split_surrogate` copies the whole piece holding it (not the smaller side). The
/// units of those pieces: an origin cut (any order) at most the block; a delete-set cut
/// (ascending, after every origin cut) from the cut before it to the next origin cut.
fn surrogate_units(first: u32, end: u32, origins: &[u32], dels: &[u32]) -> u64 {
    let inside = |c: &u32| *c > first && *c < end;
    let odd = |c: u32| (c - first) % 2 == 1;
    let mut o: Vec<u32> = origins.iter().copied().filter(inside).collect();
    o.sort_unstable();
    o.dedup();
    let block = u64::from(end - first);
    let mut total = (o.iter().filter(|&&c| odd(c)).count() as u64).saturating_mul(block);
    let mut d: Vec<u32> = dels.iter().copied().filter(inside).collect();
    d.sort_unstable();
    d.dedup();
    let mut prev_del = first;
    for &c in &d {
        let j = o.partition_point(|&x| x < c);
        if o.get(j) == Some(&c) {
            continue;
        }
        if odd(c) {
            let before = if j > 0 { o[j - 1].max(prev_del) } else { prev_del };
            let next = o.get(j).copied().unwrap_or(end);
            total = total.saturating_add(u64::from(next - before));
        }
        prev_del = c;
    }
    total
}

/// INTERIM(D-098): remove when the X0/X4 yrs patch merges. X0: yrs's `squash_left` merges a
/// run of chained items right to left, each left item appending everything merged so far
/// (`push_str`, after a possible reallocation of its own text). For a run r₀ … r_{N−1} (the
/// client's last doc block may be r₀) that copies at most Σ bytes(r_k) × (k + 1), about
/// run_bytes × N / 2 for one-character items. Items chain when each starts where the run ends,
/// its origin is the run's last clock and its right origin the run's; live strings only
/// (ContentDeleted merges in O(1)). The delete set is ignored (an upper bound).
fn merge_copy_bytes<T: Inspect>(est: &Est<'_, T>) -> u64 {
    let mut total = 0u64;
    for (&client, list) in &est.by_client {
        // The run so far: its end clock, right origin, length and Σ bytes × (k + 1).
        let mut run: Option<(u32, Option<Id>, u64, u64)> = None;
        let n = est.txn.client_len(client);
        if let Some(b) = n.checked_sub(1).and_then(|i| est.txn.block_at(client, i)) {
            if b.string && !b.deleted {
                run = Some((b.clock + b.len, b.right_origin, 1, u64::from(b.utf8_len)));
            }
        }
        let close = |run: Option<(u32, Option<Id>, u64, u64)>, total: &mut u64| {
            if let Some((_, _, k, sum)) = run {
                if k >= 2 {
                    *total = total.saturating_add(sum);
                }
            }
        };
        for &i in list {
            let it = &est.items[i];
            let bytes = u64::from(it.utf8_len);
            match run {
                Some((end, ro, k, sum))
                    if !it.deleted
                        && it.start == end
                        && end > 0
                        && it.origin == Some((client, end - 1))
                        && it.right_origin == ro =>
                {
                    run = Some((it.end(), ro, k + 1, sum.saturating_add(bytes.saturating_mul(k + 1))));
                }
                _ => {
                    close(run, &mut total);
                    run = (!it.deleted).then_some((it.end(), it.right_origin, 1, bytes));
                }
            }
        }
        close(run, &mut total);
    }
    total
}

/// The units yrs's splits copy in one block [first, end) (D-046.1 with D-047's patch: each cut
/// copies the smaller side of the piece holding it), for any order of the origin cuts.
/// yrs makes the origin cuts first, in integration order, then the delete set's, ascending.
/// - Origin cuts: Σ min(left, right) over them ascending, × ⌈log₂(origin cuts + 1)⌉ (EST-1).
///   Ascending cuts copy the sum; another order (a bisecting one is the worst) copies at most
///   about the block once per halving level.
/// - Delete-set cuts: each copies at most min(c − the cut before it among all, end − c), as
///   every cut before it is made by then; summed once.
fn split_units(first: u32, end: u32, origins: &[u32], dels: &[u32]) -> u64 {
    let inside = |c: &u32| *c > first && *c < end;
    let mut o: Vec<u32> = origins.iter().copied().filter(inside).collect();
    o.sort_unstable();
    o.dedup();
    let (mut piece, mut sum) = (first, 0u64);
    for &c in &o {
        sum += u64::from((c - piece).min(end - c));
        piece = c;
    }
    let mut total = sum.saturating_mul(order_factor(o.len() as u64));
    let mut d: Vec<u32> = dels.iter().copied().filter(inside).collect();
    d.sort_unstable();
    d.dedup();
    let mut oi = 0;
    let mut prev_del = first;
    for &c in &d {
        while oi < o.len() && o[oi] < c {
            oi += 1;
        }
        if o.get(oi) == Some(&c) {
            continue;
        }
        let before = if oi > 0 { o[oi - 1].max(prev_del) } else { prev_del };
        total = total.saturating_add(u64::from((c - before).min(end - c)));
        prev_del = c;
    }
    total
}

/// ⌈log₂(cuts + 1)⌉: how many times over a block's ascending string term any order of `cuts`
/// cuts can copy (EST-1; 1 for one cut, 0 for none).
fn order_factor(cuts: u64) -> u64 {
    u64::from(64 - cuts.leading_zeros())
}

/// AC:606-660: structs the delete ranges cover, per client by index range over the doc's
/// structs followed by the update's own items; overlapping ranges counted once.
fn covered<T: Inspect>(est: &Est<'_, T>, ds: &BTreeMap<u64, Vec<(u32, u32)>>, max: u64) -> u64 {
    let mut total = 0u64;
    let empty = Vec::new();
    for (&client, ranges) in ds {
        let doc_len = est.txn.client_len(client) as u64;
        let own = est.by_client.get(&client).unwrap_or(&empty);
        let state = est.state(client);
        let items = &est.items;
        // Structs (doc, then own) that start before `clock`.
        let starting_before = |clock: u64| -> u64 {
            let k = if clock >= u64::from(state) {
                doc_len
            } else {
                let at = est.txn.find_index(client, clock as u32).unwrap_or(0);
                let starts_before = est.txn.block_at(client, at).is_some_and(|b| u64::from(b.clock) < clock);
                at as u64 + u64::from(starts_before)
            };
            k + own.partition_point(|&i| u64::from(items[i].start) < clock) as u64
        };
        // Structs (doc, then own) that end at or before `clock`.
        let ending_by = |clock: u64| -> u64 {
            let k = if clock >= u64::from(state) {
                doc_len
            } else {
                est.txn.find_index(client, clock as u32).unwrap_or(0) as u64
            };
            k + own.partition_point(|&i| u64::from(items[i].end()) <= clock) as u64
        };
        let mut sorted = ranges.clone();
        sorted.sort_by_key(|r| r.0);
        let (mut from, mut to): (i64, i64) = (-1, -1);
        let flush = |from: i64, to: i64, total: &mut u64| {
            if to > from {
                *total += starting_before(to as u64).saturating_sub(ending_by(from as u64));
            }
        };
        for (clock, len) in sorted {
            let (c, e) = (i64::from(clock), i64::from(clock) + i64::from(len));
            if c <= to {
                to = to.max(e);
            } else {
                flush(from, to, &mut total);
                from = c;
                to = e;
            }
        }
        flush(from, to, &mut total);
        if total > max {
            return total;
        }
    }
    total
}

/// The content of a struct for `canMerge`: other kinds never merge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    String,
    Deleted,
    Other,
}

/// One struct of a client's list as cleanup sees it (doc blocks, then the update's items).
#[derive(Debug, Clone, Copy)]
struct Slot {
    item: bool,
    clock: u32,
    first: u32,
    end: u32,
    origin: Option<Id>,
    right_origin: Option<Id>,
    /// `Item::right`, for doc items only.
    right: Option<Id>,
    deleted: bool,
    kind: Kind,
}

/// AC:773-900 (cleanupMergeMoves): an upper bound on the list elements moved by the merges of
/// the transaction's cleanup, per yrs drain (R4). Merge-backs are not counted (dropped, R4).
fn merge_moves<T: Inspect>(
    est: &Est<'_, T>,
    ds: &BTreeMap<u64, Vec<(u32, u32)>>,
    splits_in: &HashMap<u64, u64>,
    max: u64,
) -> u64 {
    let mut moves = 0u64;
    let mut clients: Vec<u64> = est.by_client.keys().chain(ds.keys()).copied().collect();
    clients.sort_unstable();
    clients.dedup();
    let empty_own = Vec::new();
    let empty_ds = Vec::new();
    for client in clients {
        let doc_len = est.txn.client_len(client);
        let own = est.by_client.get(&client).unwrap_or(&empty_own);
        let total = doc_len + own.len();
        let state = est.state(client);
        let ranges = ds.get(&client).unwrap_or(&empty_ds);
        // The most elements the list may hold: one more per split.
        let cap = total as u64 + splits_in.get(&client).copied().unwrap_or(0) + 2 * ranges.len() as u64;
        if total < 2 {
            continue;
        }

        // The delete ranges as sorted, disjoint clock intervals.
        let mut sorted = ranges.clone();
        sorted.sort_by_key(|r| r.0);
        let (mut iv_from, mut iv_to): (Vec<u64>, Vec<u64>) = (Vec::new(), Vec::new());
        for (clock, len) in sorted {
            let (c, e) = (u64::from(clock), u64::from(clock) + u64::from(len));
            match iv_to.last_mut() {
                Some(last) if c <= *last => *last = (*last).max(e),
                _ => {
                    iv_from.push(c);
                    iv_to.push(e);
                }
            }
        }
        // 0: [a, b) is not deleted by the ranges, 1: wholly, 2: in part.
        let covered = |a: u64, b: u64| -> u8 {
            let j = iv_from.partition_point(|&f| f < b);
            if j == 0 || iv_to[j - 1] <= a {
                return 0;
            }
            if iv_from[j - 1] <= a && iv_to[j - 1] >= b {
                1
            } else {
                2
            }
        };
        let at = |k: usize| -> Slot {
            if k < doc_len {
                let b = est.txn.block_at(client, k).expect("index below the client's length");
                Slot {
                    item: !b.gc,
                    clock: b.clock,
                    first: b.clock,
                    end: b.clock + b.len,
                    origin: b.origin,
                    right_origin: b.right_origin,
                    right: b.right,
                    deleted: b.deleted,
                    kind: if b.deleted {
                        Kind::Deleted
                    } else if b.string {
                        Kind::String
                    } else {
                        Kind::Other
                    },
                }
            } else {
                let it = &est.items[own[k - doc_len]];
                Slot {
                    item: true,
                    clock: it.clock,
                    first: it.start,
                    end: it.end(),
                    origin: it.origin,
                    right_origin: it.right_origin,
                    right: None,
                    deleted: it.deleted,
                    kind: if it.deleted { Kind::Deleted } else { Kind::String },
                }
            }
        };
        // 0: live after the apply, 1: deleted, 2: in part.
        let deleted_after = |s: &Slot| -> u8 {
            if s.deleted {
                1
            } else {
                covered(u64::from(s.first), u64::from(s.end))
            }
        };
        // Whether the structs at k - 1 and k may merge.
        let can_merge = |k: usize| -> bool {
            let (left, right) = (at(k - 1), at(k));
            if !left.item || !right.item {
                return !left.item && !right.item;
            }
            match right.origin {
                Some(o) if o.0 == client && o.1.checked_add(1) == Some(left.end) => {}
                _ => return false,
            }
            if left.right_origin != right.right_origin {
                return false;
            }
            if k < doc_len && left.right != Some((client, right.clock)) {
                return false;
            }
            let (dl, dr) = (deleted_after(&left), deleted_after(&right));
            if dl == 2 || dr == 2 {
                return true;
            }
            if dl != dr {
                return false;
            }
            dl == 1 || left.kind == right.kind
        };
        // Index of the struct holding `clock` (clamped to the list).
        let index_of = |clock: u32| -> i64 {
            if clock < state {
                return est.txn.find_index(client, clock).map_or(0, |i| i as i64);
            }
            let j = own.partition_point(|&i| est.items[i].start <= clock);
            if j == 0 {
                doc_len as i64 - 1
            } else {
                (doc_len + j - 1) as i64
            }
        };

        // Where cleanup scans: [from, to] index intervals, the delete set's ones marked (yrs
        // drains there per item merge), and its start points.
        let last = total as i64 - 1;
        let mut spans: Vec<(i64, i64, bool)> = Vec::new();
        let mut starts: Vec<i64> = Vec::new();
        for &(clock, len) in ranges {
            let to = last.min(index_of(clock + len - 1) + 1);
            let from = 1.max(index_of(clock));
            if from > to {
                continue;
            }
            spans.push((from, to, true));
            starts.push(to);
        }
        if !own.is_empty() {
            spans.push((1.max(doc_len as i64), last, false));
            starts.push(last);
        }
        // The delete set's spans as sorted, disjoint index intervals.
        let mut ds_spans: Vec<(i64, i64)> = spans.iter().filter(|s| s.2).map(|s| (s.0, s.1)).collect();
        ds_spans.sort_unstable();
        let mut disjoint: Vec<(i64, i64)> = Vec::with_capacity(ds_spans.len());
        for (f, t) in ds_spans {
            match disjoint.last_mut() {
                Some(last) if f <= last.1 => last.1 = last.1.max(t),
                _ => disjoint.push((f, t)),
            }
        }
        spans.sort_by_key(|s| s.0);
        starts.sort_unstable();
        let in_ds_span = |k: i64| {
            let j = disjoint.partition_point(|s| s.0 <= k);
            j > 0 && disjoint[j - 1].1 >= k
        };
        let mut si = 0usize;
        let mut s = 0usize;
        while s < spans.len() {
            let from = spans[s].0;
            let mut to = spans[s].1;
            s += 1;
            while s < spans.len() && spans[s].0 <= to + 1 {
                to = to.max(spans[s].1);
                s += 1;
            }
            let mut merges_here = can_merge(from as usize);
            for k in from..=to {
                let merges_next = k < to && can_merge(k as usize + 1);
                while si < starts.len() && starts[si] < k {
                    si += 1;
                }
                let run_end = !merges_next || (si < starts.len() && starts[si] == k);
                // yrs's delete-set squash drains once per item merge; elsewhere once per run.
                let per_merge = merges_here && at(k as usize).item && in_ds_span(k);
                if merges_here && (run_end || per_merge) {
                    moves = moves.saturating_add(drain_moves(cap - 1 - k as u64));
                    if moves > max {
                        return moves;
                    }
                }
                merges_here = merges_next;
            }
        }
    }
    moves
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::ws::scan::v1w::{
        del_item, merge_back, merge_pairs, server_doc, siblings, str_item, two_frame, v1, ydoc, Built, Bytes, Section,
        SERVER_CLIENT as S,
    };
    use crate::ws::scan::{reduce, scan_update_v1, KnownDeletes};
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update};

    fn limits() -> Limits {
        Limits::from_config(&Config::from_lookup(|_| None).unwrap())
    }
    fn sv_of(d: &Doc) -> HashMap<u64, u32> {
        d.transact().state_vector().iter().map(|(c, k)| (c.get(), *k)).collect()
    }
    fn apply(d: &Doc, u: &[u8]) {
        d.transact_mut().apply_update(Update::decode_v1(u).unwrap()).unwrap()
    }
    fn blocks(d: &Doc, c: u64) -> usize {
        d.transact().client_len(c)
    }
    /// The doc a Built case measures against (base plus prelude), and its updates.
    fn prepared(b: Built) -> (Doc, Vec<Vec<u8>>) {
        b.prelude.iter().for_each(|p| apply(&b.base, p));
        (b.base, b.updates)
    }
    /// Scan, reduce against `doc` and estimate `frame` within `caps`.
    fn est_caps(doc: &Doc, frame: &[u8], caps: Caps) -> (CostReport, Moved) {
        let scanned = scan_update_v1(frame).expect("scannable");
        let reduced = reduce(&scanned, frame, &sv_of(doc), &KnownDeletes::default());
        run(&doc.transact(), &scanned, &reduced, caps)
    }
    fn est(doc: &Doc, frame: &[u8]) -> CostReport {
        est_caps(doc, frame, Caps::NONE).0
    }
    fn moved(doc: &Doc, frame: &[u8]) -> Moved {
        est_caps(doc, frame, Caps::NONE).1
    }
    fn dels(client: u64, ranges: &[(u64, u64)]) -> Vec<u8> {
        v1(&[], &[(client, ranges)])
    }
    /// A doc whose text is `n` structs "ab" of the server client, each typed at the front
    /// (clocks 2k, 2k + 1; none merge).
    fn pairs(n: usize) -> Doc {
        let doc = server_doc("");
        let t = doc.get_or_insert_text(TEXT_KEY);
        for _ in 0..n {
            t.insert(&mut doc.transact_mut(), 0, "ab");
        }
        doc
    }

    // MS:483-502: client 9's groups [L D] (sharing a right origin, neighbouring groups not),
    // then a tail of live items, in frames of at most 150k items.
    fn merge_group_frames(groups: u64, tail: u64) -> Vec<Vec<u8>> {
        let total = 2 * groups + tail;
        let right = move |i: u64| {
            let k = if i < 2 * groups { i / 2 } else { groups + (i - 2 * groups) };
            if k % 2 == 0 { Some((S, 5)) } else { None }
        };
        let mut frames = Vec::new();
        let mut from = 0;
        while from < total {
            let n = 150_000.min(total - from);
            let w = |b: &mut Bytes| {
                for i in from..from + n {
                    let o = if i == 0 { (S, 4) } else { (9, i - 1) };
                    if i < 2 * groups && i % 2 == 1 {
                        del_item(b, Some(o), right(i), 1);
                    } else {
                        str_item(b, Some(o), right(i), "a");
                    }
                }
            };
            frames.push(v1(&[(9, from, n, &w)], &[]));
            from += 150_000;
        }
        frames
    }

    // MS:558-572: n unmergeable items of client 9, then one range over all of them.
    fn wide_delete(n: u64) -> Built {
        let w = |b: &mut Bytes| {
            for i in 0..n {
                let o = if i == 0 { (S, 4) } else { (9, i - 1) };
                str_item(b, Some(o), if i % 2 == 1 { Some((S, 5)) } else { None }, "a");
            }
        };
        let prelude = vec![v1(&[(9, 0, n, &w)], &[])];
        Built { base: server_doc("Hello world"), prelude, updates: vec![dels(9, &[(0, n)])] }
    }

    // MS:309-316: two-char items at distinct places, and a delete set splitting each, in one frame.
    fn in_frame_delete_splits(n: u64) -> Built {
        let w = |b: &mut Bytes| (0..n).for_each(|i| str_item(b, Some((S, i)), Some((S, i + 1)), "ab"));
        let ranges: Vec<(u64, u64)> = (0..n).map(|i| (2 * i + 1, 1)).collect();
        let u = v1(&[(3, 0, n, &w)], &[(3, &ranges)]);
        Built { base: server_doc(&"a".repeat(n as usize + 1)), prelude: vec![], updates: vec![u] }
    }

    // tac:194 (counts only; the timing rows are WS-13's).
    #[test]
    fn catches_the_two_frame_sibling_attack() {
        let (doc, u) = prepared(two_frame(2_000));
        let e = est(&doc, &u[0]);
        assert!(e.integration_steps >= 2 * 2_000 * 1_999, "{e:?}");
        assert!(over(&e, &limits()));
    }

    // tac:217, the hand-built rows.
    #[test]
    fn delete_ranges_that_split_live_items() {
        let doc = server_doc("abcdef");
        // Deleting whole items moves nothing.
        assert_eq!(moved(&doc, &dels(S, &[(0, 6)])), Moved { list: 0, string: 0 });
        // Boundaries 1, 3, 4, 5 each split the only item: nothing follows it in the list; the
        // string term copies min(left, right) per cut, ascending (the delete set's order): 1 + 2 +
        // 1 + 1.
        assert_eq!(moved(&doc, &dels(S, &[(1, 2), (4, 1)])), Moved { list: 0, string: 5 });
        // Three items "ab": splitting the first two moves the 2 and 1 elements after them, and
        // adds 1 to the prefix count of the one chunk after each (EST-1).
        let three = pairs(3);
        assert_eq!(blocks(&three, S), 3);
        let list = 24 * 2 + CHUNK_ENTRY_BYTES + 24 + CHUNK_ENTRY_BYTES;
        assert_eq!(moved(&three, &dels(S, &[(1, 1), (3, 1)])), Moved { list, string: 1 + 1 });
        assert_eq!(est(&three, &dels(S, &[(1, 1), (3, 1)])).bytes_moved, list + 2);
    }

    // tac:264.
    #[test]
    fn stops_counting_steps_once_over() {
        let (doc, u) = prepared(two_frame(3_000));
        let (e, _) = est_caps(&doc, &u[0], Caps { steps: 10_000, bytes: 10, ..Caps::NONE });
        assert!(e.integration_steps > 10_000);
        assert!(e.integration_steps < 20_000, "{e:?}");
        assert_eq!((e.bytes_moved, e.covered, e.merge_moves), (0, 0, 0));
    }

    // tac:274-311: merge-backs are not counted (yrs has none); the pieces stay apart.
    #[test]
    fn a_bracketed_split_counts_nothing() {
        let doc = server_doc(&"x".repeat(6));
        let w = |b: &mut Bytes| {
            str_item(b, Some((S, 0)), Some((S, 1)), "a");
            str_item(b, Some((S, 2)), Some((S, 3)), "b");
        };
        let u = v1(&[(9, 0, 2, &w)], &[]);
        assert_eq!(est(&doc, &u).merge_moves, 0);
        apply(&doc, &u);
        assert_eq!(blocks(&doc, S), 3);
    }

    #[test]
    fn merge_back_4_leaves_5_blocks_and_counts_nothing() {
        let (doc, u) = prepared(merge_back(4));
        assert_eq!(blocks(&doc, S), 1);
        assert_eq!(est(&doc, &u[0]).merge_moves, 0);
        apply(&doc, &u[0]);
        assert_eq!(blocks(&doc, S), 5);
    }

    #[test]
    fn a_bracket_by_an_item_that_cannot_integrate_counts_nothing() {
        let doc = server_doc(&"x".repeat(6));
        let w = |b: &mut Bytes| str_item(b, Some((S, 1)), Some((S, 2)), "a");
        assert_eq!(est(&doc, &v1(&[(9, 5, 1, &w)], &[])).merge_moves, 0);
    }

    #[test]
    fn the_merge_back_shape_moves_no_merges_in_yrs() {
        for m in [20_000, 50_000] {
            let (doc, u) = prepared(merge_back(m));
            let e = est(&doc, &u[0]);
            assert_eq!(e.merge_moves, 0);
            assert!(e.merge_moves <= limits().max_merge_moves);
        }
    }

    // tac:313-355.
    fn covered_by(doc: &Doc, ds: &[(u64, u32, u32)]) -> u64 {
        let reduced = Reduced { new_ds: ds.to_vec(), ..Reduced::default() };
        run(&doc.transact(), &Scanned::default(), &reduced, Caps::NONE).0.covered
    }

    #[test]
    fn counts_the_doc_structs_each_range_covers_overlaps_once() {
        let doc = pairs(5);
        assert_eq!(blocks(&doc, S), 5);
        assert_eq!(covered_by(&doc, &[(S, 0, 10)]), 5);
        assert_eq!(covered_by(&doc, &[(S, 1, 2)]), 2);
        // Overlapping ranges (the scan refuses them; the estimator still counts once).
        assert_eq!(covered_by(&doc, &[(S, 0, 2), (S, 1, 3)]), 2);
        assert_eq!(covered_by(&doc, &[(S, 0, 1), (S, 4, 1)]), 2);
        assert_eq!(covered_by(&doc, &[(S, 100, 5)]), 0);
        assert_eq!(covered_by(&doc, &[(77, 0, 5)]), 0);
        assert_eq!(est(&doc, &dels(S, &[(0, 10)])).covered, 5);
    }

    #[test]
    fn counts_the_updates_own_items_after_the_docs() {
        let doc = server_doc("x");
        let items = |b: &mut Bytes| (0..3).for_each(|_| str_item(b, Some((S, 0)), None, "a"));
        let s: [Section<'_>; 1] = [(9, 0, 3, &items)];
        assert_eq!(est(&doc, &v1(&s, &[(9, &[(0, 3)])])).covered, 3);
        assert_eq!(est(&doc, &v1(&s, &[(9, &[(1, 1)])])).covered, 1);
    }

    #[test]
    fn refuses_over_max_covered_and_one_wide_range() {
        let doc = pairs(5);
        let e = est(&doc, &dels(S, &[(0, 10)]));
        let mut l = limits();
        l.max_covered = 5;
        assert!(!over(&e, &l));
        l.max_covered = 4;
        assert!(over(&e, &l));
        // One few-byte range over unmergeable items: counted per struct.
        let (doc, u) = prepared(wide_delete(20_000));
        let wide = est(&doc, &u[0]);
        assert_eq!(wide.covered, 20_000);
        l.max_covered = 19_999;
        assert!(over(&wide, &l));
        assert!(limits().max_covered >= 2 * 222_000);
    }

    // tac:357-394.
    #[test]
    fn counts_the_tail_after_each_merge_a_delete_range_allows() {
        let doc = server_doc("Hello world");
        merge_group_frames(2, 3).iter().for_each(|f| apply(&doc, f));
        assert_eq!(blocks(&doc, 9), 7);
        let u = dels(9, &[(0, 4)]);
        // Two merges at indices 1 and 3; the list may hold 7 + 2: tails 9 - 1 - 1 and 9 - 1 - 3,
        // each draining from the one chunk (EST-1: + 2 for the chunk after).
        assert_eq!(est(&doc, &u).merge_moves, (7 + 2) + (5 + 2));
        assert_eq!(drain_moves(7) + drain_moves(5), 16);
        apply(&doc, &u);
        assert_eq!(blocks(&doc, 9), 5);
    }

    #[test]
    fn counts_the_tail_after_each_merge_among_the_updates_own_items() {
        let (doc, u) = prepared(merge_pairs(4));
        // One merge before 2 elements, in the one chunk (EST-1: + 2 for the chunk after).
        assert_eq!(est(&doc, &u[0]).merge_moves, drain_moves(2));
        assert_eq!(drain_moves(2), 4);
        apply(&doc, &u[0]);
        assert_eq!(blocks(&doc, 9), 2);
    }

    #[test]
    fn counts_nothing_where_no_neighbours_can_merge() {
        let doc = pairs(3);
        assert_eq!(est(&doc, &dels(S, &[(2, 2)])).merge_moves, 0);
        assert_eq!(est(&server_doc("x"), &siblings(2, 1_000, (S, 0), None, 0)).merge_moves, 0);
    }

    // tac:460.
    #[test]
    fn stops_counting_merges_once_over() {
        let (doc, u) = prepared(merge_pairs(150_000));
        let (e, _) = est_caps(&doc, &u[0], Caps { merges: 1_000, ..Caps::NONE });
        assert!(e.merge_moves > 1_000);
        assert!(e.merge_moves < 1_000 + 150_000, "{e:?}");
    }

    // D-082.2 (supersedes D-064's list-term row): on the chunked block list inFrameDeleteSplits(50k)
    // is linear (36 ms in release) and under every limit, so it is applied.
    #[test]
    fn in_frame_delete_splits_50k_is_under_every_limit_and_applied() {
        let (doc, u) = prepared(in_frame_delete_splits(50_000));
        let (e, m) = est_caps(&doc, &u[0], Caps::NONE);
        let l = limits();
        assert!(m.list <= l.max_bytes_moved, "{m:?}");
        assert!(m.string < l.max_bytes_moved / 1_000, "{m:?}");
        assert!(e.new_structs <= l.max_new_structs && e.new_ranges <= l.max_new_ranges, "{e:?}");
        assert!(e.bytes_moved <= l.max_bytes_moved, "{e:?}");
        assert!(e.integration_steps <= l.max_integration_steps && e.covered <= l.max_covered, "{e:?}");
        assert!(e.merge_moves <= l.max_merge_moves, "{e:?}");
        assert!(!over(&e, &l), "{e:?}");
        apply(&doc, &u[0]);
        let text = doc.get_or_insert_text(TEXT_KEY);
        assert_eq!(text.get_string(&doc.transact()), "a".repeat(2 * 50_000 + 1));
    }

    // D-082.2: the list-term refusal moves to inFrameDeleteSplits(150k): its 150k splits of one
    // client's list estimate 5.6e9 bytes, over max_bytes_moved (4.9e9), with every other term under.
    #[test]
    fn in_frame_delete_splits_150k_is_over_by_the_list_term() {
        let (doc, u) = prepared(in_frame_delete_splits(150_000));
        let (e, m) = est_caps(&doc, &u[0], Caps::NONE);
        let l = limits();
        assert!(m.list > l.max_bytes_moved, "{m:?}");
        assert!(m.string < l.max_bytes_moved / 1_000, "{m:?}");
        assert!(over(&e, &l));
        assert!(e.new_structs <= l.max_new_structs && e.new_ranges <= l.max_new_ranges, "{e:?}");
        assert!(e.integration_steps <= l.max_integration_steps && e.covered <= l.max_covered, "{e:?}");
        assert!(e.merge_moves <= l.max_merge_moves, "{e:?}");
    }

    // MS:283-288: one server item of 2n + 10 chars, and one delete range per second char.
    fn delete_splits(n: u64) -> Built {
        let ranges: Vec<(u64, u64)> = (0..n).map(|i| (2 * i + 1, 1)).collect();
        Built { base: server_doc(&"a".repeat(2 * n as usize + 10)), prelude: vec![], updates: vec![dels(S, &ranges)] }
    }

    // D-066.1: the string term is linear (about 2 bytes a range, far under max_bytes_moved), but
    // deleteSplits(500k) has 500k new ranges, over max_new_ranges (250k): admit refuses it by count.
    #[test]
    fn delete_splits_500k_is_refused_by_range_count_with_a_linear_string_term() {
        let n = 500_000;
        let (doc, u) = prepared(delete_splits(n));
        let (e, m) = est_caps(&doc, &u[0], Caps::NONE);
        let l = limits();
        assert!(e.bytes_moved >= n, "{e:?}");
        assert!(e.bytes_moved <= 4 * n, "bytes moved linear in the range count: {e:?} {m:?}");
        assert!(e.bytes_moved * 1_000 < l.max_bytes_moved, "{e:?}");
        assert_eq!(e.new_ranges, n);
        assert!(e.new_ranges > l.max_new_ranges, "{e:?} vs max_new_ranges {}", l.max_new_ranges);
        assert!(over(&e, &l), "{e:?}");
    }

    // D-066.1: a deleteSplits frame under the count cap is under every limit.
    #[test]
    fn delete_splits_100k_is_under_every_limit() {
        let n = 100_000;
        let (doc, u) = prepared(delete_splits(n));
        let (e, _m) = est_caps(&doc, &u[0], Caps::NONE);
        let l = limits();
        assert_eq!(e.new_ranges, n);
        assert!(e.new_ranges <= l.max_new_ranges, "{e:?}");
        assert!(e.integration_steps <= l.max_integration_steps, "{e:?}");
        assert!(e.covered <= l.max_covered, "{e:?}");
        assert!(e.merge_moves <= l.max_merge_moves, "{e:?}");
        assert!(!over(&e, &l), "{e:?}");
    }

    // An honest tab's typing frame is far under every limit.
    #[test]
    fn an_honest_typing_frame_is_well_under() {
        let doc = server_doc("Hello world, this is a document.");
        let tab = ydoc(77);
        apply(&tab, &doc.transact().encode_state_as_update_v1(&StateVector::default()));
        let before = tab.transact().state_vector();
        let t = tab.get_or_insert_text(TEXT_KEY);
        for (k, ch) in "typed".chars().enumerate() {
            t.insert(&mut tab.transact_mut(), 6 + k as u32, &ch.to_string());
        }
        t.remove_range(&mut tab.transact_mut(), 20, 3);
        let u = tab.transact().encode_state_as_update_v1(&before);
        let e = est(&doc, &u);
        let l = limits();
        assert!(e.integration_steps * 1_000 < l.max_integration_steps, "{e:?}");
        assert!(e.bytes_moved * 1_000 < l.max_bytes_moved, "{e:?}");
        assert!(e.covered * 1_000 < l.max_covered, "{e:?}");
        assert!(e.merge_moves * 1_000 < l.max_merge_moves, "{e:?}");
        assert!(!over(&e, &l));
    }

    // EST-1: on the chunked list a split moves at most CHUNK_MAX elements, whatever the tail.
    #[test]
    fn the_list_term_is_bounded_per_split() {
        assert_eq!(list_split_bytes(0), 0);
        assert_eq!(list_split_bytes(1), 24 + CHUNK_ENTRY_BYTES);
        assert_eq!(list_split_bytes(1_000_000), 24 * 1_024 + CHUNK_ENTRY_BYTES * 3_907);
        assert_eq!(drain_moves(1_000_000), 1_024 + 2 * 3_907);
        // inFrameDeleteSplits(50k): 50k splits of client 3's list, linear in the cut count.
        let (doc, u) = prepared(in_frame_delete_splits(50_000));
        let m = moved(&doc, &u[0]);
        assert!(m.list <= 50_000 * list_split_bytes(50_000), "{m:?}");
    }

    /// A fresh 1 MB doc (one server block, "foo" at 96 + 100 k) and one frame of client 77 that
    /// replaces the first `n` "foo" with "barbaz", written last-to-first or first-to-last
    /// (the handover's paste_replace; shapes.ts freshReplaceAll). As Yjs writes it, each
    /// "barbaz" goes after the deleted "foo": origin p + 2, right origin p + 3.
    fn fresh_replace_all(n: u64, descending: bool) -> (Doc, Vec<u8>) {
        let line = format!("{}foo{}", "a".repeat(96), "a");
        let doc = server_doc(&line.repeat(10_000));
        let at: Vec<u64> = (0..n).map(|k| 96 + 100 * k).collect();
        let order: Vec<u64> = if descending { at.iter().rev().copied().collect() } else { at.clone() };
        let w = |b: &mut Bytes| order.iter().for_each(|&p| str_item(b, Some((S, p + 2)), Some((S, p + 3)), "barbaz"));
        let ranges: Vec<(u64, u64)> = at.iter().map(|&p| (p, 3)).collect();
        let u = v1(&[(77, 0, n, &w)], &[(S, &ranges)]);
        (doc, u)
    }

    // EST-1 after the split-offset patch: split_str no longer walks from the block start, so a
    // replace-all over one long block is cheap in either order (10 ms) and under every limit.
    #[test]
    fn a_replace_all_over_one_long_block_is_under_in_either_order() {
        let l = limits();
        for descending in [true, false] {
            let (doc, u) = fresh_replace_all(10_000, descending);
            let e = est(&doc, &u);
            // D-098 (X8): the list term now counts the pieces the frame's own earlier cuts made
            // (2.6e8 first-to-last, 5.0e8 last-to-first, 6-12 ms at the bytes-moved k, against
            // the 10 ms apply); the 20× margin of EST-1 rested on their being left out.
            assert!(e.bytes_moved * 8 < l.max_bytes_moved, "{descending} {e:?}");
            assert!(!over(&e, &l), "{descending} {e:?}");
        }
    }

    #[test]
    fn the_order_factor_is_the_bit_length() {
        let want = |n: u64| (n as f64 + 1.0).log2().ceil() as u64;
        for n in 0..=4_096 {
            assert_eq!(order_factor(n), want(n), "{n}");
        }
    }

    /// The bytes yrs copies when it makes `order`'s cuts in a block [0, len) of `per_unit`-byte
    /// units: each cut copies the smaller side of the piece holding it (D-047). With the
    /// split-offset patch the offset walk is 0 for ASCII and at most that side otherwise, so walk
    /// plus copy is at most twice this; the bytes-moved k is fitted on the rows that walk.
    fn actual_split_bytes(len: u32, order: &[u32], per_unit: u64) -> u64 {
        let mut made = std::collections::BTreeSet::new();
        let mut total = 0u64;
        for &c in order {
            if c == 0 || c >= len || !made.insert(c) {
                continue;
            }
            let from = made.range(..c).next_back().copied().unwrap_or(0);
            let to = made.range(c + 1..).next().copied().unwrap_or(len);
            total += u64::from((c - from).min(to - c)) * per_unit;
        }
        total
    }

    /// The string term's formula for one block of one-unit characters, as `bytes_moved`
    /// computes it (with D-098's walk weight when they are non-ASCII, `per_unit` > 1).
    fn string_term(len: u32, cuts: &[u32], per_unit: u64) -> u64 {
        let walk = if per_unit > 1 { 1 + WALK_WEIGHT } else { 1 };
        copy_term(len, cuts, per_unit) * walk
    }

    /// The copy part of the string term (EST-1's formula, before D-098's walk weight).
    fn copy_term(len: u32, cuts: &[u32], per_unit: u64) -> u64 {
        let mut list: Vec<u32> = cuts.iter().copied().filter(|&c| c > 0 && c < len).collect();
        list.sort_unstable();
        list.dedup();
        let (mut piece, mut sum) = (0u32, 0u64);
        for &c in &list {
            sum += u64::from((c - piece).min(len - c));
            piece = c;
        }
        sum * per_unit * order_factor(list.len() as u64)
    }

    /// `n` cut points `spacing` apart, in bisecting order (the middle first, then each half's).
    fn bisecting(n: u32, spacing: u32) -> Vec<u32> {
        let mut out = Vec::new();
        let mut queue = std::collections::VecDeque::from([(1u32, n)]);
        while let Some((lo, hi)) = queue.pop_front() {
            if lo > hi {
                continue;
            }
            let mid = lo + (hi - lo) / 2;
            out.push(mid * spacing);
            queue.push_back((lo, mid.saturating_sub(1)));
            queue.push_back((mid + 1, hi));
        }
        out
    }

    // MS-style shape (shapes.ts bisectingOriginSplits): one server block of `spacing` × (n + 1)
    // chars `ch`, and one frame of n one-char items whose origins cut it in bisecting order.
    fn bisecting_origin_splits(n: u32, spacing: u32, ch: &str) -> (Doc, Vec<u8>) {
        let doc = server_doc(&ch.repeat((spacing * (n + 1)) as usize));
        let at = bisecting(n, spacing);
        let w = |b: &mut Bytes| at.iter().for_each(|&p| str_item(b, Some((S, u64::from(p) - 1)), Some((S, u64::from(p))), "a"));
        (doc, v1(&[(4, 0, u64::from(n), &w)], &[]))
    }

    // EST-1: Σ min(left, right) assumes ascending cuts; in a bisecting order every cut copies
    // about half its piece. × ⌈log₂(cuts + 1)⌉ the term bounds what yrs copies, in the
    // estimator and on the bisecting fixture (ASCII and 2-byte text).
    #[test]
    fn the_string_term_bounds_a_bisecting_order() {
        for (ch, per_unit) in [("a", 1u64), ("é", 2)] {
            let (n, spacing) = (20_000u32, 20u32);
            let len = spacing * (n + 1);
            let order = bisecting(n, spacing);
            let actual = actual_split_bytes(len, &order, per_unit);
            let ascending = actual_split_bytes(len, &{ let mut a = order.clone(); a.sort_unstable(); a }, per_unit);
            // Without the factor the term would undercount this order several times over.
            assert!(actual > 4 * ascending, "{ch}: {actual} vs ascending {ascending}");
            let (doc, u) = bisecting_origin_splits(n, spacing, ch);
            let m = moved(&doc, &u);
            assert_eq!(m.string, string_term(len, &order, per_unit), "{ch}");
            assert!(m.string >= actual, "{ch}: estimate {} < actual {actual}", m.string);
            apply(&doc, &u);
            assert_eq!(blocks(&doc, S), n as usize + 1, "{ch}");
        }
    }

    // The same bound for any order: random origin cuts in random orders, then random delete-set
    // cuts ascending (as yrs makes them), never over `split_units`.
    #[test]
    fn the_string_term_bounds_random_orders() {
        let mut x = 0x2545_f491_4f6c_dd1du64;
        let mut next = |m: u32| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x % u64::from(m)) as u32
        };
        for round in 0..3_000 {
            let len = 2 + next(5_000);
            let n = next(200);
            let mut origins: Vec<u32> = (0..n).map(|_| 1 + next(len - 1)).collect();
            if round % 3 == 0 {
                origins.sort_unstable();
                let mid = origins.len() / 2;
                origins.rotate_left(mid);
            }
            let mut dels: Vec<u32> = (0..next(100)).map(|_| 1 + next(len - 1)).collect();
            let mut order = origins.clone();
            dels.sort_unstable();
            order.extend(dels.iter().copied());
            let actual = actual_split_bytes(len, &order, 1);
            assert!(split_units(0, len, &origins, &dels) >= actual, "round {round}: {len} {origins:?} {dels:?}");
            if dels.is_empty() {
                assert_eq!(split_units(0, len, &origins, &dels), string_term(len, &origins, 1), "round {round}");
            }
        }
    }

    // ── Round-3 review shapes (D-098; ws-review-round3-ecc540b.md, shapes.ts) ──────────────

    /// Every limit `e` passes, by name.
    fn over_which(e: &CostReport, l: &Limits) -> Vec<&'static str> {
        let mut v = Vec::new();
        if e.new_structs > l.max_new_structs {
            v.push("new_structs");
        }
        if e.new_ranges > l.max_new_ranges {
            v.push("new_ranges");
        }
        if e.integration_steps > l.max_integration_steps {
            v.push("integration_steps");
        }
        if e.bytes_moved > l.max_bytes_moved {
            v.push("bytes_moved");
        }
        if e.covered > l.max_covered {
            v.push("covered");
        }
        if e.merge_moves > l.max_merge_moves {
            v.push("merge_moves");
        }
        v
    }

    /// X7 (shapes.ts multiBlockBisect): `blocks` server blocks of `spacing` × (n + 1) chars `ch`
    /// each (typed at the front, so none merge), and one frame of client 4 whose n one-char items
    /// per block cut it in bisecting order, block after block.
    fn multi_block_bisect(blocks: u32, n: u32, spacing: u32, ch: &str) -> (Doc, Vec<u8>) {
        let doc = server_doc("");
        let t = doc.get_or_insert_text(TEXT_KEY);
        let len = spacing * (n + 1);
        let block = ch.repeat(len as usize);
        for _ in 0..blocks {
            t.insert(&mut doc.transact_mut(), 0, &block);
        }
        let at = bisecting(n, spacing);
        let w = |b: &mut Bytes| {
            for k in 0..blocks {
                let base = u64::from(k * len);
                at.iter().for_each(|&p| str_item(b, Some((S, base + u64::from(p) - 1)), Some((S, base + u64::from(p))), "a"));
            }
        };
        (doc, v1(&[(4, 0, u64::from(blocks * n), &w)], &[]))
    }

    // X7: about 84 MB of 2-byte text in 10 blocks, 15k bisecting cuts each (150k items). The
    // review puts its walk at about 0.47 s against a 29 ms estimate; the walk weight refuses it
    // by the string term alone.
    #[test]
    fn r3_x7_a_non_ascii_multi_block_bisect_is_refused_by_the_walk_weight() {
        let (doc, u) = multi_block_bisect(10, 15_000, 280, "é");
        assert_eq!(blocks(&doc, S), 10);
        let (e, m) = est_caps(&doc, &u, Caps::NONE);
        let l = limits();
        assert_eq!(e.new_structs, 150_000);
        assert!(m.string > l.max_bytes_moved, "{m:?}");
        assert!(over(&e, &l), "{e:?} {m:?}");
        // The same shape in ASCII walks nothing (O(1) offsets): its string term is far under.
        let (doc, u) = multi_block_bisect(2, 15_000, 280, "a");
        let m = moved(&doc, &u);
        assert!(m.string * 10 < l.max_bytes_moved, "{m:?}");
    }

    /// X8: a fresh doc of one server block; one frame of `n` items of client 4 cutting its upper
    /// part last-to-first (descendingOriginSplits) and `r` one-char delete ranges in its lower part.
    fn own_splits_then_ranges(n: u64, r: u64) -> (Doc, Vec<u8>) {
        let base = 2 * r;
        let doc = server_doc(&"a".repeat((base + 2 * n + 2) as usize));
        let w = |b: &mut Bytes| {
            for i in 0..n {
                let at = base + 2 * (n - i);
                str_item(b, Some((S, at)), Some((S, at + 1)), "a");
            }
        };
        let ranges: Vec<(u64, u64)> = (0..r).map(|j| (2 * j + 1, 1)).collect();
        (doc, v1(&[(4, 0, n, &w)], &[(S, &ranges)]))
    }

    // X8: the frame's own earlier splits are in the list when a later cut inserts before them.
    #[test]
    fn r3_x8_the_list_term_counts_the_frames_own_earlier_splits() {
        // Three descending cuts of one block (tail 0 before the frame): the second moves the one
        // piece the first made, the third the two.
        let (doc, u) = own_splits_then_ranges(3, 0);
        let want = list_split_bytes(0) + list_split_bytes(1) + list_split_bytes(2);
        assert_eq!(moved(&doc, &u).list, want);
        // Ascending cuts each insert after every earlier one: nothing more.
        let doc = server_doc(&"a".repeat(10));
        let w = |b: &mut Bytes| (0..3u64).for_each(|i| str_item(b, Some((S, 2 * i + 2)), Some((S, 2 * i + 3)), "a"));
        assert_eq!(moved(&doc, &v1(&[(4, 0, 3, &w)], &[])).list, 0);
        // The review's shape: 150k descending cuts, then 250k ranges below all of them.
        let (doc, u) = own_splits_then_ranges(150_000, 250_000);
        let (e, m) = est_caps(&doc, &u, Caps::NONE);
        let l = limits();
        assert!(e.new_structs <= l.max_new_structs && e.new_ranges <= l.max_new_ranges, "{e:?}");
        assert!(m.list > l.max_bytes_moved, "{m:?}");
        assert!(over(&e, &l), "{e:?}");
    }

    /// X0 (review_merge_run_cost): k one-char items of client 9, item 0 after (S, 4), item j after
    /// (9, j − 1), all with right origin (S, 5): one run yrs squashes with quadratic copying.
    fn chained_run(k: u64) -> (Doc, Vec<u8>) {
        let w = |b: &mut Bytes| {
            for j in 0..k {
                let o = if j == 0 { (S, 4) } else { (9, j - 1) };
                str_item(b, Some(o), Some((S, 5)), "x");
            }
        };
        (server_doc("Hello world"), v1(&[(9, 0, k, &w)], &[]))
    }

    // X0 (INTERIM(D-098)): the review's 40k run (133 ms, 1.11 GB) and the 150k one are refused.
    #[test]
    fn r3_x0_a_chained_one_char_run_is_refused() {
        let l = limits();
        for k in [40_000u64, 150_000] {
            let (doc, u) = chained_run(k);
            let e = est(&doc, &u);
            assert!(over(&e, &l), "k={k}: {e:?}");
            assert_eq!(over_which(&e, &l), vec!["bytes_moved"], "k={k}: {e:?}");
        }
        // A short run is far under.
        let (doc, u) = chained_run(100);
        assert!(est(&doc, &u).bytes_moved * 1_000 < l.max_bytes_moved);
    }

    /// X4 (review_surrogate_cuts_cost): one server block of `chars` emoji, and a delete set with
    /// ranges (4j + 1, 2): both ends of each fall inside a surrogate pair.
    fn surrogate_cuts(chars: usize, ranges: u64) -> (Doc, Vec<u8>) {
        let r: Vec<(u64, u64)> = (0..ranges).map(|j| (4 * j + 1, 2)).collect();
        (server_doc(&"\u{1F600}".repeat(chars)), dels(S, &r))
    }

    // X4 (INTERIM(D-098)): 1,000 ranges (233 ms in the review) and 2,000 (about 0.47 s) are
    // refused; the same ranges at even offsets (between pairs) are far under.
    #[test]
    fn r3_x4_cuts_inside_surrogate_pairs_are_refused() {
        let l = limits();
        for ranges in [1_000u64, 2_000] {
            let (doc, u) = surrogate_cuts(500_000, ranges);
            let e = est(&doc, &u);
            assert!(over(&e, &l), "{ranges}: {e:?}");
            assert_eq!(over_which(&e, &l), vec!["bytes_moved"], "{ranges}: {e:?}");
        }
        let even: Vec<(u64, u64)> = (0..2_000u64).map(|j| (4 * j + 2, 2)).collect();
        let doc = server_doc(&"\u{1F600}".repeat(500_000));
        assert!(est(&doc, &dels(S, &even)).bytes_moved * 1_000 < l.max_bytes_moved);
    }

    // The estimate reads main and never changes it.
    #[test]
    fn estimating_does_not_mutate_the_document() {
        let (doc, u) = prepared(in_frame_delete_splits(1_000));
        let enc = |d: &Doc| d.transact().encode_state_as_update_v1(&StateVector::default());
        let before = (enc(&doc), blocks(&doc, S));
        let scanned = scan_update_v1(&u[0]).unwrap();
        let reduced = reduce(&scanned, &u[0], &sv_of(&doc), &KnownDeletes::default());
        let a = estimate(&doc.transact(), &scanned, &reduced);
        let b = estimate_within(&doc.transact(), &scanned, &reduced, &limits());
        assert_eq!((enc(&doc), blocks(&doc, S)), before);
        assert_eq!(a.integration_steps, b.integration_steps);
        assert_eq!((a.new_structs, a.new_ranges), (1_000, 1_000));
    }
}
