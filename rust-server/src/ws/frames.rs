//! The writer-frame path of a document actor (plan §2.3, §3.5; C1-C9, S2).
//!
//! Translated from Node v2's yjs-server.ts frame handler (ys:800-916) with `broadcast` and
//! `broadcastUpdate` (:772-791) and `recordRestore` (:534-574); from Phase C (perf/phase-c)
//! the frame gate (PY:730-743: frames of a dropped document or a closing socket are dropped,
//! writers pass `admit_frame` before parsing), the root safety net (PY:872, :920-928), claims
//! committed only for clients present after the apply (PY:944-959) and the charge of each
//! update frame past C3/C4, refused ones too (PY:993-1005). Validation, cost, budgets, the
//! ceilings and the mirror are called through their modules (WS-09, WS-10, WS-11 fill them).
//!
//! Where the actor forces a difference: main applies only after the mirror proved the update
//! (§2.5), and what integrated is `TransactionMut::encode_update_v1` instead of Yjs's merged
//! "update" events; the messages and closes are the same, in the same order.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{ReadTxn, Transact, Update};

use super::super::budget::{gate_is_expensive, BudgetRefusal, FrameParts};
use crate::config::V2Charge;
use super::super::limits::predicted_apply_ms;
use super::super::ceilings::{classify, Growth};
use super::super::mirror::Proof;
use super::super::persist::text_hash;
use super::super::protocol::{self as proto, ClientFrame, RecoveryOp, CLOSE_POLICY, CLOSE_TRY_AGAIN};
use super::super::scan::{decode_state_vector, scan_update_v1, TEXT_KEY};
use super::super::sessions::session_tag;
use super::super::types::Out;
use super::super::wire::{self, Wire};
use super::super::validate::{self, Verdict};
use super::{Actor, Ending, Phase};

/// Why `refuse_costly` refuses a frame (D-207): a cost refusal (estimate or kill, with its D-074
/// strike) or a size refusal (the HARD ceiling or the memory budget: no strike).
#[derive(Clone, Copy)]
enum Refusal {
    Cost(Option<BudgetRefusal>),
    Size,
}

/// History summary of a restore that replaced text its tab had not seen (ys:520).
const RESTORE_SUMMARY: &str = "Offline edits restored over newer text";

/// The least a frame without an update is charged (D-083.4): an empty or ignored frame parses in
/// well under a microsecond, so 100k of them would otherwise cost nothing. Rust-only.
const MIN_GATE_CHARGE: Duration = Duration::from_micros(20);

/// Test seam (E1, M5): each update frame's `(gen, parts, measured.rebuild)`, pushed after
/// `frame_parts`.
/// Test seam (D-215): the scan charge (bytes) each update frame's admit recorded, by actor generation.
#[cfg(test)]
pub(crate) static LAST_SCAN_CHARGE: std::sync::Mutex<Vec<(u64, u64)>> = std::sync::Mutex::new(Vec::new());
#[cfg(test)]
pub(crate) static LAST_PARTS: std::sync::Mutex<Vec<(u64, FrameParts, Duration)>> = std::sync::Mutex::new(Vec::new());

/// The state vector of a transaction as a map (C4).
fn sv_map<T: ReadTxn>(txn: &T) -> HashMap<u64, u32> {
    txn.state_vector().iter().map(|(c, clock)| (c.get(), *clock)).collect()
}

/// What an update frame's path measured for its charge (D-068.3).
#[derive(Default)]
pub(super) struct Measured {
    /// The whole-frame scan's time.
    pub(super) scan: Duration,
    /// The time `prove` spent reloading a lost mirror: charged to whoever lost it (C6), not to
    /// this frame (M5).
    pub(super) rebuild: Duration,
    /// Nothing new after reduction: charged in full.
    pub(super) nothing_new: bool,
    /// D-093.1: the time `prove` waited for an apply slot and the pipe, not the mirror's own apply:
    /// charged to the process bucket only.
    pub(super) wait: Duration,
    /// D-093.2: the apply time at 1× the estimate predicted, and whether that placed the frame in
    /// LARGE (for the `yjs_frame` debug line).
    pub(super) predicted_ms: f64,
    pub(super) large: bool,
}

/// What one update frame is charged (D-068.3): `rest_ms` is the frame's time after the scan, minus
/// the mirror reload that `prove` already charged to another identity (M5) and minus its wait for an
/// apply slot (D-093.1), which is `wait_ms`.
pub(super) fn frame_parts(parse_ms: f64, total_ms: f64, m: &Measured) -> FrameParts {
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    let (scan_ms, rebuild_ms) = (ms(m.scan), ms(m.rebuild));
    let rest = (total_ms - scan_ms - rebuild_ms).max(0.0);
    let wait_ms = ms(m.wait).min(rest);
    // D-119.2: a frame predicted above large_frame_ms (D-093.2) is expensive in the spend record.
    FrameParts { parse_ms, scan_ms, rest_ms: rest - wait_ms, wait_ms, nothing_new: m.nothing_new, expensive: m.large }
}

/// D-083 / D-096: an update frame is charged at least `MIN_GATE_CHARGE` (a Verdict::Nothing frame
/// such as `{"type":"update","data":[0,0],"seq":1}` measures a few µs), by the session and
/// identity under either charge mode and by the process.
pub(super) fn with_floor(mut parts: FrameParts) -> FrameParts {
    parts.rest_ms = parts.rest_ms.max(MIN_GATE_CHARGE.as_secs_f64() * 1000.0);
    parts
}

/// What main's apply did (step 6).
struct Applied {
    integrated: Option<Vec<u8>>,
    failed: bool,
    pending: bool,
    bad_root: bool,
}

impl Actor {
    /// One frame from socket `conn_id` (PY:730-743, ys:800-916).
    pub(super) fn on_frame(&mut self, conn_id: u64, text: &str) {
        let Some(i) = self.frame_gate(conn_id) else { return };
        let parse_started = Instant::now();
        let parsed = proto::parse_client_frame(text, self.env.limits.max_awareness_bytes);
        // D-211 Q9: a v3 writer's text `update` (any shape) is closed, not ignored.
        if self.conns[i].wire == Wire::V3
            && match &parsed {
                ClientFrame::Update { .. } => true,
                ClientFrame::Ignore => proto::frame_type(text).as_deref() == Some("update"),
                _ => false,
            }
        {
            self.close(i, CLOSE_POLICY, proto::MALFORMED);
            return self.charge_gate(i, parse_started.elapsed());
        }
        match parsed {
            // D-071: every frame is charged, the ones that do nothing too (parse plus relay).
            ClientFrame::Ignore | ClientFrame::AwarenessTooBig { .. } => self.charge_gate(i, parse_started.elapsed()),
            // C9: relayed to the file's other sockets, up to the account's byte bucket (D-078.2).
            ClientFrame::Awareness { json, len } => {
                if self.env.budgets.admit_awareness(&self.conns[i].identity, len as u64) {
                    self.broadcast(i, &Arc::from(json));
                }
                self.charge_gate(i, parse_started.elapsed());
            }
            // D-202: charged like an awareness frame; dropped unless an account writer asks.
            ClientFrame::Recovery { op, at } => {
                self.on_recovery(i, op, at);
                self.charge_gate(i, parse_started.elapsed());
            }
            ClientFrame::Update { data, base, seq, ref_, bad_bytes } => {
                if bad_bytes {
                    // C2, PROPOSED D-056: an element that is not a number. Its parse is charged
                    // (N10), after the close's reason is set.
                    self.close(i, CLOSE_POLICY, proto::MALFORMED);
                    return self.charge_gate(i, parse_started.elapsed());
                }
                let parse_ms = parse_started.elapsed().as_secs_f64() * 1000.0;
                self.on_update(i, &data, base.as_deref(), seq, ref_, parse_ms);
            }
        }
    }

    /// The gates every frame passes before it is parsed: the socket's index, or None when the
    /// frame is dropped (closed or read-only socket, revoked link) or the socket was closed for
    /// its budget.
    fn frame_gate(&mut self, conn_id: u64) -> Option<usize> {
        let i = self.idx(conn_id)?;
        // Read-only frames are dropped unparsed (C1); so are a closed socket's (HO:101).
        if self.conns[i].closed || self.conns[i].read_only {
            return None;
        }
        // D-088.3: after `revoke_link` returns, no frame of a revoked socket is applied, the ones
        // already queued in the mailbox included; its reader closes it (1013).
        if self.conns[i].revoke.is_cancelled() {
            self.conns[i].closed = true;
            return None;
        }
        // A writer in debt: its frame is not even parsed.
        let c = &self.conns[i];
        if let Err(r) = self.env.budgets.admit_frame(&c.seq_key, &c.identity) {
            self.budget_close(i, r);
            return None;
        }
        Some(i)
    }

    /// D-211: a v3 writer's binary message. Unreadable closes 1008 MALFORMED (charged as a gate
    /// frame); a readable one takes `on_update`'s path.
    pub(super) fn on_binary_frame(&mut self, conn_id: u64, bytes: &[u8]) {
        if let Some(i) = self.idx(conn_id) {
            if self.conns[i].wire == Wire::V2 {
                return self.on_frame(conn_id, &String::from_utf8_lossy(bytes));
            }
        }
        let Some(i) = self.frame_gate(conn_id) else { return };
        let parse_started = Instant::now();
        match wire::parse_update_frame(bytes) {
            None => {
                self.close(i, CLOSE_POLICY, proto::MALFORMED);
                self.charge_gate(i, parse_started.elapsed());
            }
            Some(u) => {
                let parse_ms = parse_started.elapsed().as_secs_f64() * 1000.0;
                self.on_update(i, u.data, u.base, Some(u.seq), u.ref_, parse_ms);
            }
        }
    }

    /// D-202: a recovery get/discard. The file IO runs in `spawn_blocking`; the reply comes back as
    /// `RecoveryDone` and goes through the checked send.
    fn on_recovery(&mut self, i: usize, op: RecoveryOp, at: u64) {
        if !self.is_account_writer(i) || self.conns[i].recovery_busy {
            return;
        }
        let Some(index) = self.env.registry.recovery() else { return };
        self.conns[i].recovery_busy = true;
        let conn_id = self.conns[i].id;
        let (project, path) = (self.env.project_id.clone(), self.env.file_path.clone());
        let identity = self.conns[i].identity.to_string();
        let own = self.own.clone();
        self.env.handle.spawn_blocking(move || {
            let text = recovery_reply(&index, &project, &path, op, at, &identity);
            let _ = own.send(super::DocCmd::RecoveryDone { conn_id, text });
        });
    }

    pub(super) fn recovery_done(&mut self, conn_id: u64, text: String) {
        let Some(i) = self.idx(conn_id) else { return };
        self.conns[i].recovery_busy = false;
        self.send_checked(i, &Arc::from(text));
    }

    /// Charge socket `i` the time a frame took that carried no update (D-071), in full to its
    /// session, identity and the process; a refusal closes it (a no-op if it is closed already).
    fn charge_gate(&mut self, i: usize, took: Duration) {
        let c = &self.conns[i];
        let ms = took.max(MIN_GATE_CHARGE).as_secs_f64() * 1000.0;
        // D-119.2: a gate-only frame charged over 25 ms is expensive.
        if let Err(r) = self.env.budgets.charge_marked(&c.seq_key, &c.identity, ms, gate_is_expensive(ms)) {
            if !self.conns[i].closed {
                self.budget_close(i, r);
            }
        }
    }

    /// A refusal by the budgets (§3.3).
    fn budget_close(&mut self, i: usize, r: BudgetRefusal) {
        let code = match r {
            BudgetRefusal::SlowDown => CLOSE_TRY_AGAIN,
            BudgetRefusal::Stop => CLOSE_POLICY,
        };
        self.close(i, code, proto::SLOW_DOWN);
    }

    /// C3, C4, then the timed and charged path (§2.3 steps 3-7).
    fn on_update(
        &mut self,
        i: usize,
        data: &[u8],
        base: Option<&[u8]>,
        seq: Option<f64>,
        ref_: Option<String>,
        parse_ms: f64,
    ) {
        let restore = base.is_some();
        if restore {
            // C3: every restore counts, refused or accepted.
            let now = Instant::now();
            let window = self.env.limits.restore_window;
            let r = &mut self.conns[i].restores;
            while r.front().is_some_and(|t| now.duration_since(*t) >= window) {
                r.pop_front();
            }
            if r.len() >= self.env.limits.max_restores {
                self.close(i, CLOSE_TRY_AGAIN, proto::TOO_MANY_RESTORES);
                // I9: the close is charged too (the parse, in full), after the close's reason is set.
                return self.charge_gate(i, Duration::from_secs_f64(parse_ms / 1000.0));
            }
            r.push_back(now);
        }
        if let Some(base) = base {
            // C4: a restore applies only onto the state its tab synced (PY:796's byte-equal path).
            let (sv_bytes, sv) = {
                let txn = self.doc.transact();
                (txn.state_vector().encode_v1(), sv_map(&txn))
            };
            if base != sv_bytes.as_slice() {
                // N10: the base's decode is timed and charged with the frame's parse.
                let decode_started = Instant::now();
                let decoded = decode_state_vector(base);
                let parse = Duration::from_secs_f64(parse_ms / 1000.0) + decode_started.elapsed();
                match decoded {
                    // An undecodable base: v2 ignores the frame (it still counted); v3 closes.
                    None => {
                        if self.conns[i].wire == Wire::V3 {
                            self.close(i, CLOSE_POLICY, proto::MALFORMED);
                        }
                        return self.charge_gate(i, parse);
                    }
                    Some(b) if b != sv => {
                        // I9: the sync a mismatched base earns is charged, with the frame's parse.
                        let t = Instant::now();
                        self.send_sync(i);
                        return self.charge_gate(i, parse + t.elapsed());
                    }
                    Some(_) => {}
                }
            }
        }
        let started = Instant::now();
        let conn_id = self.conns[i].id;
        let mut measured = Measured::default();
        self.update_path(i, data, restore, seq, ref_, &mut measured);
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        // D-068.3: the session and identity budgets are charged by `v2_charge`; the process
        // budget the whole frame, parse and scan included.
        let parts = frame_parts(parse_ms, ms, &measured);
        let parts = with_floor(parts);
        #[cfg(test)]
        LAST_PARTS.lock().unwrap_or_else(|e| e.into_inner()).push((self.env.gen, parts, measured.rebuild));
        let Some(i) = self.idx(conn_id) else { return };
        let c = &self.conns[i];
        tracing::debug!(
            target: "yjs_frame",
            "frame of {} B from session {}: predicted {:.1} ms, large {}, parse {:.1} scan {:.1} rest {:.1} wait {:.1} rebuild {:.1} ms",
            data.len(),
            session_tag(&c.seq_key),
            measured.predicted_ms,
            measured.large,
            parts.parse_ms,
            parts.scan_ms,
            parts.rest_ms,
            parts.wait_ms,
            measured.rebuild.as_secs_f64() * 1000.0
        );
        if started.elapsed() > self.env.limits.slow_update {
            tracing::warn!(
                "Yjs: an update from session {} took {} ms to check and apply for {:?} in project {}",
                session_tag(&c.seq_key),
                ms.round(),
                self.env.file_path,
                self.env.project_id
            );
        }
        // Refused frames are charged too (their time up to the refusal). A reset in progress
        // closes every socket with its own reason (§3.5), the sender's too.
        if let Err(r) = self.env.budgets.charge_frame(&c.seq_key, &c.identity, &parts, charge_mode(c.wire, self.env.limits.v2_charge)) {
            if self.phase == Phase::Live {
                self.budget_close(i, r);
            }
        }
    }

    /// §2.3 steps 3-7 for one update frame of socket `i`.
    fn update_path(
        &mut self,
        i: usize,
        data: &[u8],
        restore: bool,
        seq: Option<f64>,
        ref_: Option<String>,
        measured: &mut Measured,
    ) {
        let text_before = if restore { self.current_text() } else { String::new() };
        // Step 3: scan, reduce, ownership and cost against main.
        // D-215: the walk's own vectors count in the ledger until admit returns.
        let mut charge = self.env.ledger.scan_charge();
        let (verdict, scan) = {
            let txn = self.doc.transact();
            let sv = sv_map(&txn);
            validate::admit_metered(
                &txn,
                data,
                &sv,
                &self.known,
                &self.owners,
                &self.conns[i].owner_sid,
                &self.env.limits,
                &mut |n| charge.add(n),
            )
        };
        #[cfg(test)]
        LAST_SCAN_CHARGE.lock().unwrap_or_else(|e| e.into_inner()).push((self.env.gen, charge.bytes()));
        drop(charge);
        measured.scan = scan;
        measured.nothing_new = matches!(verdict, Verdict::Nothing);
        let (update, claims, new_ds, large) = match verdict {
            Verdict::Invalid(reason) => {
                // D-108.1: a refused frame is charged in full (its scan too), as one with nothing new.
                measured.nothing_new = true;
                tracing::warn!(
                    "Yjs: refused an update ({reason}) for {:?} in project {}; closing the socket",
                    self.env.file_path,
                    self.env.project_id
                );
                return self.close(i, CLOSE_POLICY, reason);
            }
            Verdict::TooCostly => {
                // D-108.1: charged in full, as above.
                measured.nothing_new = true;
                // D-074: an estimate refusal is a strike, as a kill is.
                let c = &self.conns[i];
                let strike = self.env.budgets.note_kill(&c.seq_key, &c.identity);
                return self.refuse_costly(i, "was estimated too costly to apply", Refusal::Cost(Some(strike)));
            }
            Verdict::Nothing => return self.finish_update(i, restore, text_before, None, seq, ref_),
            Verdict::Apply { update, claims, new_ds, cost } => {
                // D-093.2: a frame predicted to be expensive is applied in LARGE (or quarantine).
                measured.predicted_ms = predicted_apply_ms(&cost);
                let large = measured.predicted_ms > self.env.limits.large_frame_ms;
                measured.large = large;
                (update, claims, new_ds, large)
            }
        };
        // Step 4: past the hard ceiling, nothing that adds structs is applied. Over the memory
        // budget, growth of the largest document counts as HARD (§3.4).
        let hard = classify(self.structs, self.est_bytes, &self.env.limits) == Growth::Hard
            || self.env.ledger.refuses_growth(self.env.gen);
        if hard
            && scan_update_v1(&update).map_or(true, |s| !s.structs.is_empty())
        {
            // D-074: no strike; honest typists reach the ceiling and the reset is the relief.
            return self.refuse_costly(i, "would grow the document past its ceiling", Refusal::Size);
        }
        // Step 5: the mirror applies it within the deadline first (§2.5).
        match self.prove(i, &update, large, measured) {
            Proof::Applied => {}
            Proof::Error => {
                self.mirror.drop_mirror();
                self.reload_mirror();
                return self.close(i, CLOSE_POLICY, proto::MALFORMED);
            }
            Proof::Killed => {
                // The sender is closed by §3.5; its debt bars its next frames and connects.
                let c = &self.conns[i];
                let strike = self.env.budgets.note_kill(&c.seq_key, &c.identity);
                return self.refuse_costly(i, "ran past the apply deadline", Refusal::Cost(Some(strike)));
            }
            Proof::Busy | Proof::Missing { .. } => return self.close(i, CLOSE_TRY_AGAIN, proto::SERVER_BUSY),
        }
        // Step 6: main.
        let Ok(decoded) = Update::decode_v1(&update) else {
            return self.close(i, CLOSE_POLICY, proto::MALFORMED);
        };
        let applied = self.apply_main(decoded);
        if applied.integrated.is_some() {
            self.last_apply = Some(Instant::now());
            self.version += 1;
            self.dirty = true;
            self.schedule_save();
        }
        self.after_commit();
        if applied.bad_root {
            // Safety net (PY:920-928): the whole document is suspect, whatever the reset window.
            tracing::error!(
                "Yjs: an update from session {} added a root other than the text to {:?} in project {}; resetting it",
                session_tag(&self.conns[i].seq_key),
                self.env.file_path,
                self.env.project_id
            );
            return self.begin_unload(Ending::Reset);
        }
        if applied.failed || applied.pending {
            // C5: relay what integrated, close the sender, no seq.
            if let Some(u) = &applied.integrated {
                self.broadcast_update(i, u, None);
            }
            tracing::warn!(
                "Yjs: refused {} for {:?} in project {}; closing the socket",
                if applied.failed { "a malformed update" } else { "an update with missing dependencies" },
                self.env.file_path,
                self.env.project_id
            );
            let reason = if applied.failed { proto::MALFORMED } else { proto::INCOMPLETE };
            return self.close(i, CLOSE_POLICY, reason);
        }
        let sv_after = sv_map(&self.doc.transact());
        // A claim is recorded only for a client whose structs integrated (PY:944-959).
        let present: Vec<u64> = claims.into_iter().filter(|c| sv_after.contains_key(c)).collect();
        let sid = self.conns[i].owner_sid.clone();
        self.owners.commit_claims(&sid, &present, self.env.limits.max_claims_per_session);
        self.known.add_clamped(&new_ds, &sv_after);
        self.finish_update(i, restore, text_before, applied.integrated, seq, ref_);
    }

    /// Step 5 with C6's `Missing`: rebuild the mirror (charged to whoever lost it), prove once
    /// more; a second `Missing` counts as Busy. `large` (D-093.2): only in LARGE or quarantine; a
    /// document on a small slot is `Missing` first and reloads in LARGE, charged to nobody (as a
    /// LARGE move by struct count, D-062.5). The wait for a slot goes to `measured.wait` (D-093.1).
    fn prove(&mut self, i: usize, update: &[u8], large: bool, measured: &mut Measured) -> Proof {
        let identity = self.conns[i].identity.clone();
        let (first, wait) = self.mirror.prove_timed(update, Some(identity.clone()), large);
        measured.wait += wait;
        self.note_mirror();
        let Proof::Missing { charge_to } = first else { return first };
        let t = Instant::now();
        self.reload_mirror();
        measured.rebuild += t.elapsed();
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        self.env.budgets.charge_rebuild(charge_to.as_deref(), ms);
        let (second, wait) = self.mirror.prove_timed(update, Some(identity), large);
        measured.wait += wait;
        self.note_mirror();
        match second {
            Proof::Missing { .. } => Proof::Busy,
            p => p,
        }
    }

    /// Step 6: apply on main and capture what integrated (transaction.rs:650).
    fn apply_main(&mut self, update: Update) -> Applied {
        let mut txn = self.doc.transact_mut();
        let failed = txn.apply_update(update).is_err();
        let changed = txn.state_vector() != *txn.before_state() || !txn.delete_set().is_empty();
        let integrated = changed.then(|| txn.encode_update_v1());
        let pending = txn.has_missing_updates();
        let bad_root = txn.root_refs().any(|(name, _)| name != TEXT_KEY);
        if failed || pending || bad_root {
            txn.clear_pending();
        }
        Applied { integrated, failed, pending, bad_root }
    }

    /// C6, C7, C8 (ys:874-906).
    fn finish_update(
        &mut self,
        i: usize,
        restore: bool,
        before: String,
        integrated: Option<Vec<u8>>,
        seq: Option<f64>,
        ref_: Option<String>,
    ) {
        let after = if restore { self.current_text() } else { String::new() };
        // Whether the restore overwrote text its tab had not seen (ys:878-881).
        let replaced = before != after && !before.is_empty() && ref_.is_none_or(|r| text_hash(&before) != r);
        if before != after {
            let user = self.conns[i].user.as_ref().map(|u| u.user_id.clone());
            let seq_key = self.conns[i].seq_key.clone();
            self.record_restore(&before, &after, user, replaced, &seq_key);
        } else if let Some(u) = self.conns[i].user.clone() {
            // I7: an edit that lands while a save is in flight keeps its editor past that write.
            if let Some(f) = self.inflight.as_mut() {
                if !f.edited_after.contains(&u.user_id) {
                    f.edited_after.push(u.user_id.clone());
                }
            }
            if !self.recent_editors.iter().any(|e| e.user_id == u.user_id) {
                self.recent_editors.push(u);
            }
        }
        if integrated.is_none() {
            // D-203: a writer's frame that changed nothing still arms a save a dirty document lacks.
            self.arm_for_noop();
        }
        if let Some(n) = seq {
            let key = self.conns[i].seq_key.clone();
            // D-203: a no-op update on a clean document leaves no entry; an existing one is raised.
            let keep = integrated.is_some() || self.dirty || self.disk_behind || self.inflight.is_some();
            match self.applied_seqs.iter_mut().find(|(k, _)| *k == key) {
                Some((_, v)) => *v = v.max(n),
                None if keep => self.applied_seqs.push((key.clone(), 0f64.max(n))),
                None => {}
            }
            // C7: nothing changed, nothing held back, the disk has the text, no save in flight.
            if !self.dirty && !self.disk_behind && self.inflight.is_none() {
                self.lock_saved().record(&self.key, &key, n);
                let msg = proto::saved_msg(&self.lineage, self.disk_hash.as_deref(), Some(n));
                self.send_ack(i, Arc::from(msg));
            } else {
                self.send_applied(i, Arc::from(proto::applied_msg(n)));
            }
        }
        if let Some(u) = integrated {
            self.broadcast_update(i, &u, restore.then_some(replaced));
        }
        if restore {
            self.send(i, &Arc::from(proto::restored_msg(replaced)));
        }
    }

    /// `recordRestore` (ys:534-574): the unsaved part by the first editor, then the restore.
    fn record_restore(&mut self, before: &str, after: &str, user: Option<String>, replaced: bool, seq_key: &str) {
        let previous = std::mem::replace(&mut self.previous_content, after.to_owned());
        self.epoch += 1;
        let first = self.recent_editors.first().map(|u| u.user_id.clone());
        self.recent_editors.clear();
        let unsaved = (previous != before).then(|| self.edit(first, &previous, before, None, false));
        let summary = replaced.then_some(RESTORE_SUMMARY);
        let restore = self.edit(user, before, after, summary, replaced);
        // D-204: a session's replacing restores within the window share one History group.
        let group = if replaced { self.env.registry.restore_group(&self.key, seq_key) } else { None };
        self.history.restore(unsaved, restore, group);
    }

    /// §3.5 with D-074's cost strikes: the document is reset (at most once per `reset_window`
    /// per key) unless `strike` is the account's second in `kill_window` (`Stop`, which started
    /// its cooldown); otherwise only the sender is closed 1013. HARD and memory refusals pass
    /// `None`: no strike, D-051's reset.
    fn refuse_costly(&mut self, i: usize, what: &str, cause: Refusal) {
        let strike = match cause {
            Refusal::Cost(strike) => strike,
            Refusal::Size => None,
        };
        let (reset_reason, plain_reason) = match cause {
            Refusal::Cost(_) => (proto::TOO_COSTLY_RESET, proto::TOO_COSTLY),
            // D-207: the sender of a HARD or memory refusal gets SIZE_LIMIT either way.
            Refusal::Size => (proto::SIZE_LIMIT, proto::SIZE_LIMIT),
        };
        tracing::warn!(
            "Yjs: refused an update from session {} to {:?} in project {} that {what}",
            session_tag(&self.conns[i].seq_key),
            self.env.file_path,
            self.env.project_id
        );
        if strike != Some(BudgetRefusal::Stop) && self.env.registry.claim_reset(&self.key) {
            // D-133: the sender's own frame caused the reset, so it gets its own reason (the web
            // client counts it as a refusal of its frame). `close` marks it closed, so the reset's
            // close_all (DOC_RESET to every other socket) skips it.
            self.close(i, CLOSE_TRY_AGAIN, reset_reason);
            self.begin_unload(Ending::Reset);
        } else {
            self.close(i, CLOSE_TRY_AGAIN, plain_reason);
        }
    }

    /// C7's ack (D-096, X1) under S1/S2's rule, as `send_checked`: a socket with more than
    /// `sync_buffer_bytes` queued is closed 1013 instead. Sent as `Out::Saved`, which the writer
    /// coalesces: at most one waits, the latest seq.
    pub(super) fn send_ack(&mut self, i: usize, msg: Arc<str>) {
        self.send_coalesced(i, Out::Saved(msg));
    }

    /// D-203: the `applied` ack, as `send_ack` (its own coalescing slot in the writer).
    pub(super) fn send_applied(&mut self, i: usize, msg: Arc<str>) {
        self.send_coalesced(i, Out::Applied(msg));
    }

    fn send_coalesced(&mut self, i: usize, out: Out) {
        let c = &self.conns[i];
        if c.closed {
            return;
        }
        if c.queued.load(Ordering::SeqCst) as u64 > self.env.limits.sync_buffer_bytes {
            return self.close(i, CLOSE_TRY_AGAIN, proto::SEND_BUFFER_FULL);
        }
        let n = match &out {
            Out::Saved(m) | Out::Applied(m) => m.len(),
            _ => 0,
        };
        c.queued.fetch_add(n, Ordering::SeqCst);
        if c.out.send(out).is_err() {
            c.queued.fetch_sub(n, Ordering::SeqCst);
        }
    }

    /// D-211: one integrated update to the file's other sockets, in each socket's protocol (v2 JSON,
    /// v3 binary); each form is built at most once and only if some socket needs it.
    fn broadcast_update(&mut self, from: usize, update: &[u8], restore: Option<bool>) {
        let mut json: Option<Arc<str>> = None;
        let mut bin: Option<bytes::Bytes> = None;
        for j in 0..self.conns.len() {
            if j == from || self.conns[j].closed {
                continue;
            }
            match self.conns[j].wire {
                Wire::V2 => {
                    let m = json
                        .get_or_insert_with(|| {
                            Arc::from(match restore {
                                Some(r) => proto::restore_update_msg(update, r),
                                None => proto::update_msg(update),
                            })
                        })
                        .clone();
                    self.send_checked(j, &m);
                }
                Wire::V3 => {
                    let b = bin.get_or_insert_with(|| bytes::Bytes::from(wire::relay_frame(update, restore))).clone();
                    self.send_binary_checked(j, b);
                }
            }
        }
    }

    /// S2, C9 (ys:772-786): to the file's other sockets; one that has not read what it was sent
    /// is closed 1013 instead. The sender is never checked.
    fn broadcast(&mut self, from: usize, msg: &Arc<str>) {
        for j in 0..self.conns.len() {
            if j == from || self.conns[j].closed {
                continue;
            }
            self.send_checked(j, msg);
        }
    }
}

/// D-202: the reply text of one recovery operation (runs on a blocking thread).
fn recovery_reply(
    index: &super::super::recovery::RecoveryIndex,
    project: &str,
    path: &str,
    op: RecoveryOp,
    at: u64,
    identity: &str,
) -> String {
    use super::super::recovery::MAX_SEND_BYTES;
    let gone = format!(r#"{{"type":"recovery","at":{at},"gone":true}}"#);
    match op {
        RecoveryOp::Get => {
            let Some(entry) = index.get(project, path, at) else { return gone };
            let Ok(meta) = std::fs::metadata(&entry.file) else { return gone };
            if meta.len() > MAX_SEND_BYTES {
                return format!(r#"{{"type":"recovery","at":{at},"error":"tooLarge"}}"#);
            }
            match std::fs::read(&entry.file) {
                Ok(bytes) => {
                    let text = String::from_utf8_lossy(&bytes);
                    let json = serde_json::to_string(text.as_ref()).unwrap_or_else(|_| "\"\"".into());
                    format!(r#"{{"type":"recovery","at":{at},"text":{json}}}"#)
                }
                Err(_) => gone,
            }
        }
        RecoveryOp::Discard => {
            if let Some(entry) = index.remove(project, path, at) {
                for f in std::iter::once(&entry.file).chain(entry.sidecar.iter()) {
                    match std::fs::remove_file(f) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => tracing::warn!("Yjs: could not delete recovery file {}: {e}", f.display()),
                    }
                }
                tracing::info!("Yjs: recovery file for {path:?} in project {project} discarded by {identity}");
            }
            gone
        }
    }
}

/// D-211 Q11: v2 frames are whole-state, so `YJS_V2_CHARGE` governs them; v3 frames are
/// incremental and charge their full time.
pub(super) fn charge_mode(wire: Wire, v2: V2Charge) -> V2Charge {
    match wire {
        Wire::V2 => v2,
        Wire::V3 => V2Charge::Full,
    }
}
