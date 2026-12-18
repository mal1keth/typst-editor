//! Read-only views of a document's block store (local patch, D-053).
//!
//! Lets a caller estimate the cost of an update before applying it: how many blocks each
//! client has, where a clock falls, and each block's length and string size. Nothing here
//! mutates the store; no block is split or merged.

use crate::block::{Block, ItemContent};
use crate::block_store::ClientBlockList;
use crate::{ClientID, ReadTxn, ID};

/// Client `c`'s block list. A value outside the 53-bit client range names no client.
fn client_list<T: ReadTxn>(txn: &T, c: u64) -> Option<&ClientBlockList> {
    if c >> 53 != 0 {
        return None;
    }
    txn.store().blocks.get_client(&ClientID::new(c))
}

/// One block of a client's block list, as seen by [Inspect::block_at].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlockInfo {
    /// The block's first clock.
    pub clock: u32,
    /// The block's length in clock units (Yjs elements).
    pub len: u32,
    /// The UTF-8 byte length of the block's string content; 0 when `string` is false.
    pub utf8_len: u32,
    /// The block is a deleted item or a GC block.
    pub deleted: bool,
    /// The block is an item whose content is a string (`ItemContent::String`).
    pub string: bool,
    /// The block is a GC block (`Block::GC`); `deleted` stays true.
    pub gc: bool,
    /// The item's origin id; `None` for a GC block or an item without one.
    pub origin: Option<(u64, u32)>,
    /// The item's right-origin id; `None` for a GC block or an item without one.
    pub right_origin: Option<(u64, u32)>,
    /// The id of `Item::right`, the item's current right neighbour; `None` for a GC block or
    /// when it has none.
    pub right: Option<(u64, u32)>,
}

fn id_pair(id: &ID) -> (u64, u32) {
    (id.client.get(), id.clock)
}

/// Read-only block-store queries, available on every read transaction.
pub trait Inspect {
    /// The number of blocks client `c` has (0 for an unknown client).
    fn client_len(&self, c: u64) -> usize;
    /// The index in client `c`'s block list of the block that holds `clock`, or `None` when the
    /// client is unknown or `clock` is at or past its state-vector clock.
    fn find_index(&self, c: u64, clock: u32) -> Option<usize>;
    /// The block at index `i` of client `c`'s block list.
    fn block_at(&self, c: u64, i: usize) -> Option<BlockInfo>;
    /// The number of blocks of every client together.
    fn total_blocks(&self) -> u64;
    /// The id of the first item of the root type `name`, or `None` when the type is unknown or
    /// empty.
    fn root_start(&self, name: &str) -> Option<(u64, u32)>;
}

impl<T: ReadTxn> Inspect for T {
    fn client_len(&self, c: u64) -> usize {
        client_list(self, c).map_or(0, |list| list.len())
    }

    fn find_index(&self, c: u64, clock: u32) -> Option<usize> {
        let list = client_list(self, c)?;
        let n = list.len();
        if n == 0 || clock >= list.clock() {
            return None;
        }
        // Blocks are contiguous and sorted by clock: the first block whose next clock is past
        // `clock` holds it.
        let (mut lo, mut hi) = (0usize, n);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let next = list.get(mid)?.as_ref().next_clock();
            if next <= clock {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let block = list.get(lo)?.as_ref();
        (block.clock_start() <= clock).then_some(lo)
    }

    fn block_at(&self, c: u64, i: usize) -> Option<BlockInfo> {
        let list = client_list(self, c)?;
        let block = list.get(i)?.as_ref();
        let (origin, right_origin, right) = match block {
            Block::Item(item) => (
                item.origin.as_ref().map(id_pair),
                item.right_origin.as_ref().map(id_pair),
                item.right.as_deref().map(|r| id_pair(r.id())),
            ),
            _ => (None, None, None),
        };
        let (string, utf8_len) = match block {
            Block::Item(item) => match &item.content {
                ItemContent::String(s) => (true, s.as_str().len() as u32),
                _ => (false, 0),
            },
            _ => (false, 0),
        };
        Some(BlockInfo {
            clock: block.clock_start(),
            len: block.len(),
            utf8_len,
            deleted: block.is_deleted(),
            string,
            gc: matches!(block, Block::GC(_)),
            origin,
            right_origin,
            right,
        })
    }

    fn total_blocks(&self) -> u64 {
        self.store().blocks.iter().map(|(_, list)| list.len() as u64).sum()
    }

    fn root_start(&self, name: &str) -> Option<(u64, u32)> {
        let branch = self.store().types.get(name)?;
        branch.start.as_deref().map(|item| id_pair(item.id()))
    }
}

#[cfg(test)]
mod test {
    use super::{BlockInfo, Inspect};
    use crate::updates::decoder::Decode;
    use crate::{ClientID, Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

    fn doc(client: u64) -> Doc {
        Doc::with_options(Options {
            client_id: ClientID::new(client),
            skip_gc: true,
            offset_kind: OffsetKind::Utf16,
            ..Options::default()
        })
    }

    #[test]
    fn empty_and_unknown_client() {
        let d = doc(1);
        let txn = d.transact();
        assert_eq!(txn.total_blocks(), 0);
        assert_eq!(txn.client_len(u64::MAX), 0);
        assert_eq!(txn.find_index(u64::MAX, 0), None);
        assert_eq!(txn.client_len(1), 0);
        assert_eq!(txn.find_index(1, 0), None);
        assert_eq!(txn.block_at(1, 0), None);
    }

    #[test]
    fn blocks_lengths_and_find_index() {
        let d = doc(7);
        let text = d.get_or_insert_text("content");
        {
            let mut txn = d.transact_mut();
            text.insert(&mut txn, 0, "héllo world"); // 11 chars, 12 bytes
        }
        {
            let mut txn = d.transact_mut();
            text.remove_range(&mut txn, 2, 3); // splits the block: [0,2) [2,5) [5,11)
        }
        let txn = d.transact();
        assert_eq!(txn.client_len(7), 3);
        assert_eq!(txn.total_blocks(), 3);
        assert_eq!(
            txn.block_at(7, 0),
            Some(BlockInfo {
                clock: 0,
                len: 2,
                utf8_len: 3,
                deleted: false,
                string: true,
                gc: false,
                origin: None,
                right_origin: None,
                right: Some((7, 2)),
            })
        );
        let mid = txn.block_at(7, 1).unwrap();
        assert_eq!((mid.clock, mid.len, mid.deleted), (2, 3, true));
        assert_eq!(
            txn.block_at(7, 2),
            Some(BlockInfo {
                clock: 5,
                len: 6,
                utf8_len: 6,
                deleted: false,
                string: true,
                gc: false,
                origin: Some((7, 4)),
                right_origin: None,
                right: None,
            })
        );
        assert_eq!(txn.block_at(7, 3), None);
        let expect = [0, 0, 1, 1, 1, 2, 2, 2, 2, 2, 2];
        for (clock, idx) in expect.iter().enumerate() {
            assert_eq!(txn.find_index(7, clock as u32), Some(*idx), "clock {clock}");
        }
        assert_eq!(txn.find_index(7, 11), None);
        assert_eq!(txn.find_index(7, u32::MAX), None);
        assert_eq!(txn.find_index(8, 0), None);
    }

    #[test]
    fn inspect_does_not_mutate() {
        let d = doc(3);
        let text = d.get_or_insert_text("content");
        {
            let mut txn = d.transact_mut();
            text.insert(&mut txn, 0, "abc");
            text.insert(&mut txn, 3, "def");
        }
        let before = d.transact().encode_state_as_update_v1(&StateVector::default());
        {
            let txn = d.transact();
            for clock in 0..6 {
                txn.find_index(3, clock);
            }
            txn.block_at(3, 0);
            txn.total_blocks();
        }
        let after = d.transact().encode_state_as_update_v1(&StateVector::default());
        assert_eq!(before, after);
        assert_eq!(text.get_string(&d.transact()), "abcdef");
    }

    #[test]
    fn several_clients_and_non_string_blocks() {
        let a = doc(1);
        let b = doc(2);
        let ta = a.get_or_insert_text("content");
        let tb = b.get_or_insert_text("content");
        ta.insert(&mut a.transact_mut(), 0, "aa");
        tb.insert(&mut b.transact_mut(), 0, "bbb");
        let ub = b.transact().encode_state_as_update_v1(&StateVector::default());
        a.transact_mut().apply_update(Update::decode_v1(&ub).unwrap()).unwrap();
        let txn = a.transact();
        assert_eq!(txn.total_blocks(), 2);
        assert_eq!(txn.client_len(1), 1);
        assert_eq!(txn.client_len(2), 1);
        assert_eq!(txn.block_at(2, 0).unwrap().len, 3);
        drop(txn);

        let c = Doc::with_client_id(5);
        let map = c.get_or_insert_map("m");
        crate::Map::insert(&map, &mut c.transact_mut(), "k", 1);
        let info = c.transact().block_at(5, 0).unwrap();
        assert!(!info.string);
        assert_eq!(info.utf8_len, 0);
    }

    #[test]
    fn clear_pending_drops_pending_structs_and_deletes() {
        let src = doc(9);
        let text = src.get_or_insert_text("content");
        text.insert(&mut src.transact_mut(), 0, "abc");
        let sv1 = src.transact().state_vector();
        text.insert(&mut src.transact_mut(), 3, "def");
        text.remove_range(&mut src.transact_mut(), 0, 1);
        // Only the second half: depends on structs the target does not have.
        let tail = src.transact().encode_state_as_update_v1(&sv1);

        let dst = doc(10);
        let dtext = dst.get_or_insert_text("content");
        {
            let mut txn = dst.transact_mut();
            txn.apply_update(Update::decode_v1(&tail).unwrap()).unwrap();
            assert!(txn.has_missing_updates());
            txn.clear_pending();
            assert!(!txn.has_missing_updates());
            assert!(txn.store().pending.is_none());
            assert!(txn.store().pending_ds.is_none());
        }
        let txn = dst.transact();
        assert!(!txn.has_missing_updates());
        assert_eq!(dtext.get_string(&txn), "");
        assert_eq!(txn.total_blocks(), 0);
        // The full state now carries nothing of the dropped update.
        let empty = Doc::new().transact().encode_state_as_update_v1(&StateVector::default());
        assert_eq!(txn.encode_state_as_update_v1(&StateVector::default()), empty);
    }

    #[test]
    fn clear_pending_keeps_integrated_state() {
        let d = doc(4);
        let text = d.get_or_insert_text("content");
        text.insert(&mut d.transact_mut(), 0, "keep");
        let mut txn = d.transact_mut();
        txn.clear_pending();
        assert_eq!(text.get_string(&txn), "keep");
        assert_eq!(txn.total_blocks(), 1);
    }

    #[test]
    fn origins_right_and_root_start() {
        let d = doc(6);
        let text = d.get_or_insert_text("content");
        assert_eq!(d.transact().root_start("content"), None);
        assert_eq!(d.transact().root_start("nope"), None);
        text.insert(&mut d.transact_mut(), 0, "ac");
        text.insert(&mut d.transact_mut(), 1, "b"); // between a and c: origin a, right-origin c
        let txn = d.transact();
        // Blocks: [a (0..1)] [c (1..2)] [b (2..3)]; text order a b c.
        assert_eq!(txn.client_len(6), 3);
        let a = txn.block_at(6, 0).unwrap();
        let c = txn.block_at(6, 1).unwrap();
        let b = txn.block_at(6, 2).unwrap();
        assert_eq!((a.origin, a.right_origin, a.right), (None, None, Some((6, 2))));
        assert_eq!((c.origin, c.right_origin, c.right), (Some((6, 0)), None, None));
        assert_eq!((b.origin, b.right_origin, b.right), (Some((6, 0)), Some((6, 1)), Some((6, 1))));
        assert!(!a.gc && !b.gc && !c.gc);
        assert_eq!(txn.root_start("content"), Some((6, 0)));
        assert_eq!(txn.root_start("other"), None);
    }

    #[test]
    fn root_start_follows_a_leading_insert() {
        let d = doc(2);
        let text = d.get_or_insert_text("content");
        text.insert(&mut d.transact_mut(), 0, "b");
        text.insert(&mut d.transact_mut(), 0, "a");
        assert_eq!(d.transact().root_start("content"), Some((2, 1)));
    }

    #[test]
    fn gc_block_reports_gc_and_no_ids() {
        // One GC struct: client 5, clock 0, length 3, empty delete set.
        let update = [1u8, 1, 5, 0, 0, 3, 0];
        let d = doc(1);
        d.transact_mut().apply_update(Update::decode_v1(&update).unwrap()).unwrap();
        let txn = d.transact();
        assert_eq!(txn.client_len(5), 1);
        assert_eq!(
            txn.block_at(5, 0),
            Some(BlockInfo {
                clock: 0,
                len: 3,
                utf8_len: 0,
                deleted: true,
                string: false,
                gc: true,
                origin: None,
                right_origin: None,
                right: None,
            })
        );
    }

    #[test]
    fn non_gc_deleted_block_is_not_gc() {
        let d = doc(8);
        let text = d.get_or_insert_text("content");
        text.insert(&mut d.transact_mut(), 0, "xyz");
        text.remove_range(&mut d.transact_mut(), 0, 3);
        let info = d.transact().block_at(8, 0).unwrap();
        assert!(info.deleted && !info.gc);
    }
}
