//! D-123: on Linux, glibc keeps freed memory resident. When the memory ledger has fallen far below its
//! peak, a background task asks glibc to give it back (`malloc_trim(0)`). Rate-limited: one check per `YJS_TRIM_CHECK_MS` (10 s).

use std::time::{Duration, Instant};

use crate::ws::ceilings::MemoryLedger;

/// A fall of this much from the peak (since the last trim) triggers a trim; the default of
/// `Config::yjs_trim_release_bytes` (`YJS_TRIM_RELEASE_BYTES`).
pub const TRIM_RELEASE_BYTES: u64 = 64 * 1024 * 1024;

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

/// D-221: the trim threshold an apply process reads from `YJS_TRIM_RELEASE_BYTES` (the server passes it
/// on): all ASCII digits (after trimming) and at least 1, else `TRIM_RELEASE_BYTES`.
pub fn release_bytes_from(get: impl Fn(&str) -> Option<String>) -> u64 {
    get("YJS_TRIM_RELEASE_BYTES")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&n| n >= 1)
        .unwrap_or(TRIM_RELEASE_BYTES)
}

/// D-129: the fewest time between two trims in an apply process.
pub const MIN_TRIM_GAP: Duration = Duration::from_secs(1);

/// D-129: an apply process's trim decision. `Trimmer`'s rule on the total of the process's mirror
/// estimates, and never two trims less than `gap` apart: a trim the rule asks for too soon is put
/// off until `gap` after the previous one.
#[derive(Debug, Clone, Copy)]
pub struct PacedTrimmer {
    pub trimmer: Trimmer,
    pub gap: Duration,
    last: Option<Instant>,
}

impl Default for PacedTrimmer {
    fn default() -> PacedTrimmer {
        PacedTrimmer { trimmer: Trimmer::default(), gap: MIN_TRIM_GAP, last: None }
    }
}

impl PacedTrimmer {
    /// When to trim (`now` or later), if `held` (the mirrors' estimated bytes) has fallen far
    /// enough below its peak since the last trim.
    pub fn observe(&mut self, held: u64, now: Instant) -> Option<Instant> {
        if !self.trimmer.observe(held) {
            return None;
        }
        let at = self.last.map_or(now, |last| (last + self.gap).max(now));
        self.last = Some(at);
        Some(at)
    }
}

/// Trims at `at` (now, or on a short-lived thread once `at` comes), off the caller's thread.
/// Linux (glibc) only; elsewhere nothing happens.
pub fn trim_at(at: Instant) {
    #[cfg(target_os = "linux")]
    std::thread::spawn(move || {
        std::thread::sleep(at.saturating_duration_since(Instant::now()));
        trim_now();
    });
    #[cfg(not(target_os = "linux"))]
    let _ = at;
}

/// Returns freed heap to the OS. Linux (glibc) only; elsewhere nothing happens.
pub fn trim_now() {
    #[cfg(target_os = "linux")]
    // SAFETY: malloc_trim takes no pointers and is safe to call at any time.
    unsafe {
        libc::malloc_trim(0);
    }
}

/// Starts the ledger check, once per `every`, on the current runtime. Never trims off Linux, so no task is started there.
pub fn spawn(ledger: MemoryLedger, release_bytes: u64, every: Duration) {
    if !cfg!(target_os = "linux") {
        return;
    }
    tokio::spawn(async move {
        let mut trimmer = Trimmer { peak: 0, threshold: release_bytes };
        let mut tick = tokio::time::interval(every);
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

    #[test]
    fn release_bytes_from_reads_digits_only() {
        let with = |v: Option<&'static str>| release_bytes_from(|_| v.map(String::from));
        assert_eq!(with(None), TRIM_RELEASE_BYTES);
        assert_eq!(with(Some("1048576")), 1048576);
        assert_eq!(with(Some(" 7 ")), 7);
        assert_eq!(with(Some("0")), TRIM_RELEASE_BYTES);
        assert_eq!(with(Some("x")), TRIM_RELEASE_BYTES);
        assert_eq!(with(Some("-1")), TRIM_RELEASE_BYTES);
    }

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

    #[test]
    fn paced_trims_follow_the_rule() {
        let t0 = Instant::now();
        let mut t = PacedTrimmer::default();
        // Mirrors load: no trim while rising; drops short of 64 MiB: none either.
        assert_eq!(t.observe(100 * MIB, t0), None);
        assert_eq!(t.observe(200 * MIB, t0), None);
        assert_eq!(t.observe(140 * MIB, t0), None);
        // 64 MiB dropped since the peak: trim now.
        assert_eq!(t.observe(136 * MIB, t0), Some(t0));
        assert_eq!(t.observe(136 * MIB, t0), None);
    }

    #[test]
    fn paced_trims_are_at_least_a_second_apart() {
        let t0 = Instant::now();
        let mut t = PacedTrimmer::default();
        t.observe(500 * MIB, t0);
        assert_eq!(t.observe(400 * MIB, t0), Some(t0));
        // Another 64 MiB 100 ms later: put off until a second after the first trim.
        let soon = t0 + Duration::from_millis(100);
        assert_eq!(t.observe(300 * MIB, soon), Some(t0 + MIN_TRIM_GAP));
        // And the next one a second after that, however soon it is asked for.
        assert_eq!(t.observe(200 * MIB, soon), Some(t0 + 2 * MIN_TRIM_GAP));
        // Long after: trim at once.
        let later = t0 + Duration::from_secs(10);
        assert_eq!(t.observe(100 * MIB, later), Some(later));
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
