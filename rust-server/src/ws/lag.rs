//! D-220: the event-loop lag probe. A std thread sleeps `every`, measures how late it woke, keeps
//! the last second of samples and tells the budgets the median. Started by lib.rs only when
//! `YJS_SHED_LAG_MS` is above 0 (D-223: off by default).

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use super::budget::Budgets;

/// How long a sample counts.
const WINDOW: Duration = Duration::from_secs(1);

/// Lateness samples (ms) within `WINDOW`.
struct LagWindow {
    samples: VecDeque<(Instant, f64)>,
}

impl LagWindow {
    fn new() -> LagWindow {
        LagWindow { samples: VecDeque::new() }
    }

    /// Add a sample taken at `at`; samples older than the window are dropped.
    fn push(&mut self, at: Instant, ms: f64) {
        self.samples.push_back((at, ms));
        while self.samples.front().is_some_and(|&(t, _)| at.saturating_duration_since(t) > WINDOW) {
            self.samples.pop_front();
        }
    }

    /// The median of the samples held; 0 when empty.
    fn median_ms(&self) -> f64 {
        if self.samples.is_empty() {
            return 0.0;
        }
        let mut v: Vec<f64> = self.samples.iter().map(|&(_, ms)| ms).collect();
        v.sort_by(|a, b| a.total_cmp(b));
        let n = v.len();
        if n % 2 == 1 {
            v[n / 2]
        } else {
            (v[n / 2 - 1] + v[n / 2]) / 2.0
        }
    }
}

/// Start the probe thread "yjs-lag-probe".
pub fn spawn(budgets: Budgets, every: Duration) {
    let spawned = std::thread::Builder::new().name("yjs-lag-probe".into()).spawn(move || {
        let mut window = LagWindow::new();
        loop {
            let start = Instant::now();
            std::thread::sleep(every);
            let now = Instant::now();
            let late = now.duration_since(start).saturating_sub(every).as_secs_f64() * 1000.0;
            window.push(now, late);
            budgets.note_lag(window.median_ms());
        }
    });
    if let Err(e) = spawned {
        tracing::warn!("could not start the lag probe: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn median_and_expiry() {
        let mut w = LagWindow::new();
        assert_eq!(w.median_ms(), 0.0);
        let t0 = Instant::now();
        w.push(t0, 5.0);
        w.push(t0 + Duration::from_millis(100), 100.0);
        w.push(t0 + Duration::from_millis(200), 7.0);
        assert_eq!(w.median_ms(), 7.0);
        w.push(t0 + Duration::from_millis(300), 9.0);
        assert_eq!(w.median_ms(), 8.0);
        // Past 1 s the first sample (5.0) and then the second (100.0) leave.
        w.push(t0 + Duration::from_millis(1_150), 20.0);
        assert_eq!(w.samples.len(), 3);
        assert_eq!(w.median_ms(), 9.0);
        w.push(t0 + Duration::from_millis(1_250), 30.0);
        assert_eq!(w.samples.len(), 3);
        assert_eq!(w.median_ms(), 20.0);
    }
}
