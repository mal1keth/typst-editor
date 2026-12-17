# YP-2b: Review fixes for the yrs split patch (capacity, clone, guard test, hash provenance, size)

Read D-047 and YP-2's commit f481e51 (the patch). An independent review found:

1. **Capacity is never released after a truncate** (important). In the right-is-smaller branch,
   `string.content.truncate(cut)` keeps the whole allocation, and `compact_if_sparse` doesn't fire
   because `start == 0`. Backspacing a pasted 1 MiB block leaves a few live bytes in a 1 MiB buffer.
   Pristine yrs re-allocated at exact size on every split. Fix: extend the compaction test to
   capacity. When the live length × 2 < `content.capacity()` and the string is on the heap, re-store
   the live bytes at exact size, which also resets `start` to 0. Apply the same check after either
   branch. Keep the amortised bound: each compaction at least halves the capacity, so the copies
   total O(original bytes). State this argument in a comment.
2. **Clone copies the dead prefix.** Implement `Clone` by hand: the clone holds only the live bytes,
   with start 0 and exact size.
3. **No guard against the quadratic path coming back.** Add a deterministic, white-box test:
   - split a 1 MiB heap string at a small offset; the right side's buffer pointer must equal the
     original buffer pointer (no copy), and the left side must be a new small allocation;
   - split at `len - 1`; the left side keeps the buffer and the right side is new;
   - a backspace loop of 1,000 splits from the end of a 64 KiB string must leave `capacity <= 2 ×
     max(live, 8)`.
   No timing assertions.
4. **Prove the pinned hash comes from pristine yrs.** Check out the pristine vendor commit fadc2ed in a
   scratch worktree (`git worktree add $TMPDIR/yp2b-pristine fadc2ed`), apply ONLY the
   `delete_splits_shape_200k` test and its helpers/const there, and run it. It must pass with the same
   hash 22f66e4e4afb044b. Report the command and the result, then remove the scratch worktree.
5. **Measure the layout cost.** Add a test that prints, and asserts as an upper bound,
   `size_of::<SplittableString>()`, `size_of::<ItemContent>()` and `size_of::<Item>()`. Report the
   pristine values (build a tiny scratch test at fadc2ed in the same scratch worktree) and the patched
   values. If `start` can be a `u32` without growing any of the three beyond the u64 version, and
   without new failure modes (refuse to slice beyond u32::MAX: fall back to copying), do that. If it
   doesn't reduce the size, keep `usize`, and say so.

Then:
- run yrs's lib tests (patched): the pass set must equal YP-2's patched set plus your new tests;
- run `bash .swarm/cargo.sh both` and `bash .swarm/cargo.sh clippy --all-targets -- -D warnings`;
- regenerate `rust-server/vendor/yrs-split-smaller-side.patch` from fadc2ed;
- update the README if the facts in it changed.

## Done when
All five items are done. The lib tests have the same pass set plus the new ones. cargo both and
clippy pass. The patch file is regenerated. Report the sizes (pristine vs patched) and the hash
proof.
