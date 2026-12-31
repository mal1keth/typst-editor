//! Outside writes (D-300): an HTTP route or a GitHub pull wrote the file on disk under the
//! project guard, and the open document takes the disk's text now. The differing middle is
//! replaced in one transaction on main, sent to every socket as an incremental update (the lineage
//! does not change, so open tabs apply it as a remote edit), and the document is then clean against
//! the disk: a save still waiting for the guard is cancelled and the stale text is never written
//! back. Edits that no completed save recorded are kept in History as one entry before they are
//! replaced. A file that is gone from disk, or that cannot be read, discards the document, as a
//! delete does.

use std::sync::Weak;
use std::time::Instant;

use tokio::sync::{oneshot, OwnedMutexGuard};
use yrs::{Text, Transact};

use super::super::journal::{Change, Replayed};
use super::super::persist;
use super::super::scan::scan_update_v1;
use super::frames::sv_map;
use super::{stop_timer, Actor};

impl Actor {
    /// D-300 steps 1-4: take the disk's text (the caller holds the project guard and has
    /// finished writing); answered once done.
    pub(super) fn reload(&mut self, reply: oneshot::Sender<()>) {
        let read = self.env.persist.storage.read_text(&self.env.project_id, &self.env.file_path);
        let raw = match read {
            Err(e) => {
                tracing::error!(
                    "Yjs: cannot reload {:?} in project {} ({e}); discarding the document",
                    self.env.file_path,
                    self.env.project_id
                );
                // D-315.2: its text can no longer be trusted against the disk.
                self.discard(reply);
                return;
            }
            Ok(None) => {
                if self.unedited_missing() {
                    let _ = reply.send(());
                } else {
                    // The file is gone: as a delete (no save; 1008 "This file was deleted").
                    self.discard(reply);
                }
                return;
            }
            Ok(Some(raw)) => raw,
        };
        // Step 2: the differing middle, in one transaction on main.
        self.eol = persist::detect_eol(&raw);
        let new = persist::normalize_eol(&raw);
        let cur = self.current_text();
        let update = self.replace_text(&cur, &new);
        if let Some(update) = &update {
            self.journal.change(&Change { sid: String::new(), claims: Vec::new(), editor: None }, update);
        }
        self.journal.saving();
        self.journal.saved();
        if let Some(update) = update {
            // The mirror reloads from main (as the `Proof::Error` path in frames.rs).
            self.mirror.drop_mirror();
            self.reload_mirror();
            self.version += 1;
            self.last_apply = Some(Instant::now());
            self.after_commit();
            self.broadcast_update(None, &update, None);
        }
        // D-315.3: edits no completed save recorded stay in History (the outside write wins).
        if self.previous_content != cur {
            let first = self.recent_editors.first().cloned().flatten();
            let entry = self.edit(first, &self.previous_content, &cur, None, false);
            self.history.save(entry);
        }
        // Step 3: the disk holds `new` (in `self.eol`'s style): the document is clean against it.
        // The caller holds the guard, so a save in flight is still waiting for it.
        self.abandon_save();
        stop_timer(&mut self.save_due);
        self.pending_save = false;
        self.dirty = false;
        self.disk_behind = false;
        self.disk_hash = Some(persist::text_hash(&new));
        self.previous_content = new;
        self.epoch += 1;
        self.recent_editors.clear();
        // Acknowledged as a completed save is.
        let acked = self.applied_seqs.clone();
        self.acknowledge(&acked);
        // Answers the moved flush waiters: nothing is dirty.
        self.next_persist();
        // Step 4.
        self.history.then(reply);
    }

    /// Makes the text `new` in one transaction, by the server's own client: the update, if they differ.
    fn replace_text(&mut self, cur: &str, new: &str) -> Option<Vec<u8>> {
        let (start, remove, insert) = utf16_replace(cur, new)?;
        let (update, ranges) = {
            let text = self.text.clone();
            let mut txn = self.doc.transact_mut();
            if remove > 0 {
                text.remove_range(&mut txn, start, remove);
            }
            if !insert.is_empty() {
                text.insert(&mut txn, start, &insert);
            }
            let update = txn.encode_update_v1();
            let ranges: Vec<(u64, u32, u32)> = txn
                .delete_set()
                .iter()
                .flat_map(|(c, rs)| rs.iter().map(|r| (c.get(), r.start, r.end - r.start)).collect::<Vec<_>>())
                .collect();
            (update, ranges)
        };
        // As `update_path` records an integrated client update.
        self.known.add_clamped(&ranges, &sv_map(&self.doc.transact()));
        Some(update)
    }

    /// D-512: goes on from the document's kept state, which `self.doc` holds. The text on disk wins
    /// over it, unless the server was killed before it could save the last changes: those are saved now.
    pub(super) fn resume(&mut self, kept: Replayed) {
        self.lineage = kept.lineage;
        self.owners = kept.owners;
        self.recent_editors = kept.editors;
        if let Ok(state) = scan_update_v1(&self.encode_state()) {
            self.known.add_clamped(&state.ds, &sv_map(&self.doc.transact()));
        }
        let (cur, disk) = (self.current_text(), self.previous_content.clone());
        if kept.disk_known && cur != disk {
            self.previous_content = kept.recorded_text;
            self.dirty = true;
            return self.schedule_save();
        }
        let first = self.recent_editors.first().cloned().flatten();
        self.recent_editors.clear();
        let unrecorded = cur != kept.recorded_text;
        if unrecorded {
            self.history.save(self.edit(first, &kept.recorded_text, &cur, None, false));
            // The file has the only other copy.
            let (written, wait) = oneshot::channel();
            self.history.then(written);
            if self.env.handle.block_on(wait).is_err() {
                return self.end();
            }
        }
        if self.replace_text(&cur, &disk).is_some() || unrecorded {
            // Before any tab sees it.
            self.start_journal();
        }
    }

    /// D-319: the caller's disk change failed half-way; the live text is written back now, under
    /// the caller's guard (`held`), exactly as `DocCmd::Flush` saves; answered once it is on disk.
    /// A document opened on a missing path and never edited writes nothing.
    pub(super) fn rewrite(&mut self, held: Weak<OwnedMutexGuard<()>>, reply: oneshot::Sender<()>) {
        if self.unedited_missing() {
            let _ = reply.send(());
            return;
        }
        self.dirty = true;
        self.disk_behind = true;
        self.flush(Some(held), reply);
    }
}

/// The edit turning `cur` into `new`: (start, length removed, text inserted), start and length in
/// UTF-16 code units; `None` when they are equal. The common prefix and suffix are counted in
/// `char`s (never splitting a surrogate pair) and the suffix never overlaps the prefix.
fn utf16_replace(cur: &str, new: &str) -> Option<(u32, u32, String)> {
    if cur == new {
        return None;
    }
    let a: Vec<char> = cur.chars().collect();
    let b: Vec<char> = new.chars().collect();
    let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let max_suffix = a.len().min(b.len()) - prefix;
    let suffix = a.iter().rev().zip(b.iter().rev()).take(max_suffix).take_while(|(x, y)| x == y).count();
    let units = |cs: &[char]| cs.iter().map(|c| c.len_utf16() as u32).sum::<u32>();
    let start = units(&a[..prefix]);
    let remove = units(&a[prefix..a.len() - suffix]);
    let insert: String = b[prefix..b.len() - suffix].iter().collect();
    Some((start, remove, insert))
}

#[cfg(test)]
mod tests {
    use super::utf16_replace;

    #[test]
    fn equal_texts_need_no_edit() {
        assert_eq!(utf16_replace("same", "same"), None);
        assert_eq!(utf16_replace("", ""), None);
    }

    #[test]
    fn insert_in_the_middle() {
        assert_eq!(utf16_replace("abcd", "abXYcd"), Some((2, 0, "XY".into())));
    }

    #[test]
    fn delete_at_the_end() {
        assert_eq!(utf16_replace("hello world", "hello"), Some((5, 6, String::new())));
    }

    #[test]
    fn replace_everything() {
        assert_eq!(utf16_replace("abc", "xyz"), Some((0, 3, "xyz".into())));
        assert_eq!(utf16_replace("", "new"), Some((0, 0, "new".into())));
        assert_eq!(utf16_replace("old", ""), Some((0, 3, String::new())));
    }

    #[test]
    fn surrogate_pairs_count_two_units_on_both_sides() {
        // Two emoji before the change (4 units), one after it.
        assert_eq!(utf16_replace("😀😀a🎉", "😀😀bc🎉"), Some((4, 1, "bc".into())));
        // An emoji replaced by another sharing its high surrogate is replaced whole.
        assert_eq!(utf16_replace("x😀y", "x😁y"), Some((1, 2, "😁".into())));
        // An emoji removed between two others.
        assert_eq!(utf16_replace("🎉😀🎉", "🎉🎉"), Some((2, 2, String::new())));
    }

    #[test]
    fn a_repeated_character_never_overlaps_prefix_and_suffix() {
        assert_eq!(utf16_replace("aaa", "aa"), Some((2, 1, String::new())));
        assert_eq!(utf16_replace("ab", "abab"), Some((2, 0, "ab".into())));
        assert_eq!(utf16_replace("aa", "aaa"), Some((2, 0, "a".into())));
    }
}
