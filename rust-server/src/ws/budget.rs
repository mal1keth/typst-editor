//! CPU-time token buckets per session, identity and process (plan §3.3). Implemented by WS-10.

use super::limits::Limits;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetRefusal {
    /// 1013 "Too many costly changes; slow down".
    SlowDown,
    /// 1008, same reason.
    Stop,
}

#[derive(Debug, Clone, Default)]
pub struct Budgets {}

impl Budgets {
    pub fn new(_limits: &Limits) -> Budgets {
        Budgets {}
    }

    /// At connect: an identity in debt or cooldown is refused.
    pub fn admit_connect(&self, _identity: &str) -> Result<(), BudgetRefusal> {
        Ok(())
    }

    /// Before a writer frame is handled.
    pub fn admit_frame(&self, _sid: &str, _identity: &str) -> Result<(), BudgetRefusal> {
        Ok(())
    }

    /// Charge measured actor-thread milliseconds.
    pub fn charge(&self, _sid: &str, _identity: &str, _ms: f64) -> Result<(), BudgetRefusal> {
        Ok(())
    }

    /// Charge the milliseconds an actor spent rebuilding main after a lost mirror; no session is
    /// charged, only the identity (None: nobody).
    pub fn charge_rebuild(&self, _identity: Option<&str>, _ms: f64) {}

    /// A frame of this session got its apply process killed.
    pub fn note_kill(&self, _sid: &str, _identity: &str) -> BudgetRefusal {
        BudgetRefusal::SlowDown
    }
}
