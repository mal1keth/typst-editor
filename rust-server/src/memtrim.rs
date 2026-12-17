//! D-123: on Linux, glibc keeps freed memory resident. When the memory ledger has fallen far below its
//! peak, a background task asks glibc to give it back (`malloc_trim(0)`). Rate-limited: one check per 10 s.

use std::time::Duration;

use crate::ws::ceilings::MemoryLedger;

/// A fall of this much from the peak (since the last trim) triggers a trim; the default of
/// `Config::yjs_trim_release_bytes` (`YJS_TRIM_RELEASE_BYTES`).
pub const TRIM_RELEASE_BYTES: u64 = 64 * 1024 * 1024;
/// How often the ledger is read.
pub const CHECK_INTERVAL: Duration = Duration::from_secs(10);

/// The decision only: tracks the ledger's peak and says when enough has been released.
#[derive(Debug, Clone, Copy)]
pub struct Trimmer {
    pub peak: u64,
    pub threshold: u64,
}

impl Default for Trimmer {
    fn default() -> Trimmer {
        Trimmer { peak: 0, threshold: TRIM_RELEASE_BYTES }
    }
}

impl Trimmer {
    /// True when `ledger_total` is at least `threshold` below the peak; the peak then resets to the total.
    pub fn observe(&mut self, ledger_total: u64) -> bool {
        if self.peak.saturating_sub(ledger_total) >= self.threshold {
            self.peak = ledger_total;
            return true;
        }
        self.peak = self.peak.max(ledger_total);
        false
    }
}

/// Returns freed heap to the OS. Linux (glibc) only; elsewhere nothing happens.
pub fn trim_now() {
    #[cfg(target_os = "linux")]
    // SAFETY: malloc_trim takes no pointers and is safe to call at any time.
    unsafe {
        libc::malloc_trim(0);
    }
}

/// Starts the 10 s check on the current runtime. Never trims off Linux, so no task is started there.
pub fn spawn(ledger: MemoryLedger, release_bytes: u64) {
    if !cfg!(target_os = "linux") {
        return;
    }
    tokio::spawn(async move {
        let mut trimmer = Trimmer { peak: 0, threshold: release_bytes };
        let mut tick = tokio::time::interval(CHECK_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            if trimmer.observe(ledger.total()) {
                // malloc_trim walks the arenas under their locks: keep it off the async workers.
                let _ = tokio::task::spawn_blocking(trim_now).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    #[test]
    fn no_trim_while_rising() {
        let mut t = Trimmer::default();
        for total in [0, 10 * MIB, 50 * MIB, 200 * MIB, 400 * MIB] {
            assert!(!t.observe(total));
        }
        assert_eq!(t.peak, 400 * MIB);
    }

    #[test]
    fn trims_once_after_a_64_mib_drop_from_the_peak() {
        let mut t = Trimmer::default();
        assert!(!t.observe(300 * MIB));
        assert!(!t.observe(300 * MIB - 64 * MIB + 1)); // one byte short
        assert!(t.observe(300 * MIB - 64 * MIB));
        assert!(!t.observe(300 * MIB - 64 * MIB)); // already trimmed
    }

    #[test]
    fn the_peak_resets_after_a_trim() {
        let mut t = Trimmer::default();
        t.observe(500 * MIB);
        assert!(t.observe(100 * MIB));
        assert_eq!(t.peak, 100 * MIB);
        // A small wobble below the new peak does not trim; a new 64 MiB drop from a new peak does.
        assert!(!t.observe(90 * MIB));
        assert!(!t.observe(200 * MIB));
        assert!(t.observe(100 * MIB));
    }

    #[cfg(target_os = "linux")]
    fn rss_bytes() -> u64 {
        let statm = std::fs::read_to_string("/proc/self/statm").unwrap();
        let pages: u64 = statm.split_whitespace().nth(1).unwrap().parse().unwrap();
        pages * 4096
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn trim_returns_freed_small_blocks_to_the_os() {
        // About 200 MB of 64-byte boxes (each rounds up to a 80-byte chunk: 2.5 M boxes), then all freed.
        let boxes: Vec<Box<[u8; 64]>> = (0..2_500_000u32).map(|i| Box::new([i as u8; 64])).collect();
        let before = rss_bytes();
        drop(boxes);
        trim_now();
        let after = rss_bytes();
        assert!(before >= after + 100 * 1024 * 1024, "RSS {before} -> {after}: fell under 100 MB");
    }
}
